// Entrega da outbox em PostgreSQL (DEV-059). Um lote por transação, com `FOR UPDATE SKIP LOCKED`: dois workers não
// entregam o mesmo evento ao mesmo tempo, e um worker interrompido desfaz o lote e solta as travas (a entrega
// abandonada volta a ficar disponível, sem lease). Cada evento num savepoint: as notificações e o PROCESSED são
// confirmados juntos; a falha é desfeita e registrada (nova tentativa com espera ou FAILED). Nada aqui toca saldo,
// ledger ou estado de domínio.
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { inSpan, markOutcome } from '../../observability/tracing.js';
import { databaseErrorCode } from '../../persistence/database-errors.js';
import { classifyFailure, INCONSISTENT_STATE_CODE } from '../../shared/failure-class.js';
import type { DeliveryOutcome, DeliveryReport, OutboxDeliveryStore } from '../application/outbox-delivery.service.js';
import { type DeliveryPolicy, deliveryStep } from '../domain/delivery.js';
import { plannedNotifications } from '../domain/events.js';

type Tx = Prisma.TransactionClient;

const TRANSACTION = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 5_000, timeout: 30_000 };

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
}

export class PrismaOutboxDeliveryStore implements OutboxDeliveryStore {
  private readonly lockTimeout: string;

  constructor(
    private readonly client: PrismaClient,
    options: DeliveryOptions = {},
  ) {
    this.lockTimeout = `${String(options.lockTimeoutMs ?? 5_000)}ms`;
  }

  async deliverBatch(batch: number, policy: DeliveryPolicy): Promise<DeliveryReport> {
    const outcomes: Record<DeliveryOutcome, number> = { PROCESSED: 0, RETRY_WAIT: 0, FAILED: 0 };
    await this.client.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('lock_timeout', ${this.lockTimeout}, true)`;
      const events = await tx.$queryRaw<EventRow[]>`
        SELECT "id"::text AS "id", "workspace_id"::text AS "workspaceId", "event_type" AS "eventType", "event_version" AS "eventVersion",
               "correlation_id" AS "correlationId", "data", "attempts"
          FROM "outbox_event"
         WHERE "status" IN ('PENDING', 'RETRY_WAIT') AND "available_at" <= clock_timestamp()
         ORDER BY "available_at", "id"
         LIMIT ${batch}
           FOR UPDATE SKIP LOCKED`;
      for (const event of events) {
        outcomes[await this.deliverOne(tx, event, policy)] += 1;
      }
    }, TRANSACTION);
    return { outcomes };
  }

  private deliverOne(tx: Tx, event: EventRow, policy: DeliveryPolicy): Promise<DeliveryOutcome> {
    return inSpan('outbox.deliver', async () => {
      await tx.$executeRaw`SAVEPOINT outbox_delivery`;
      let outcome: DeliveryOutcome;
      let failure: string | null = null;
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
        const failureClass = classifyFailure(error instanceof InconsistentEventError ? INCONSISTENT_STATE_CODE : databaseErrorCode(error));
        failure = failureClass;
        const step = deliveryStep(policy, event.attempts, failureClass);
        if (step.kind === 'RETRY') {
          await tx.$executeRaw`
            UPDATE "outbox_event"
               SET "status" = 'RETRY_WAIT', "attempts" = "attempts" + 1, "last_failure_class" = ${failureClass}::"outbox_failure_class",
                   "available_at" = clock_timestamp() + make_interval(secs => ${step.delaySeconds}::int)
             WHERE "id" = ${event.id}::uuid`;
          outcome = 'RETRY_WAIT';
        } else {
          await tx.$executeRaw`
            UPDATE "outbox_event"
               SET "status" = 'FAILED', "attempts" = "attempts" + 1, "last_failure_class" = ${failureClass}::"outbox_failure_class"
             WHERE "id" = ${event.id}::uuid`;
          outcome = 'FAILED';
        }
      }
      markOutcome({ result: outcome, code: failure, operationType: event.eventType, operationId: event.id, workspaceId: event.workspaceId, correlationId: event.correlationId });
      return outcome;
    });
  }
}
