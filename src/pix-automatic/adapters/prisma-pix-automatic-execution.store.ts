// Execução recorrente do PIX Automático em PostgreSQL (DEV-057): a transação de compromisso (D51). Ordem de travas igual
// à do cancelamento e do ajuste: uso do workspace → relógio → autorização → ocorrência → reivindicação → contas (pelo
// núcleo). O saldo e o ledger só mudam pelo PaymentExecution (`transferWithin`); aqui se grava o resultado na ocorrência.
// Desde a DEV-058: conferência da operação pela chave antes do núcleo, encerramento da série técnica em cada resultado e,
// na falha técnica, registro numa transação própria (nova tentativa agendada ou suspensão até o facilitador, D56).
import { insertAudit } from '../../audit/adapters/insert-audit.js';
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { IdentityError } from '../../identity/domain/errors.js';
import { insertOutboxEvent } from '../../notifications/adapters/insert-outbox-event.js';
import type { OccurrenceFacts } from '../../notifications/domain/events.js';
import { countIntegrityRefusal, countPersistenceFailure, countPixAutomaticExecution, countRetry } from '../../observability/metrics.js';
import { inSpan, markOutcome } from '../../observability/tracing.js';
import { operationExistsWithin, transferWithin } from '../../payment-execution/adapters/prisma-payment-execution.store.js';
import { PaymentExecutionError } from '../../payment-execution/domain/errors.js';
import { lockClockShared } from '../../persistence/clock-locks.js';
import { databaseErrorCode } from '../../persistence/database-errors.js';
import { lockWorkspaceUse } from '../../persistence/workspace-locks.js';
import type { ClaimExecutor, ExecutionOutcome } from '../application/pix-automatic-processing.service.js';
import { AUTHORIZATION_STATUSES } from '../domain/authorization.js';
import { decideExecution, type ExecutionRejection, executionOperationKey, InconsistentExecutionError, refusalOutcome } from '../domain/execution.js';
import { OCCURRENCE_STATUSES } from '../domain/occurrence.js';
import type { Claim } from '../domain/processing.js';
import { classifyFailure, type FailureClass, INCONSISTENT_STATE_CODE, nextStep, type RecoveryPolicy } from '../domain/recovery.js';
import { businessDate, todayIn } from './transaction-checks.js';

type Tx = Prisma.TransactionClient;

const TRANSACTION = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 5_000, timeout: 10_000 };

interface Result {
  readonly outcome: ExecutionOutcome;
  /** Motivo da rejeição ou classe da falha técnica. */
  readonly reason?: ExecutionRejection | FailureClass;
  readonly operationId?: string;
}

/** Libera a reivindicação vigente na própria transação; o resultado e a liberação são confirmados juntos. */
async function releaseWithin(tx: Tx, claim: Claim): Promise<void> {
  const released = await tx.$executeRaw`
    UPDATE "pix_automatic_claim" SET "released_at" = clock_timestamp()
     WHERE "occurrence_id" = ${claim.occurrenceId}::uuid AND "workspace_id" = ${claim.workspaceId}::uuid
       AND "fencing_token" = ${claim.fencingToken} AND "released_at" IS NULL`;
  if (released !== 1) {
    throw new IdentityError('ACCESS_CHECK_FAILED');
  }
}

/** Encerra a série técnica (DEV-058) quando a tentativa termina sem falha: pagamento, rejeição, espera ou não mais DUE. */
async function closeSeriesWithin(tx: Tx, claim: Claim): Promise<void> {
  await tx.$executeRaw`
    UPDATE "pix_automatic_retry" SET "attempts" = 0, "first_failure_at" = NULL, "next_attempt_at" = NULL
     WHERE "occurrence_id" = ${claim.occurrenceId}::uuid AND "workspace_id" = ${claim.workspaceId}::uuid
       AND "attempts" > 0 AND "suspended_at" IS NULL`;
}

