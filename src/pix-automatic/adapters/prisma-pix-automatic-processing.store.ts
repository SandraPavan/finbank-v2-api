// Processamento do PIX Automático em PostgreSQL (DEV-056). Ordem de travas, igual às demais operações do módulo:
// uso do workspace → pausa da turma → relógio → linhas. Lease e instantes pelo tempo real do banco (`clock_timestamp()`),
// nunca pela data simulada. Nada aqui toca saldo, operação ou lançamento.
import { insertAudit } from '../../audit/adapters/insert-audit.js';
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { IdentityError } from '../../identity/domain/errors.js';
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import { inSpan, markOutcome } from '../../observability/tracing.js';
import { lockClockShared } from '../../persistence/clock-locks.js';
import { databaseErrorCode } from '../../persistence/database-errors.js';
import { lockWorkspaceUse } from '../../persistence/workspace-locks.js';
import type { SyncCounts } from '../application/pix-automatic-occurrence.service.js';
import type {
  ClaimRequest,
  PauseResult,
  PixAutomaticProcessingStore,
  PixAutomaticSchedulerStore,
  ProcessingState,
  StateResult,
  WakeRequest,
} from '../application/pix-automatic-processing.service.js';
import type { Claim, WorkspaceSkip } from '../domain/processing.js';
import { syncOccurrencesWithin } from './prisma-pix-automatic-occurrence.store.js';
import { facilitatorIn, todayIn } from './transaction-checks.js';

type Tx = Prisma.TransactionClient;

const TRANSACTION = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 5_000, timeout: 10_000 };

const pauseKey = (id: string): string => `finbank:pix-automatic-pause:${id}`;

/** Reivindicação e sincronização da turma: convivem entre si e esperam uma pausa em curso. */
async function lockPauseShared(tx: Tx, workspaceId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${pauseKey(workspaceId)}, 0))`;
}

/** Pausa ou retomada: espera as reivindicações em curso; depois do commit, nenhuma nova lê o estado anterior. */
async function lockPauseExclusive(tx: Tx, workspaceId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${pauseKey(workspaceId)}, 0))`;
}

/** Estado vigente da pausa (sem revisão, não pausado), lido depois da trava. */
async function pauseIn(tx: Tx, workspaceId: string): Promise<{ paused: boolean; revision: number; changedAt: Date | null }> {
  const [row] = await tx.$queryRaw<{ paused: boolean; revision: number; changedAt: Date }[]>`
    SELECT "paused", "revision", "created_at" AS "changedAt" FROM "pix_automatic_processing_revision"
     WHERE "workspace_id" = ${workspaceId}::uuid ORDER BY "revision" DESC LIMIT 1`;
  return row === undefined ? { paused: false, revision: 0, changedAt: null } : row;
}

/** Workspace ativo e não pausado, reconferido na transação, depois do uso do workspace e da trava da pausa. */
async function processableIn(tx: Tx, workspaceId: string): Promise<'OK' | WorkspaceSkip> {
  await lockWorkspaceUse(tx, workspaceId);
  const [workspace] = await tx.$queryRaw<{ status: string }[]>`
    SELECT "status"::text AS "status" FROM "workspace" WHERE "id" = ${workspaceId}::uuid`;
  if (workspace?.status !== 'ACTIVE') {
    return 'ARCHIVED';
  }
  await lockPauseShared(tx, workspaceId);
  return (await pauseIn(tx, workspaceId)).paused ? 'PAUSED' : 'OK';
}

/**
 * Janela de recuperação vencida (D57): suspende as séries de ocorrências DUE cuja primeira falha é mais antiga que a
 * janela, sem reivindicação vigente (a tentativa em curso decide sozinha). Ordem de travas: ocorrência, depois a série,
 * como no registro da falha e na nova série. Auditoria pelo sistema, com a correlação do ciclo.
 */
