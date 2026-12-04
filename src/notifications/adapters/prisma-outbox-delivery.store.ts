// Entrega da outbox em PostgreSQL (DEV-059). Uma transação por evento, com `FOR UPDATE SKIP LOCKED`: dois workers não
// entregam o mesmo evento ao mesmo tempo, e um worker interrompido desfaz só o evento em curso e solta a trava (a entrega
// abandonada volta a ficar disponível, sem lease nem estado intermediário). Dentro da transação, as notificações e o
// PROCESSED são confirmados juntos num savepoint; a falha é desfeita e registrada (nova tentativa com espera ou FAILED).
// Se a própria transação falhar (tempo esgotado, conexão perdida), a falha é registrada numa transação à parte, para que
// um evento problemático chegue a um estado final em vez de ser desfeito sem registro. Nada aqui toca saldo, ledger ou
// estado de domínio.
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { countOutboxDelivery, countPersistenceFailure, countRetry } from '../../observability/metrics.js';
import { inSpan, markOutcome } from '../../observability/tracing.js';
import { databaseErrorCode } from '../../persistence/database-errors.js';
import { classifyFailure, type FailureClass, INCONSISTENT_STATE_CODE } from '../../shared/failure-class.js';
import type { DeliveryOutcome, DeliveryReport, OutboxDeliveryStore } from '../application/outbox-delivery.service.js';
import { type DeliveryPolicy, deliveryStep } from '../domain/delivery.js';
import { plannedNotifications } from '../domain/events.js';

type Tx = Prisma.TransactionClient;

interface EventRow {
  id: string;
  workspaceId: string;
  eventType: string;
  eventVersion: number;
  correlationId: string;
  data: unknown;
  attempts: number;
}

class InconsistentEventError extends Error {}

export interface DeliveryOptions {
  /** Espera máxima por uma trava na entrega de um evento; esgotada, é falha transitória (CONTENTION). */
  readonly lockTimeoutMs?: number;
  /** Duração máxima da transação de um evento; esgotada, a falha é registrada à parte (TIMEOUT). */
  readonly transactionTimeoutMs?: number;
}

export class PrismaOutboxDeliveryStore implements OutboxDeliveryStore {
  private readonly lockTimeout: string;
  private readonly recordLockTimeout: string;
  private readonly transaction: { isolationLevel: Prisma.TransactionIsolationLevel; maxWait: number; timeout: number };

  constructor(
    private readonly client: PrismaClient,
    options: DeliveryOptions = {},
  ) {
    const lockTimeoutMs = options.lockTimeoutMs ?? 5_000;
    this.lockTimeout = `${String(lockTimeoutMs)}ms`;
    // A transação desfeita solta a trava do evento só quando o comando em curso termina (até `lock_timeout`).
    this.recordLockTimeout = `${String(lockTimeoutMs * 2)}ms`;
    this.transaction = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 5_000, timeout: options.transactionTimeoutMs ?? 15_000 };
  }

  async deliverBatch(batch: number, policy: DeliveryPolicy): Promise<DeliveryReport> {
    const outcomes: Record<DeliveryOutcome, number> = { PROCESSED: 0, RETRY_WAIT: 0, FAILED: 0 };
    // Eventos já tratados nesta chamada não são reivindicados de novo (um evento cuja falha não pôde ser registrada
    // continua disponível, mas fica para a próxima volta do laço).
    const seen: string[] = [];
    for (let i = 0; i < batch; i += 1) {
      const delivered = await this.deliverNext(policy, seen);
      if (delivered === null) {
        break;
      }
      seen.push(delivered.eventId);
      if (delivered.outcome !== null) {
        outcomes[delivered.outcome] += 1;
      }
    }
    return { outcomes };
  }

  /** Reivindica e entrega o próximo evento disponível; null se não houver. `outcome` null: falha não registrada. */
  private async deliverNext(policy: DeliveryPolicy, seen: readonly string[]): Promise<{ eventId: string; outcome: DeliveryOutcome | null } | null> {
    // Holder mutável: o evento é reivindicado dentro da transação e lido aqui fora se ela falhar.
    const state: { claimed: EventRow | null } = { claimed: null };
    try {
      const outcome = await this.client.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('lock_timeout', ${this.lockTimeout}, true)`;
        const event = await claimNext(tx, seen);
        state.claimed = event;
        return event === null ? null : inSpan('outbox.deliver', () => deliverWithin(tx, event, policy));
      }, this.transaction);
      if (state.claimed === null || outcome === null) {
        return null;
      }
      countDelivery(outcome);
      return { eventId: state.claimed.id, outcome };
    } catch (error) {
      const event = state.claimed;
      if (event === null) {
        // Sem evento reivindicado (banco indisponível, por exemplo): o laço do worker registra e tenta na próxima volta.
        throw error;
      }
      const failure = classifyFailure(databaseErrorCode(error));
      countPersistenceFailure(failure);
      const outcome = await inSpan('outbox.deliver', () => this.recordAbortedDelivery(event.id, policy, failure));
      if (outcome !== null) {
        countDelivery(outcome);
      }
      return { eventId: event.id, outcome };
    }
  }

  /**
   * A transação da entrega foi desfeita sem registrar nada: registra a falha numa transação nova. Espera (com limite) a
   * trava da transação desfeita ser solta; depois dela, a condição é conferida de novo, e um evento já entregue ou
   * reagendado por outro worker não é tocado. Sem conseguir registrar, o evento continua disponível.
   */
  private async recordAbortedDelivery(eventId: string, policy: DeliveryPolicy, failure: FailureClass): Promise<DeliveryOutcome | null> {
    try {
      return await this.recordAbortedDeliveryWithin(eventId, policy, failure);
    } catch {
      return null;
    }
  }

  private recordAbortedDeliveryWithin(eventId: string, policy: DeliveryPolicy, failure: FailureClass): Promise<DeliveryOutcome | null> {
    return this.client.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('lock_timeout', ${this.recordLockTimeout}, true)`;
      const [event] = await tx.$queryRaw<EventRow[]>`
        SELECT "id"::text AS "id", "workspace_id"::text AS "workspaceId", "event_type" AS "eventType", "event_version" AS "eventVersion",
               "correlation_id" AS "correlationId", "data", "attempts"
          FROM "outbox_event"
         WHERE "id" = ${eventId}::uuid AND "status" IN ('PENDING', 'RETRY_WAIT') AND "available_at" <= clock_timestamp()
           FOR UPDATE`;
      if (event === undefined) {
        return null;
      }
      const outcome = await recordFailure(tx, event, policy, failure);
      markOutcome({ result: outcome, code: failure, operationType: event.eventType, operationId: event.id, workspaceId: event.workspaceId, correlationId: event.correlationId });
      return outcome;
    }, this.transaction);
  }
}