/** Marca técnica da falha, sem mensagem: estado incoerente, SQLSTATE ou código do Prisma/driver. */
function failureCode(error: unknown): string | undefined {
  if (error instanceof InconsistentExecutionError) {
    return INCONSISTENT_STATE_CODE;
  }
  if (error instanceof IdentityError) {
    return error.technicalCode ?? INCONSISTENT_STATE_CODE;
  }
  if (error instanceof PaymentExecutionError) {
    // Recusa que não é de negócio nem espera (conta inexistente, conflito de idempotência...): estado que não deveria
    // existir. Falha do banco dentro do núcleo chega como EXECUTION_FAILED com o código técnico.
    return error.code === 'EXECUTION_FAILED' ? error.technicalCode : INCONSISTENT_STATE_CODE;
  }
  return databaseErrorCode(error);
}

export interface ExecutorOptions {
  /** Espera máxima por uma trava dentro da transação de compromisso; esgotada, é falha transitória (CONTENTION). */
  readonly lockTimeoutMs?: number;
}

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;

export class PrismaPixAutomaticExecutor implements ClaimExecutor {
  private readonly lockTimeout: string;

  constructor(
    private readonly client: PrismaClient,
    private readonly policy: RecoveryPolicy,
    options: ExecutorOptions = {},
  ) {
    this.lockTimeout = `${String(options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS)}ms`;
  }

  execute(claim: Claim, correlationId: string, variant = false): Promise<ExecutionOutcome> {
    return inSpan('pix.automatic.execute', async () => {
      let result: Result;
      try {
        result = await this.client.$transaction((tx) => this.commit(tx, claim, correlationId), TRANSACTION);
      } catch (error) {
        // A transação de compromisso foi desfeita: nada foi pago nem gravado. A falha é registrada à parte; se nem isso
        // for possível, o ciclo conta a falha e o lease cobre a nova tentativa.
        const failure = classifyFailure(failureCode(error));
        countPersistenceFailure(failure);
        result = await this.guard(() => this.client.$transaction((tx) => this.recordFailure(tx, claim, failure, correlationId), TRANSACTION));
      }
      // Variante educacional decidida pelo caso de uso do ciclo (DEV-082): afeta só a anotação, nunca o compromisso.
      markOutcome({ result: result.outcome, code: result.reason ?? null, workspaceId: claim.workspaceId, ...(variant ? {} : { correlationId }), ...(result.operationId === undefined ? {} : { operationId: result.operationId }) });
      // Métricas (DEV-063): resultado já confirmado (fora da transação), sem turma nem ocorrência.
      countPixAutomaticExecution(result.outcome, result.reason ?? null);
      if (result.outcome === 'HELD') {
        countIntegrityRefusal('PIX_AUTOMATIC');
      } else if (result.outcome === 'RETRY_SCHEDULED') {
        countRetry('OCCURRENCE');
      }
      return result.outcome;
    });
  }