async function suspendExpiredWindows(tx: Tx, workspaceId: string, windowSeconds: number, correlationId: string): Promise<void> {
  const expired = await tx.$queryRaw<{ id: string }[]>`
    SELECT o."id"::text AS "id" FROM "pix_automatic_occurrence" o
      JOIN "pix_automatic_retry" r ON r."occurrence_id" = o."id"
      LEFT JOIN "pix_automatic_claim" c ON c."occurrence_id" = o."id"
     WHERE o."workspace_id" = ${workspaceId}::uuid AND o."status" = 'DUE'
       AND r."suspended_at" IS NULL AND r."attempts" > 0
       AND r."first_failure_at" + make_interval(secs => ${windowSeconds}::int) <= clock_timestamp()
       AND (c."occurrence_id" IS NULL OR c."released_at" IS NOT NULL OR c."lease_expires_at" <= clock_timestamp())
       FOR UPDATE OF o SKIP LOCKED`;
  for (const { id } of expired) {
    await tx.$executeRaw`
      UPDATE "pix_automatic_retry" SET "suspended_at" = clock_timestamp(), "suspension_reason" = 'WINDOW', "next_attempt_at" = NULL
       WHERE "occurrence_id" = ${id}::uuid AND "workspace_id" = ${workspaceId}::uuid`;
    await insertAudit(tx, {
      actor: { type: 'SYSTEM' },
      workspaceId,
      operation: 'PIX_AUTOMATIC_OCCURRENCE_SUSPEND',
      resource: 'PIX_AUTOMATIC_OCCURRENCE',
      resourceId: id,
      changed: true,
      correlationId,
    });
  }
}

export class PrismaPixAutomaticProcessingStore implements PixAutomaticProcessingStore, PixAutomaticSchedulerStore {
  constructor(private readonly client: PrismaClient) {}

  async activeWorkspaces(): Promise<readonly string[]> {
    const rows = await this.guard(() =>
      this.client.$queryRaw<{ id: string }[]>`
        SELECT w."id"::text AS "id" FROM "workspace" w
         WHERE w."status" = 'ACTIVE'
           AND NOT coalesce((SELECT r."paused" FROM "pix_automatic_processing_revision" r
                              WHERE r."workspace_id" = w."id" ORDER BY r."revision" DESC LIMIT 1), false)
           AND (EXISTS (SELECT 1 FROM "pix_automatic_authorization" a WHERE a."workspace_id" = w."id" AND a."status" = 'ACTIVE')
             OR EXISTS (SELECT 1 FROM "pix_automatic_occurrence" o WHERE o."workspace_id" = w."id" AND o."status" IN ('SCHEDULED', 'DUE')))
         ORDER BY w."id"`,
    );
    return rows.map((row) => row.id);
  }

  syncWorkspace(workspaceId: string, correlationId: string, variant = false): Promise<SyncCounts | WorkspaceSkip> {
    return inSpan('pix.automatic.cycle', async () => {
      const result = await this.guard(() =>
        this.client.$transaction(async (tx): Promise<SyncCounts | WorkspaceSkip> => {
          const state = await processableIn(tx, workspaceId);
          if (state !== 'OK') {
            return state;
          }
          await lockClockShared(tx, workspaceId);
          const counts = await syncOccurrencesWithin(tx, workspaceId, await todayIn(tx, workspaceId), correlationId, null, variant);
          await tx.$executeRaw`
            INSERT INTO "pix_automatic_workspace_cycle" ("workspace_id", "last_cycle_at", "last_correlation_id")
            VALUES (${workspaceId}::uuid, clock_timestamp(), ${correlationId})
            ON CONFLICT ("workspace_id") DO UPDATE SET "last_cycle_at" = EXCLUDED."last_cycle_at", "last_correlation_id" = EXCLUDED."last_correlation_id"`;
          return counts;
        }, TRANSACTION),
      );
      markOutcome(typeof result === 'string'
        ? { result, workspaceId, correlationId }
        : { result: 'DONE', workspaceId, correlationId, count: result.generated + result.due + result.scheduled });
      return result;
    });
  }

