import { insertAudit } from '../../audit/adapters/insert-audit.js';
import type { AuditActor } from '../../audit/domain/audit.js';
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { inSpan, markOutcome } from '../../observability/tracing.js';
import { databaseErrorCode } from '../../persistence/database-errors.js';
import { lockFacilitatorUse } from '../../persistence/facilitator-locks.js';
import { lockWorkspaceExclusive, lockWorkspaceUse, useActiveWorkspace } from '../../persistence/workspace-locks.js';
import type {
  IntegrityStore,
  RecordCheckInput,
  RecordCheckResult,
  ReleaseInput,
  ReleaseResult,
  RunActor,
  StoredHold,
  StoredRun,
} from '../application/integrity.store.js';
import { fromStoredDivergences, type HoldDraft, scopeConsistent, toStoredDivergences } from '../domain/integrity-hold.js';
import { type HoldListQuery, IntegrityError, type ListQuery, type RunPurpose } from '../domain/integrity-view.js';
import { reconcile, type ReconciliationReport } from '../domain/reconciliation.js';
import { readWorkspaceSnapshot } from './prisma-reconciliation.reader.js';

type Tx = Prisma.TransactionClient;

/** Limites técnicos da transação de escrita (não são metas operacionais). */
const TRANSACTION = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 5_000, timeout: 30_000 };

interface RunRow {
  id: string;
  workspaceId: string;
  purpose: RunPurpose;
  actorType: 'OPERATOR' | 'IDENTITY';
  consistent: boolean;
  accountCount: number;
  operationCount: number;
  divergences: unknown;
  createdAt: Date;
}

interface HoldRow {
  id: string;
  scope: StoredHold['scope'];
  accountId: string | null;
  reason: StoredHold['reason'];
  originRunId: string;
  createdAt: Date;
  releasedAt: Date | null;
  releaseRunId: string | null;
  releaseJustification: string | null;
}

const RUN_COLUMNS = Prisma.sql`
  r."id"::text AS "id", r."workspace_id"::text AS "workspaceId", r."purpose"::text AS "purpose", r."actor_type"::text AS "actorType",
  r."consistent", r."account_count" AS "accountCount", r."operation_count" AS "operationCount", r."divergences", r."created_at" AS "createdAt"`;

const HOLD_COLUMNS = Prisma.sql`
  h."id"::text AS "id", h."scope"::text AS "scope", h."account_id"::text AS "accountId", h."reason"::text AS "reason",
  h."origin_run_id"::text AS "originRunId", h."created_at" AS "createdAt", h."released_at" AS "releasedAt",
  h."release_run_id"::text AS "releaseRunId", h."release_justification" AS "releaseJustification"`;

function toRun(row: RunRow): StoredRun {
  return { ...row, divergences: fromStoredDivergences(row.divergences) };
}

function toHold(row: HoldRow): StoredHold {
  return { ...row };
}

function auditActor(actor: RunActor): AuditActor {
  return actor.type === 'OPERATOR' ? { type: 'OPERATOR' } : { type: 'IDENTITY', identityId: actor.access.identityId, profile: actor.access.role };
}

/**
 * Adaptador PostgreSQL/Prisma da reconciliação que bloqueia. Grava só evidência, bloqueio e auditoria; nunca saldo,
 * lançamento ou operação. A execução (facilitador) não tem UPDATE no bloqueio: liberar só pelo dono (linha de comando).
 */
export class PrismaIntegrityStore implements IntegrityStore {
  constructor(private readonly client: PrismaClient) {}

  workspaceByAlias(alias: string): Promise<string | null> {
    return this.guard(async () => {
      const [row] = await this.client.$queryRaw<{ id: string }[]>`SELECT "id"::text AS "id" FROM "workspace" WHERE "alias" = ${alias}`;
      return row?.id ?? null;
    });
  }