  private async commit(tx: Tx, claim: Claim, correlationId: string): Promise<Result> {
    const workspaceId = claim.workspaceId;
    await tx.$executeRaw`SELECT set_config('lock_timeout', ${this.lockTimeout}, true)`;
    await lockWorkspaceUse(tx, workspaceId);
    const [workspace] = await tx.$queryRaw<{ status: string }[]>`
      SELECT "status"::text AS "status" FROM "workspace" WHERE "id" = ${workspaceId}::uuid`;
    // Trava do relógio antes das linhas: um retrocesso confirmado antes é visto aqui; um posterior espera o compromisso.
    await lockClockShared(tx, workspaceId);
    const clock = await todayIn(tx, workspaceId);
    // Autorização em modo compartilhado: o cancelamento (exclusivo) espera o compromisso ou é visto por ele.
    const [authorization] = await tx.$queryRaw<{ id: string; status: string; endDate: string | null; limit: bigint | null; payerId: string; receiverId: string; payerAccountId: string; receiverAccountId: string; payerStatus: string; receiverStatus: string }[]>`
      SELECT a."id"::text AS "id", a."status"::text AS "status", to_char(a."end_date", 'YYYY-MM-DD') AS "endDate", a."approved_limit_cents" AS "limit",
             a."payer_identity_id"::text AS "payerId", a."receiver_identity_id"::text AS "receiverId",
             a."payer_account_id"::text AS "payerAccountId", a."receiver_account_id"::text AS "receiverAccountId",
             p."status"::text AS "payerStatus", r."status"::text AS "receiverStatus"
        FROM "pix_automatic_authorization" a
        JOIN "user_identity" p ON p."id" = a."payer_identity_id"
        JOIN "user_identity" r ON r."id" = a."receiver_identity_id"
       WHERE a."workspace_id" = ${workspaceId}::uuid
         AND a."id" = (SELECT o."authorization_id" FROM "pix_automatic_occurrence" o WHERE o."id" = ${claim.occurrenceId}::uuid AND o."workspace_id" = ${workspaceId}::uuid)
         FOR SHARE OF a`;
    const [occurrence] = await tx.$queryRaw<{ status: string; competence: string; dueDate: string; amountCents: bigint }[]>`
      SELECT "status"::text AS "status", "competence", to_char("due_date", 'YYYY-MM-DD') AS "dueDate", "amount_cents" AS "amountCents"
        FROM "pix_automatic_occurrence" WHERE "id" = ${claim.occurrenceId}::uuid AND "workspace_id" = ${workspaceId}::uuid
         FOR UPDATE`;
    // Fencing: só a reivindicação vigente, com o mesmo token e o lease ainda válido, compromete.
    const current = await tx.$queryRaw<unknown[]>`
      SELECT 1 AS "ok" FROM "pix_automatic_claim"
       WHERE "occurrence_id" = ${claim.occurrenceId}::uuid AND "workspace_id" = ${workspaceId}::uuid AND "fencing_token" = ${claim.fencingToken}
         AND "released_at" IS NULL AND "lease_expires_at" > clock_timestamp()
         FOR UPDATE`;
    if (current.length !== 1) {
      return { outcome: 'STALE' };
    }
    const status = OCCURRENCE_STATUSES.find((known) => known === occurrence?.status);
    const authorizationStatus = AUTHORIZATION_STATUSES.find((known) => known === authorization?.status);
    if (occurrence === undefined || authorization === undefined || status === undefined || authorizationStatus === undefined) {
      throw new IdentityError('ACCESS_CHECK_FAILED');
    }
    if (workspace?.status !== 'ACTIVE') {
      // Arquivado entre a reivindicação e o compromisso: nada é pago; a ocorrência fica como está.
      await releaseWithin(tx, claim);
      await closeSeriesWithin(tx, claim);
      return { outcome: 'NOT_DUE' };
    }
    const decision = decideExecution({
      status,
      dueDate: businessDate(occurrence.dueDate),
      today: clock.date,
      authorizationStatus,
      endDate: authorization.endDate === null ? null : businessDate(authorization.endDate),
      amountCents: occurrence.amountCents,
      approvedLimitCents: authorization.limit,
      payerActive: authorization.payerStatus === 'ACTIVE',
      receiverActive: authorization.receiverStatus === 'ACTIVE',
    });
    if (decision.kind === 'NOT_DUE') {
      await releaseWithin(tx, claim);
      await closeSeriesWithin(tx, claim);
      return { outcome: 'NOT_DUE' };
    }
    // Fatos do evento de resultado (DEV-059), gravado só na transação que confirma o resultado.
    const facts: OccurrenceFacts = {
      authorizationId: authorization.id, payerIdentityId: authorization.payerId, receiverIdentityId: authorization.receiverId,
      occurrenceId: claim.occurrenceId, competence: occurrence.competence, dueDate: occurrence.dueDate, amountCents: occurrence.amountCents,
    };
    if (decision.kind === 'REJECT') {
      return this.reject(tx, claim, decision.reason, clock.revision, facts, correlationId);
    }
    const operationKey = executionOperationKey(claim.occurrenceId);
    // Conferência antes do núcleo (§22.2): com a transação única, uma operação com a chave desta ocorrência ainda DUE
    // não deveria existir. Se existir, é estado incoerente: falha permanente, sem chamar o núcleo nem debitar.
    if (await operationExistsWithin(tx, workspaceId, operationKey)) {
      throw new InconsistentExecutionError();
    }
    await tx.$executeRaw`SAVEPOINT pix_automatic_execution`;
    let operationId: string;
    try {
      const executed = await transferWithin(tx, {
        workspaceId,
        operationKey,
        debitAccountId: authorization.payerAccountId,
        creditAccountId: authorization.receiverAccountId,
        amountCents: occurrence.amountCents,
        // Sem modalidade (D53): aparece nos extratos como transferência, fora do histórico de PIX.
      });
      operationId = executed.operationId;
    } catch (error) {
      // O núcleo registra a operação antes das conferências: a recusa desfaz tudo o que ele gravou.
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT pix_automatic_execution`;
      const refusal = error instanceof PaymentExecutionError ? refusalOutcome(error.code, error.field) : null;
      if (refusal === null) {
        throw error;
      }
      if (refusal.kind === 'HOLD') {
        // D52: suspensão do sistema, não condição do cliente; a ocorrência continua DUE e volta no próximo ciclo. Não
        // conta como tentativa técnica.
        await releaseWithin(tx, claim);
        await closeSeriesWithin(tx, claim);
        return { outcome: 'HELD' };
      }
      return this.reject(tx, claim, refusal.reason, clock.revision, facts, correlationId);
    }
    await tx.$executeRaw`
      UPDATE "pix_automatic_occurrence"
         SET "status" = 'COMPLETED', "status_changed_by" = 'SYSTEM', "operation_id" = ${operationId}::uuid, "result_clock_revision" = ${clock.revision}::int
       WHERE "id" = ${claim.occurrenceId}::uuid AND "workspace_id" = ${workspaceId}::uuid`;
    await releaseWithin(tx, claim);
    await closeSeriesWithin(tx, claim);
    await insertAudit(tx, {
      actor: { type: 'SYSTEM' },
      workspaceId,
      operation: 'PIX_AUTOMATIC_OCCURRENCE_COMPLETE',
      resource: 'PIX_AUTOMATIC_OCCURRENCE',
      resourceId: claim.occurrenceId,
      changed: true,
      correlationId,
    });
    // Evento de conclusão na transação do pagamento: só existe com a ocorrência COMPLETED confirmada.
    await insertOutboxEvent(tx, workspaceId, { type: 'OCCURRENCE_COMPLETED', occurrence: facts }, correlationId);
    return { outcome: 'COMPLETED', operationId };
  }

  private async reject(tx: Tx, claim: Claim, reason: ExecutionRejection, revision: number, facts: OccurrenceFacts, correlationId: string): Promise<Result> {
    await tx.$executeRaw`
      UPDATE "pix_automatic_occurrence"
         SET "status" = 'REJECTED', "status_changed_by" = 'SYSTEM', "rejection_reason" = ${reason}::"pix_automatic_rejection", "result_clock_revision" = ${revision}::int
       WHERE "id" = ${claim.occurrenceId}::uuid AND "workspace_id" = ${claim.workspaceId}::uuid`;
    await releaseWithin(tx, claim);
    await closeSeriesWithin(tx, claim);
    await insertAudit(tx, {
      actor: { type: 'SYSTEM' },
      workspaceId: claim.workspaceId,
      operation: 'PIX_AUTOMATIC_OCCURRENCE_REJECT',
      resource: 'PIX_AUTOMATIC_OCCURRENCE',
      resourceId: claim.occurrenceId,
      changed: true,
      correlationId,
    });
    await insertOutboxEvent(tx, claim.workspaceId, { type: 'OCCURRENCE_REJECTED', occurrence: facts, rejectionReason: reason }, correlationId);
    return { outcome: 'REJECTED', reason };
  }

  /**
   * Registro da falha técnica (DEV-058), numa transação própria e só pela reivindicação vigente (mesmo token, ainda não
   * liberada). Ordem de travas: ocorrência, reivindicação, série. A série decide o próximo passo pelo tempo real do banco:
   * nova tentativa depois do intervalo ou suspensão até o facilitador. Libera a reivindicação.
   */
  private async recordFailure(tx: Tx, claim: Claim, failure: FailureClass, correlationId: string): Promise<Result> {
    const { occurrenceId, workspaceId } = claim;
    const [occurrence] = await tx.$queryRaw<{ status: string }[]>`
      SELECT "status"::text AS "status" FROM "pix_automatic_occurrence"
       WHERE "id" = ${occurrenceId}::uuid AND "workspace_id" = ${workspaceId}::uuid FOR UPDATE`;
    const current = await tx.$queryRaw<unknown[]>`
      SELECT 1 AS "ok" FROM "pix_automatic_claim"
       WHERE "occurrence_id" = ${occurrenceId}::uuid AND "workspace_id" = ${workspaceId}::uuid AND "fencing_token" = ${claim.fencingToken}
         AND "released_at" IS NULL
         FOR UPDATE`;
    if (current.length !== 1) {
      return { outcome: 'STALE', reason: failure };
    }
    if (occurrence?.status !== 'DUE') {
      // Cancelada ou devolvida a SCHEDULED enquanto falhava: nada a contar.
      await releaseWithin(tx, claim);
      await closeSeriesWithin(tx, claim);
      return { outcome: 'NOT_DUE', reason: failure };
    }
    const [series] = await tx.$queryRaw<{ attempts: number; elapsed: number | null; suspended: boolean }[]>`
      SELECT "attempts", EXTRACT(EPOCH FROM clock_timestamp() - "first_failure_at")::float8 AS "elapsed", "suspended_at" IS NOT NULL AS "suspended"
        FROM "pix_automatic_retry" WHERE "occurrence_id" = ${occurrenceId}::uuid AND "workspace_id" = ${workspaceId}::uuid FOR UPDATE`;
    if (series?.suspended === true) {
      await releaseWithin(tx, claim);
      return { outcome: 'SUSPENDED', reason: failure };
    }
    const step = nextStep(this.policy, { failedAttempts: series?.attempts ?? 0, secondsSinceFirstFailure: series?.elapsed ?? 0 }, failure);
    const delay = step.kind === 'RETRY' ? step.delaySeconds : null;
    const suspension = step.kind === 'SUSPEND' ? step.reason : null;
    if (series === undefined) {
      await tx.$executeRaw`
        INSERT INTO "pix_automatic_retry" ("occurrence_id", "workspace_id", "attempts", "last_failure_class", "next_attempt_at", "suspension_reason", "suspended_at")
        VALUES (${occurrenceId}::uuid, ${workspaceId}::uuid, 1, ${failure}::"pix_automatic_failure_class",
                clock_timestamp() + make_interval(secs => ${delay}::int), ${suspension}::"pix_automatic_suspension",
                CASE WHEN ${suspension}::text IS NULL THEN NULL ELSE clock_timestamp() END)`;
    } else {
      await tx.$executeRaw`
        UPDATE "pix_automatic_retry"
           SET "attempts" = "attempts" + 1, "last_failure_class" = ${failure}::"pix_automatic_failure_class",
               "next_attempt_at" = clock_timestamp() + make_interval(secs => ${delay}::int),
               "suspension_reason" = ${suspension}::"pix_automatic_suspension",
               "suspended_at" = CASE WHEN ${suspension}::text IS NULL THEN NULL ELSE clock_timestamp() END
         WHERE "occurrence_id" = ${occurrenceId}::uuid AND "workspace_id" = ${workspaceId}::uuid`;
    }
    await releaseWithin(tx, claim);
    if (suspension === null) {
      return { outcome: 'RETRY_SCHEDULED', reason: failure };
    }
    await insertAudit(tx, {
      actor: { type: 'SYSTEM' },
      workspaceId,
      operation: 'PIX_AUTOMATIC_OCCURRENCE_SUSPEND',
      resource: 'PIX_AUTOMATIC_OCCURRENCE',
      resourceId: occurrenceId,
      changed: true,
      correlationId,
    });
    return { outcome: 'SUSPENDED', reason: failure };
  }

  /** Falha de banco ou do núcleo vira falha de verificação tipada, sem detalhes; a transação foi desfeita. */
  private async guard<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof IdentityError) {
        throw error;
      }
      throw new IdentityError('ACCESS_CHECK_FAILED', error instanceof PaymentExecutionError ? error.technicalCode : databaseErrorCode(error));
    }
  }
}
