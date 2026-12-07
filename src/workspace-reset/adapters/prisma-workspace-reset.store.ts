// Reinício de turma em PostgreSQL (DEV-075). Uma transação: confere o vínculo, segura a trava exclusiva da turma
// anterior (espera as escritas em curso e impede novas), trata a repetição idempotente, revoga o código de inscrição,
// chama a função dedicada (arquiva, cria a sucessora com o alias, copia os vínculos de facilitador, revoga sessões e
// credenciais dos clientes e grava o registro) e prepara a massa da sucessora pelo PaymentExecution.
import { insertAudit } from '../../audit/adapters/insert-audit.js';
import type { AuditActor } from '../../audit/domain/audit.js';
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { IdentityError } from '../../identity/domain/errors.js';
import type { WorkspaceModality } from '../../identity/domain/workspace-modality.js';
import { countWorkspacePreparation } from '../../observability/metrics.js';
import { inSpan, markOutcome } from '../../observability/tracing.js';
import { databaseErrorCode } from '../../persistence/database-errors.js';
import { lockFacilitatorUse } from '../../persistence/facilitator-locks.js';
import { lockWorkspaceExclusive, lockWorkspaceUse } from '../../persistence/workspace-locks.js';
import type { PreparedCustomer } from '../../workspace-preparation/application/workspace-preparation.service.js';
import { populateWorkspace } from '../../workspace-preparation/adapters/prisma-workspace-preparation.store.js';
import type { ResetInput, ResetRecord, ResetResult, WorkspaceResetStore } from '../application/workspace-reset.service.js';

type Tx = Prisma.TransactionClient;

/** Até dez clientes com credencial, conta e crédito, como a preparação: folga de tempo, não meta. */
const TRANSACTION = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 5_000, timeout: 30_000 };

class OutcomeSignal extends Error {
  constructor(readonly kind: 'DENIED' | 'ARCHIVED') {
    super(kind);
  }
}

function required<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) {
    throw new IdentityError('ACCESS_CHECK_FAILED');
  }
  return value;
}

interface ResetRow {
  id: string;
  oldWorkspaceId: string;
  newWorkspaceId: string;
  idempotencyKey: string;
  fingerprint: string;
  createdBy: string;
  createdAt: Date;
}

/** Turma nova e registro do reinício, lidos depois do commit ou na repetição (sem credenciais). */
async function readRecord(tx: Pick<Tx, '$queryRaw'>, reset: ResetRow): Promise<ResetRecord> {
  const [head] = await tx.$queryRaw<
    { preparationId: string; alias: string; modality: WorkspaceModality; seedId: string; seedVersion: number; customers: number; initialCreditCents: bigint; createdAt: Date; archivedAlias: string | null }[]
  >`
    SELECT p."id"::text AS "preparationId", w."alias", w."modality"::text AS "modality", p."seed_id" AS "seedId",
           p."seed_version" AS "seedVersion", p."customers", p."initial_credit_cents" AS "initialCreditCents", p."created_at" AS "createdAt",
           o."archived_alias" AS "archivedAlias"
      FROM "workspace_preparation" p
      JOIN "workspace" w ON w."id" = p."workspace_id"
      JOIN "workspace" o ON o."id" = ${reset.oldWorkspaceId}::uuid
     WHERE p."workspace_id" = ${reset.newWorkspaceId}::uuid`;
  const found = required(head);
  const items = await tx.$queryRaw<PreparedCustomer[]>`
    SELECT i."reference", i."identity_id"::text AS "customerId", u."email", i."account_id"::text AS "accountId"
      FROM "workspace_preparation_item" i
      JOIN "user_identity" u ON u."id" = i."identity_id"
     WHERE i."preparation_id" = ${found.preparationId}::uuid
     ORDER BY i."reference"`;
  return {
    resetId: reset.id,
    previousWorkspaceId: reset.oldWorkspaceId,
    archivedAlias: found.archivedAlias,
    createdAt: reset.createdAt,
    workspace: {
      preparationId: found.preparationId,
      workspaceId: reset.newWorkspaceId,
      alias: required(found.alias),
      modality: found.modality,
      seedId: found.seedId,
      seedVersion: found.seedVersion,
      customers: found.customers,
      initialCreditCents: found.initialCreditCents,
      createdAt: found.createdAt,
      items,
    },
  };
}