  recordCheck(input: RecordCheckInput): Promise<RecordCheckResult> {
    return inSpan('reconciliation.run', async () => {
      const result = await this.recordCheckIn(input);
      markOutcome(result.kind === 'RECORDED'
        ? { result: result.run.consistent ? 'CONSISTENT' : 'DIVERGENT', operationId: result.run.id, workspaceId: input.workspaceId, count: result.createdHolds.length }
        : { result: result.kind });
      return result;
    }, (error) => (error instanceof IntegrityError ? error.code : undefined));
  }

  private recordCheckIn(input: RecordCheckInput): Promise<RecordCheckResult> {
    return this.guard(() =>
      this.client.$transaction(async (tx): Promise<RecordCheckResult> => {
        if (input.actor.type === 'FACILITATOR' && !(await facilitatorAllowed(tx, input.actor.access.identityId, input.workspaceId))) {
          return { kind: 'DENIED' };
        }
        await lockFor(tx, input.workspaceId, input.holds);
        if (!(await useActiveWorkspace(tx, input.workspaceId))) {
          return { kind: 'ARCHIVED' };
        }
        const run = await insertRun(tx, input.workspaceId, 'CHECK', input.actor, input.report);
        const actor = auditActor(input.actor);
        await insertAudit(tx, { actor, workspaceId: input.workspaceId, operation: 'RECONCILIATION_RUN', resource: 'RECONCILIATION_RUN', resourceId: run.id, changed: true, correlationId: input.correlationId });
        const createdHolds: StoredHold[] = [];
        for (const draft of input.holds) {
          const accountId = draft.scope === 'ACCOUNT' ? draft.accountId : null;
          // Índice parcial: um ativo por escopo; repetição ou reconciliação simultânea não duplica.
          const [created] = await tx.$queryRaw<HoldRow[]>`
            INSERT INTO "integrity_hold" AS h ("workspace_id", "scope", "account_id", "reason", "origin_run_id")
            VALUES (${input.workspaceId}::uuid, ${draft.scope}::"integrity_hold_scope", ${accountId}::uuid,
                    ${draft.reason}::"integrity_divergence", ${run.id}::uuid)
            ON CONFLICT DO NOTHING
            RETURNING ${HOLD_COLUMNS}`;
          if (created !== undefined) {
            createdHolds.push(toHold(created));
            await insertAudit(tx, { actor, workspaceId: input.workspaceId, operation: 'INTEGRITY_HOLD_CREATE', resource: 'INTEGRITY_HOLD', resourceId: created.id, changed: true, correlationId: input.correlationId });
          }
        }
        return { kind: 'RECORDED', run, createdHolds };
      }, TRANSACTION),
    );
  }

  release(input: ReleaseInput): Promise<ReleaseResult> {
    return inSpan('integrity.release', async () => {
      const result = await this.releaseIn(input);
      markOutcome({ result: result.kind, workspaceId: input.workspaceId });
      return result;
    }, (error) => (error instanceof IntegrityError ? error.code : undefined));
  }