async function claimNext(tx: Tx, seen: readonly string[]): Promise<EventRow | null> {
  const [event] = await tx.$queryRaw<EventRow[]>`
    SELECT "id"::text AS "id", "workspace_id"::text AS "workspaceId", "event_type" AS "eventType", "event_version" AS "eventVersion",
           "correlation_id" AS "correlationId", "data", "attempts"
      FROM "outbox_event"
     WHERE "status" IN ('PENDING', 'RETRY_WAIT') AND "available_at" <= clock_timestamp()
       AND NOT ("id" = ANY(${seen}::uuid[]))
     ORDER BY "available_at", "id"
     LIMIT 1
       FOR UPDATE SKIP LOCKED`;
  return event ?? null;
}

async function deliverWithin(tx: Tx, event: EventRow, policy: DeliveryPolicy): Promise<DeliveryOutcome> {
  await tx.$executeRaw`SAVEPOINT outbox_delivery`;
  let outcome: DeliveryOutcome;
  let failure: FailureClass | null = null;
  try {
    const planned = plannedNotifications(event.eventType, event.eventVersion, event.data);
    if (planned === null) {
      throw new InconsistentEventError();
    }
    for (const notification of planned) {
      // A unicidade por evento e destinatário torna a entrega repetida inofensiva.
      await tx.$executeRaw`
        INSERT INTO "notification" ("workspace_id", "identity_id", "event_id", "type", "authorization_id", "occurrence_id", "competence", "due_date", "amount_cents", "rejection_reason")
        VALUES (${event.workspaceId}::uuid, ${notification.identityId}::uuid, ${event.id}::uuid, ${notification.type}::"notification_type",
                ${notification.authorizationId}::uuid, ${notification.occurrenceId}::uuid, ${notification.competence}, ${notification.dueDate}::date,
                ${notification.amountCents}, ${notification.rejectionReason}::"pix_automatic_rejection")
        ON CONFLICT ("event_id", "identity_id") DO NOTHING`;
    }
    await tx.$executeRaw`UPDATE "outbox_event" SET "status" = 'PROCESSED' WHERE "id" = ${event.id}::uuid`;
    await tx.$executeRaw`RELEASE SAVEPOINT outbox_delivery`;
    outcome = 'PROCESSED';
  } catch (error) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT outbox_delivery`;
    failure = classifyFailure(error instanceof InconsistentEventError ? INCONSISTENT_STATE_CODE : databaseErrorCode(error));
    countPersistenceFailure(failure);
    outcome = await recordFailure(tx, event, policy, failure);
  }
  markOutcome({ result: outcome, code: failure, operationType: event.eventType, operationId: event.id, workspaceId: event.workspaceId, correlationId: event.correlationId });
  return outcome;
}

/** Métricas (DEV-063): entrega já confirmada, por resultado; nova tentativa agendada conta como retentativa. */
function countDelivery(outcome: DeliveryOutcome): void {
  countOutboxDelivery(outcome);
  if (outcome === 'RETRY_WAIT') {
    countRetry('OUTBOX');
  }
}

async function recordFailure(tx: Tx, event: EventRow, policy: DeliveryPolicy, failure: FailureClass): Promise<'RETRY_WAIT' | 'FAILED'> {
  const step = deliveryStep(policy, event.attempts, failure);
  if (step.kind === 'RETRY') {
    await tx.$executeRaw`
      UPDATE "outbox_event"
         SET "status" = 'RETRY_WAIT', "attempts" = "attempts" + 1, "last_failure_class" = ${failure}::"outbox_failure_class",
             "available_at" = clock_timestamp() + make_interval(secs => ${step.delaySeconds}::int)
       WHERE "id" = ${event.id}::uuid`;
    return 'RETRY_WAIT';
  }
  await tx.$executeRaw`
    UPDATE "outbox_event"
       SET "status" = 'FAILED', "attempts" = "attempts" + 1, "last_failure_class" = ${failure}::"outbox_failure_class"
     WHERE "id" = ${event.id}::uuid`;
  return 'FAILED';
}