async function existingReset(tx: Tx, oldWorkspaceId: string): Promise<ResetRow | null> {
  const [row] = await tx.$queryRaw<ResetRow[]>`
    SELECT "id"::text AS "id", "old_workspace_id"::text AS "oldWorkspaceId", "new_workspace_id"::text AS "newWorkspaceId",
           "idempotency_key" AS "idempotencyKey", "fingerprint", "created_by"::text AS "createdBy", "created_at" AS "createdAt"
      FROM "workspace_reset" WHERE "old_workspace_id" = ${oldWorkspaceId}::uuid`;
  return row ?? null;
}

/** Código de inscrição vigente da anterior revogado antes do arquivamento, como revisão nova, com auditoria. */
async function revokeEnrollment(tx: Tx, workspaceId: string, actor: AuditActor, correlationId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`finbank:enrollment:${workspaceId}`}, 0))`;
  const [last] = await tx.$queryRaw<{ revision: number; codeHash: string | null }[]>`
    SELECT "revision", "code_hash" AS "codeHash" FROM "workspace_enrollment_code"
     WHERE "workspace_id" = ${workspaceId}::uuid ORDER BY "revision" DESC LIMIT 1`;
  if (last === undefined || last.codeHash === null) {
    return;
  }
  const createdBy = actor.type === 'IDENTITY' ? actor.identityId : null;
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO "workspace_enrollment_code" ("workspace_id", "revision", "code_hash", "created_by")
    VALUES (${workspaceId}::uuid, ${last.revision + 1}::int, NULL, ${createdBy}::uuid)
    RETURNING "id"::text AS "id"`;
  await insertAudit(tx, { actor, workspaceId, operation: 'ENROLLMENT_CODE_REVOKE', resource: 'ENROLLMENT_CODE_REVISION', resourceId: required(row?.id), changed: true, correlationId });
}