  private releaseIn(input: ReleaseInput): Promise<ReleaseResult> {
    return this.guard(() =>
      this.client.$transaction(async (tx): Promise<ReleaseResult> => {
        const { workspaceId, target } = input;
        await lockFor(tx, workspaceId, target.scope === 'WORKSPACE' ? [{ scope: 'WORKSPACE', reason: 'WORKSPACE_TOTAL_NONZERO' }] : [{ scope: 'ACCOUNT', accountId: target.accountId, reason: 'BALANCE_MISMATCH' }]);
        const scopeCondition = target.scope === 'WORKSPACE' ? Prisma.sql`h."scope" = 'WORKSPACE'` : Prisma.sql`h."scope" = 'ACCOUNT' AND h."account_id" = ${target.accountId}::uuid`;
        const [hold] = await tx.$queryRaw<HoldRow[]>`
          SELECT ${HOLD_COLUMNS} FROM "integrity_hold" h
           WHERE h."workspace_id" = ${workspaceId}::uuid AND h."released_at" IS NULL AND ${scopeCondition}
             FOR UPDATE`;
        if (hold === undefined) {
          return { kind: 'NO_HOLD' };
        }
        const run = await insertRun(tx, workspaceId, 'RELEASE', { type: 'OPERATOR' }, input.report);
        const actor: AuditActor = { type: 'OPERATOR' };
        await insertAudit(tx, { actor, workspaceId, operation: 'RECONCILIATION_RUN', resource: 'RECONCILIATION_RUN', resourceId: run.id, changed: true, correlationId: input.correlationId });
        // Confere de novo sob a trava: a reconciliação nova e o estado atual do escopo precisam estar consistentes.
        const current = reconcile(workspaceId, await readWorkspaceSnapshot(tx, workspaceId));
        if (!scopeConsistent(input.report, target) || !scopeConsistent(current, target)) {
          await insertAudit(tx, { actor, workspaceId, operation: 'INTEGRITY_HOLD_RELEASE', resource: 'INTEGRITY_HOLD', resourceId: hold.id, changed: false, correlationId: input.correlationId });
          return { kind: 'DIVERGENT', run };
        }
        const [released] = await tx.$queryRaw<HoldRow[]>`
          UPDATE "integrity_hold" h
             SET "released_at" = clock_timestamp(), "release_run_id" = ${run.id}::uuid, "release_justification" = ${input.justification}
           WHERE h."id" = ${hold.id}::uuid
          RETURNING ${HOLD_COLUMNS}`;
        if (released === undefined) {
          throw new IntegrityError('INTEGRITY_FAILED');
        }
        await insertAudit(tx, { actor, workspaceId, operation: 'INTEGRITY_HOLD_RELEASE', resource: 'INTEGRITY_HOLD', resourceId: hold.id, changed: true, correlationId: input.correlationId });
        return { kind: 'RELEASED', hold: toHold(released), run };
      }, TRANSACTION),
    );
  }

  listRuns(workspaceId: string, query: ListQuery): Promise<readonly StoredRun[]> {
    return this.guard(async () => {
      const continuation = query.after === null ? Prisma.empty : Prisma.sql`AND (r."created_at", r."id") < (${query.after.createdAt}::timestamptz, ${query.after.id}::uuid)`;
      const rows = await this.client.$queryRaw<RunRow[]>`
        SELECT ${RUN_COLUMNS} FROM "reconciliation_run" r
         WHERE r."workspace_id" = ${workspaceId}::uuid ${continuation}
         ORDER BY r."created_at" DESC, r."id" DESC
         LIMIT ${query.limit}`;
      return rows.map(toRun);
    });
  }

  findRun(workspaceId: string, runId: string): Promise<StoredRun | null> {
    return this.guard(async () => {
      const [row] = await this.client.$queryRaw<RunRow[]>`
        SELECT ${RUN_COLUMNS} FROM "reconciliation_run" r WHERE r."workspace_id" = ${workspaceId}::uuid AND r."id" = ${runId}::uuid`;
      return row === undefined ? null : toRun(row);
    });
  }

  listHolds(workspaceId: string, query: HoldListQuery): Promise<readonly StoredHold[]> {
    return this.guard(async () => {
      const continuation = query.after === null ? Prisma.empty : Prisma.sql`AND (h."created_at", h."id") < (${query.after.createdAt}::timestamptz, ${query.after.id}::uuid)`;
      const status =
        query.status === null ? Prisma.empty : query.status === 'ACTIVE' ? Prisma.sql`AND h."released_at" IS NULL` : Prisma.sql`AND h."released_at" IS NOT NULL`;
      const rows = await this.client.$queryRaw<HoldRow[]>`
        SELECT ${HOLD_COLUMNS} FROM "integrity_hold" h
         WHERE h."workspace_id" = ${workspaceId}::uuid ${status} ${continuation}
         ORDER BY h."created_at" DESC, h."id" DESC
         LIMIT ${query.limit}`;
      return rows.map(toHold);
    });
  }

