// Execução recorrente do PIX Automático em PostgreSQL (DEV-057): a transação de compromisso (D51). Ordem de travas igual
// à do cancelamento e do ajuste: uso do workspace → relógio → autorização → ocorrência → reivindicação → contas (pelo
// núcleo). O saldo e o ledger só mudam pelo PaymentExecution (`transferWithin`); aqui se grava o resultado na ocorrência.
import { insertAudit } from '../../audit/adapters/insert-audit.js';
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { IdentityError } from '../../identity/domain/errors.js';
import { inSpan, markOutcome } from '../../observability/tracing.js';
import { transferWithin } from '../../payment-execution/adapters/prisma-payment-execution.store.js';
import { PaymentExecutionError } from '../../payment-execution/domain/errors.js';
import { lockClockShared } from '../../persistence/clock-locks.js';
import { databaseErrorCode } from '../../persistence/database-errors.js';
import { lockWorkspaceUse } from '../../persistence/workspace-locks.js';
import type { ClaimExecutor, ExecutionOutcome } from '../application/pix-automatic-processing.service.js';
import { AUTHORIZATION_STATUSES } from '../domain/authorization.js';
import { decideExecution, type ExecutionRejection, executionOperationKey, refusalOutcome } from '../domain/execution.js';
import { OCCURRENCE_STATUSES } from '../domain/occurrence.js';
import type { Claim } from '../domain/processing.js';
import { businessDate, todayIn } from './transaction-checks.js';

type Tx = Prisma.TransactionClient;

const TRANSACTION = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 5_000, timeout: 10_000 };

interface Result {
  readonly outcome: ExecutionOutcome;
  readonly reason?: ExecutionRejection;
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

export class PrismaPixAutomaticExecutor implements ClaimExecutor {
  constructor(private readonly client: PrismaClient) {}

  execute(claim: Claim, correlationId: string): Promise<ExecutionOutcome> {
    return inSpan('pix.automatic.execute', async () => {
      const result = await this.guard(() => this.client.$transaction((tx) => this.commit(tx, claim, correlationId), TRANSACTION));
      markOutcome({ result: result.outcome, code: result.reason ?? null, workspaceId: claim.workspaceId, correlationId, ...(result.operationId === undefined ? {} : { operationId: result.operationId }) });
      return result.outcome;
    });
  }

  private async commit(tx: Tx, claim: Claim, correlationId: string): Promise<Result> {
    const workspaceId = claim.workspaceId;
    await lockWorkspaceUse(tx, workspaceId);
    const [workspace] = await tx.$queryRaw<{ status: string }[]>`
      SELECT "status"::text AS "status" FROM "workspace" WHERE "id" = ${workspaceId}::uuid`;
    // Trava do relógio antes das linhas: um retrocesso confirmado antes é visto aqui; um posterior espera o compromisso.
    await lockClockShared(tx, workspaceId);
    const clock = await todayIn(tx, workspaceId);
    // Autorização em modo compartilhado: o cancelamento (exclusivo) espera o compromisso ou é visto por ele.
    const [authorization] = await tx.$queryRaw<{ status: string; endDate: string | null; limit: bigint | null; payerAccountId: string; receiverAccountId: string; payerStatus: string; receiverStatus: string }[]>`
      SELECT a."status"::text AS "status", to_char(a."end_date", 'YYYY-MM-DD') AS "endDate", a."approved_limit_cents" AS "limit",
             a."payer_account_id"::text AS "payerAccountId", a."receiver_account_id"::text AS "receiverAccountId",
             p."status"::text AS "payerStatus", r."status"::text AS "receiverStatus"
        FROM "pix_automatic_authorization" a
        JOIN "user_identity" p ON p."id" = a."payer_identity_id"
        JOIN "user_identity" r ON r."id" = a."receiver_identity_id"
       WHERE a."workspace_id" = ${workspaceId}::uuid
         AND a."id" = (SELECT o."authorization_id" FROM "pix_automatic_occurrence" o WHERE o."id" = ${claim.occurrenceId}::uuid AND o."workspace_id" = ${workspaceId}::uuid)
         FOR SHARE OF a`;
    const [occurrence] = await tx.$queryRaw<{ status: string; dueDate: string; amountCents: bigint }[]>`
      SELECT "status"::text AS "status", to_char("due_date", 'YYYY-MM-DD') AS "dueDate", "amount_cents" AS "amountCents"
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
      return { outcome: 'NOT_DUE' };
    }
    if (decision.kind === 'REJECT') {
      return this.reject(tx, claim, decision.reason, clock.revision, correlationId);
    }
    await tx.$executeRaw`SAVEPOINT pix_automatic_execution`;
    let operationId: string;
    try {
      const executed = await transferWithin(tx, {
        workspaceId,
        operationKey: executionOperationKey(claim.occurrenceId),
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
        // D52: suspensão do sistema, não condição do cliente; a ocorrência continua DUE e volta no próximo ciclo.
        await releaseWithin(tx, claim);
        return { outcome: 'HELD' };
      }
      return this.reject(tx, claim, refusal.reason, clock.revision, correlationId);
    }
    await tx.$executeRaw`
      UPDATE "pix_automatic_occurrence"
         SET "status" = 'COMPLETED', "status_changed_by" = 'SYSTEM', "operation_id" = ${operationId}::uuid, "result_clock_revision" = ${clock.revision}::int
       WHERE "id" = ${claim.occurrenceId}::uuid AND "workspace_id" = ${workspaceId}::uuid`;
    await releaseWithin(tx, claim);
    await insertAudit(tx, {
      actor: { type: 'SYSTEM' },
      workspaceId,
      operation: 'PIX_AUTOMATIC_OCCURRENCE_COMPLETE',
      resource: 'PIX_AUTOMATIC_OCCURRENCE',
      resourceId: claim.occurrenceId,
      changed: true,
      correlationId,
    });
    return { outcome: 'COMPLETED', operationId };
  }

  private async reject(tx: Tx, claim: Claim, reason: ExecutionRejection, revision: number, correlationId: string): Promise<Result> {
    await tx.$executeRaw`
      UPDATE "pix_automatic_occurrence"
         SET "status" = 'REJECTED', "status_changed_by" = 'SYSTEM', "rejection_reason" = ${reason}::"pix_automatic_rejection", "result_clock_revision" = ${revision}::int
       WHERE "id" = ${claim.occurrenceId}::uuid AND "workspace_id" = ${claim.workspaceId}::uuid`;
    await releaseWithin(tx, claim);
    await insertAudit(tx, {
      actor: { type: 'SYSTEM' },
      workspaceId: claim.workspaceId,
      operation: 'PIX_AUTOMATIC_OCCURRENCE_REJECT',
      resource: 'PIX_AUTOMATIC_OCCURRENCE',
      resourceId: claim.occurrenceId,
      changed: true,
      correlationId,
    });
    return { outcome: 'REJECTED', reason };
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