async function callReset(tx: Tx, input: ResetInput): Promise<string> {
  try {
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      SELECT "reset_workspace"(${input.access.workspaceId}::uuid, ${input.access.identityId}::uuid, ${input.idempotencyKey},
                               ${input.fingerprint}, ${input.population.correlationId})::text AS "id"`;
    return required(row?.id);
  } catch (error) {
    const code = databaseErrorCode(error);
    if (code === '42501') {
      throw new OutcomeSignal('DENIED');
    }
    // Já arquivada, ou outro reinício gravou antes (registro único por turma).
    if (code === '55000' || code === '23505') {
      throw new OutcomeSignal('ARCHIVED');
    }
    throw error;
  }
}

export class PrismaWorkspaceResetStore implements WorkspaceResetStore {
  constructor(private readonly client: PrismaClient) {}

  reset(input: ResetInput): Promise<ResetResult> {
    return inSpan('workspace.reset', async () => {
      try {
        const result = await this.resetIn(input);
        // Métricas (DEV-063): o reinício prepara uma turma; conta no mesmo instrumento, com resultado próprio.
        countWorkspacePreparation(result.kind === 'RESET' ? 'RESET' : `RESET_${result.kind}`);
        markOutcome(result.kind === 'RESET' || result.kind === 'REPLAYED'
          ? { result: result.kind, workspaceId: result.record.workspace.workspaceId }
          : { result: result.kind });
        return result;
      } catch (error) {
        countWorkspacePreparation('FAILED');
        throw error;
      }
    }, (error) => (error instanceof IdentityError ? error.code : undefined));
  }

  private async resetIn(input: ResetInput): Promise<ResetResult> {
    const { access } = input;
    try {
      return await this.client.$transaction(async (tx): Promise<ResetResult> => {
        await lockFacilitatorUse(tx, access.identityId);
        const allowed = await tx.$queryRaw<unknown[]>`
          SELECT 1 AS "ok" FROM "user_identity" f
            JOIN "workspace_membership" m ON m."identity_id" = f."id" AND m."status" = 'ACTIVE'
           WHERE f."id" = ${access.identityId}::uuid AND f."status" = 'ACTIVE' AND f."profile" = 'FACILITATOR'
             AND m."workspace_id" = ${access.workspaceId}::uuid`;
        if (allowed.length !== 1) {
          return { kind: 'DENIED' };
        }
        // Espera as escritas em curso na anterior (trava compartilhada) e impede novas até o commit.
        await lockWorkspaceExclusive(tx, access.workspaceId);
        const previous = await existingReset(tx, access.workspaceId);
        if (previous !== null) {
          if (previous.idempotencyKey !== input.idempotencyKey || previous.createdBy !== access.identityId) {
            return { kind: 'ARCHIVED' };
          }
          return previous.fingerprint === input.fingerprint ? { kind: 'REPLAYED', record: await readRecord(tx, previous) } : { kind: 'IDEMPOTENCY_CONFLICT' };
        }
        const [workspace] = await tx.$queryRaw<{ status: string; alias: string | null }[]>`
          SELECT "status"::text AS "status", "alias" FROM "workspace" WHERE "id" = ${access.workspaceId}::uuid`;
        if (workspace?.status !== 'ACTIVE') {
          return { kind: 'ARCHIVED' };
        }
        if (workspace.alias !== input.confirmAlias) {
          return { kind: 'CONFIRMATION_MISMATCH' };
        }

        const actor: AuditActor = { type: 'IDENTITY', identityId: access.identityId, profile: 'FACILITATOR' };
        const { correlationId } = input.population;
        await revokeEnrollment(tx, access.workspaceId, actor, correlationId);
        const workspaceId = await callReset(tx, input);
        await lockWorkspaceUse(tx, workspaceId);
        await insertAudit(tx, { actor, workspaceId: access.workspaceId, operation: 'WORKSPACE_RESET', resource: 'WORKSPACE', resourceId: access.workspaceId, changed: true, correlationId });
        await insertAudit(tx, { actor, workspaceId, operation: 'WORKSPACE_RESET', resource: 'WORKSPACE', resourceId: workspaceId, changed: true, correlationId });
        await insertAudit(tx, { actor, workspaceId, operation: 'WORKSPACE_CREATE', resource: 'WORKSPACE', resourceId: workspaceId, changed: true, correlationId });
        const facilitators = await tx.$queryRaw<{ identityId: string }[]>`
          SELECT "identity_id"::text AS "identityId" FROM "workspace_membership"
           WHERE "workspace_id" = ${workspaceId}::uuid ORDER BY "identity_id"`;
        for (const facilitator of facilitators) {
          await insertAudit(tx, { actor, workspaceId, operation: 'MEMBERSHIP_GRANT', resource: 'MEMBERSHIP', resourceId: facilitator.identityId, changed: true, correlationId });
        }

        const population = await populateWorkspace(tx, workspaceId, input.population);
        const reset = required(await existingReset(tx, access.workspaceId));
        const stored = await readRecord(tx, reset);
        // Itens na ordem da massa, a mesma das credenciais geradas pelo serviço.
        const record = { ...stored, workspace: { ...stored.workspace, items: population.items } };
        return { kind: 'RESET', record, credentialExpiresAt: population.expirations };
      }, TRANSACTION);
    } catch (error) {
      if (error instanceof OutcomeSignal) {
        return { kind: error.kind };
      }
      throw error instanceof IdentityError ? error : new IdentityError('ACCESS_CHECK_FAILED', databaseErrorCode(error));
    }
  }
}