  /**
   * Reivindicação atômica (D48): as ocorrências DUE livres (sem reivindicação, liberada ou com lease vencido) são travadas
   * com `SKIP LOCKED`, de modo que dois workers nunca peguem a mesma; a linha da reivindicação é criada com token 1 ou
   * reaproveitada com token maior só se continuar livre. Grava a revisão do relógio vigente (§20).
   */
  claim(workspaceId: string, request: ClaimRequest, correlationId: string): Promise<readonly Claim[] | WorkspaceSkip> {
    return inSpan('pix.automatic.claim', async () => {
      const result = await this.guard(() =>
        this.client.$transaction(async (tx): Promise<readonly Claim[] | WorkspaceSkip> => {
          const state = await processableIn(tx, workspaceId);
          if (state !== 'OK') {
            return state;
          }
          await lockClockShared(tx, workspaceId);
          const { revision } = await todayIn(tx, workspaceId);
          await suspendExpiredWindows(tx, workspaceId, request.windowSeconds, correlationId);
          // Livres (sem reivindicação vigente) e fora da série técnica: sem série, ou nem suspensa nem aguardando o
          // intervalo da próxima tentativa (DEV-058).
          const available = await tx.$queryRaw<{ id: string }[]>`
            SELECT o."id"::text AS "id" FROM "pix_automatic_occurrence" o
              LEFT JOIN "pix_automatic_claim" c ON c."occurrence_id" = o."id"
              LEFT JOIN "pix_automatic_retry" r ON r."occurrence_id" = o."id"
             WHERE o."workspace_id" = ${workspaceId}::uuid AND o."status" = 'DUE'
               AND (c."occurrence_id" IS NULL OR c."released_at" IS NOT NULL OR c."lease_expires_at" <= clock_timestamp())
               AND (r."occurrence_id" IS NULL OR (r."suspended_at" IS NULL AND (r."next_attempt_at" IS NULL OR r."next_attempt_at" <= clock_timestamp())))
             ORDER BY o."due_date", o."id"
             LIMIT ${request.batch}
               FOR UPDATE OF o SKIP LOCKED`;
          if (available.length === 0) {
            return [];
          }
          const rows = await tx.$queryRaw<{ occurrenceId: string; fencingToken: bigint; clockRevision: number }[]>`
            INSERT INTO "pix_automatic_claim" ("occurrence_id", "workspace_id", "fencing_token", "worker_id", "clock_revision", "lease_expires_at")
            SELECT t."id", ${workspaceId}::uuid, 1, ${request.workerId}, ${revision}::int,
                   clock_timestamp() + make_interval(secs => ${request.leaseSeconds}::int)
              FROM unnest(${available.map((row) => row.id)}::uuid[]) AS t("id")
            ON CONFLICT ("occurrence_id") DO UPDATE
               SET "fencing_token" = "pix_automatic_claim"."fencing_token" + 1, "worker_id" = EXCLUDED."worker_id",
                   "clock_revision" = EXCLUDED."clock_revision", "claimed_at" = clock_timestamp(),
                   "lease_expires_at" = EXCLUDED."lease_expires_at", "released_at" = NULL
             WHERE "pix_automatic_claim"."released_at" IS NOT NULL OR "pix_automatic_claim"."lease_expires_at" <= clock_timestamp()
            RETURNING "occurrence_id"::text AS "occurrenceId", "fencing_token" AS "fencingToken", "clock_revision" AS "clockRevision"`;
          return rows.map((row) => Object.freeze({ occurrenceId: row.occurrenceId, workspaceId, fencingToken: row.fencingToken, clockRevision: row.clockRevision }));
        }, TRANSACTION),
      );
      markOutcome(typeof result === 'string' ? { result, workspaceId, correlationId } : { result: 'CLAIMED', workspaceId, correlationId, count: result.length });
      return result;
    });
  }

  async release(claim: Claim): Promise<boolean> {
    const changed = await this.guard(() =>
      this.client.$executeRaw`
        UPDATE "pix_automatic_claim" SET "released_at" = clock_timestamp()
         WHERE "occurrence_id" = ${claim.occurrenceId}::uuid AND "workspace_id" = ${claim.workspaceId}::uuid
           AND "fencing_token" = ${claim.fencingToken} AND "released_at" IS NULL`,
    );
    return changed === 1;
  }

  async renew(claim: Claim, leaseSeconds: number): Promise<boolean> {
    const changed = await this.guard(() =>
      this.client.$executeRaw`
        UPDATE "pix_automatic_claim" SET "lease_expires_at" = clock_timestamp() + make_interval(secs => ${leaseSeconds}::int)
         WHERE "occurrence_id" = ${claim.occurrenceId}::uuid AND "workspace_id" = ${claim.workspaceId}::uuid
           AND "fencing_token" = ${claim.fencingToken} AND "released_at" IS NULL AND "lease_expires_at" > clock_timestamp()
           AND clock_timestamp() + make_interval(secs => ${leaseSeconds}::int) > "lease_expires_at"`,
    );
    return changed === 1;
  }