  customersOf(workspaceId: string, accountIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
    return this.guard(async () => {
      if (accountIds.length === 0) {
        return new Map();
      }
      const rows = await this.client.$queryRaw<{ accountId: string; customerId: string }[]>`
        SELECT "account_id"::text AS "accountId", "identity_id"::text AS "customerId" FROM "customer_account"
         WHERE "workspace_id" = ${workspaceId}::uuid AND "account_id" = ANY(${[...accountIds]}::uuid[])`;
      return new Map(rows.map((row) => [row.accountId, row.customerId]));
    });
  }

  /** Falha de banco vira erro tipado, sem detalhes do driver. */
  private async guard<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof IntegrityError) {
        throw error;
      }
      throw new IntegrityError('INTEGRITY_FAILED', { technicalCode: databaseErrorCode(error), cause: error });
    }
  }
}

/** Escritas do facilitador reconferem o vínculo na própria transação. */
async function facilitatorAllowed(tx: Tx, identityId: string, workspaceId: string): Promise<boolean> {
  await lockFacilitatorUse(tx, identityId);
  const allowed = await tx.$queryRaw<unknown[]>`
    SELECT 1 AS "ok" FROM "user_identity" f
      JOIN "workspace_membership" m ON m."identity_id" = f."id" AND m."status" = 'ACTIVE'
     WHERE f."id" = ${identityId}::uuid AND f."status" = 'ACTIVE' AND f."profile" = 'FACILITATOR'
       AND m."workspace_id" = ${workspaceId}::uuid`;
  return allowed.length === 1;
}

/**
 * Travas na mesma ordem das movimentações: congelamento, trava exclusiva do workspace; bloqueio de conta, trava
 * compartilhada e as linhas das contas em ordem de id (FOR NO KEY UPDATE, como o PaymentExecution). Sem bloqueio a
 * criar, nada é travado: a evidência não disputa com as movimentações.
 */
async function lockFor(tx: Tx, workspaceId: string, holds: readonly HoldDraft[]): Promise<void> {
  if (holds.some((hold) => hold.scope === 'WORKSPACE')) {
    await lockWorkspaceExclusive(tx, workspaceId);
    return;
  }
  const accountIds = holds.flatMap((hold) => (hold.scope === 'ACCOUNT' ? [hold.accountId] : []));
  if (accountIds.length === 0) {
    return;
  }
  await lockWorkspaceUse(tx, workspaceId);
  await tx.$queryRaw`
    SELECT "id" FROM "account"
     WHERE "workspace_id" = ${workspaceId}::uuid AND "id" = ANY(${accountIds}::uuid[])
     ORDER BY "id"
       FOR NO KEY UPDATE`;
}

async function insertRun(tx: Tx, workspaceId: string, purpose: RunPurpose, actor: RunActor, report: ReconciliationReport): Promise<StoredRun> {
  const identityId = actor.type === 'FACILITATOR' ? actor.access.identityId : null;
  const divergences = JSON.stringify(toStoredDivergences(report.divergences));
  const [row] = await tx.$queryRaw<RunRow[]>`
    INSERT INTO "reconciliation_run" AS r
      ("workspace_id", "purpose", "actor_type", "actor_identity_id", "consistent", "account_count", "operation_count", "divergences")
    VALUES (${workspaceId}::uuid, ${purpose}::"reconciliation_purpose", ${actor.type === 'OPERATOR' ? 'OPERATOR' : 'IDENTITY'}::"audit_actor_type",
            ${identityId}::uuid, ${report.consistent}, ${report.accountCount}, ${report.operationCount}, ${divergences}::jsonb)
    RETURNING ${RUN_COLUMNS}`;
  if (row === undefined) {
    throw new IntegrityError('INTEGRITY_FAILED');
  }
  return toRun(row);
}