  /** Dois workers nunca consomem o mesmo pedido (`SKIP LOCKED`); o pedido é consumido mesmo que o ciclo falhe depois. */
  async consumeWakeRequests(limit: number): Promise<readonly WakeRequest[]> {
    return this.guard(() =>
      this.client.$queryRaw<WakeRequest[]>`
        UPDATE "pix_automatic_cycle_request" SET "consumed_at" = clock_timestamp()
         WHERE "id" IN (SELECT "id" FROM "pix_automatic_cycle_request" WHERE "consumed_at" IS NULL
                         ORDER BY "requested_at", "id" LIMIT ${limit} FOR UPDATE SKIP LOCKED)
        RETURNING "workspace_id"::text AS "workspaceId", "correlation_id" AS "correlationId"`,
    );
  }

  state(access: WorkspaceAccess): Promise<StateResult> {
    return this.guard(() =>
      this.client.$transaction(async (tx): Promise<StateResult> => {
        const allowed = await facilitatorIn(tx, access);
        if (allowed === 'DENIED') {
          return { kind: 'DENIED' };
        }
        return { kind: 'OK', state: await this.stateIn(tx, access.workspaceId) };
      }, TRANSACTION),
    );
  }

  setPaused(access: WorkspaceAccess, rule: (current: boolean) => 'REPLAY' | 'APPLY', paused: boolean, correlationId: string): Promise<PauseResult> {
    return inSpan('pix.automatic.scheduler.pause', async () => {
      const result = await this.guard(() =>
        this.client.$transaction(async (tx): Promise<PauseResult> => {
          const allowed = await facilitatorIn(tx, access);
          if (allowed !== 'OK') {
            return { kind: allowed };
          }
          await lockPauseExclusive(tx, access.workspaceId);
          const current = await pauseIn(tx, access.workspaceId);
          if (rule(current.paused) === 'REPLAY') {
            return { kind: 'RECORDED', state: await this.stateIn(tx, access.workspaceId), replayed: true };
          }
          await tx.$executeRaw`
            INSERT INTO "pix_automatic_processing_revision" ("workspace_id", "revision", "paused", "created_by")
            VALUES (${access.workspaceId}::uuid, ${current.revision + 1}::int, ${paused}, ${access.identityId}::uuid)`;
          await insertAudit(tx, {
            actor: { type: 'IDENTITY', identityId: access.identityId, profile: access.role },
            workspaceId: access.workspaceId,
            operation: paused ? 'PIX_AUTOMATIC_SCHEDULER_PAUSE' : 'PIX_AUTOMATIC_SCHEDULER_RESUME',
            resource: 'WORKSPACE',
            resourceId: access.workspaceId,
            changed: true,
            correlationId,
          });
          return { kind: 'RECORDED', state: await this.stateIn(tx, access.workspaceId), replayed: false };
        }, TRANSACTION),
      );
      markOutcome(result.kind === 'RECORDED'
        ? { result: result.replayed ? 'REPLAYED' : 'CHANGED', workspaceId: access.workspaceId }
        : { result: result.kind });
      return result;
    });
  }

  private async stateIn(tx: Tx, workspaceId: string): Promise<ProcessingState> {
    const pause = await pauseIn(tx, workspaceId);
    const [row] = await tx.$queryRaw<{ lastCycleAt: Date | null; activeClaims: number }[]>`
      SELECT (SELECT "last_cycle_at" FROM "pix_automatic_workspace_cycle" WHERE "workspace_id" = ${workspaceId}::uuid) AS "lastCycleAt",
             (SELECT count(*)::int FROM "pix_automatic_claim"
               WHERE "workspace_id" = ${workspaceId}::uuid AND "released_at" IS NULL AND "lease_expires_at" > clock_timestamp()) AS "activeClaims"`;
    if (row === undefined) {
      throw new IdentityError('ACCESS_CHECK_FAILED');
    }
    return Object.freeze({ paused: pause.paused, changedAt: pause.changedAt, lastCycleAt: row.lastCycleAt, activeClaims: row.activeClaims });
  }

  /** Falha de banco vira falha de verificação tipada, sem detalhes. */
  private async guard<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof IdentityError) {
        throw error;
      }
      throw new IdentityError('ACCESS_CHECK_FAILED', databaseErrorCode(error));
    }
  }
}
