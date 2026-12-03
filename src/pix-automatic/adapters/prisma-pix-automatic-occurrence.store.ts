import { insertAudit } from '../../audit/adapters/insert-audit.js';
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { IdentityError } from '../../identity/domain/errors.js';
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import { inSpan, markOutcome } from '../../observability/tracing.js';
import { lockClockShared } from '../../persistence/clock-locks.js';
import { databaseErrorCode } from '../../persistence/database-errors.js';
import { lockFacilitatorUse } from '../../persistence/facilitator-locks.js';
import { lockWorkspaceUse } from '../../persistence/workspace-locks.js';
import type { BusinessDate } from '../../simulation-clock/domain/business-date.js';
import type {
  AdjustResult,
  PixAutomaticOccurrenceStore,
  RescanResult,
  StoredOccurrence,
  SyncCounts,
} from '../application/pix-automatic-occurrence.service.js';
import { AUTHORIZATION_ACTORS, type AuthorizationRole } from '../domain/authorization.js';
import {
  type Adjustment,
  type AdjustSnapshot,
  competencesToGenerate,
  OCCURRENCE_STATUSES,
  type OccurrencePosition,
  type OccurrenceStatus,
  type PlannedOccurrence,
} from '../domain/occurrence.js';
import { businessDate, customerIn, todayIn } from './transaction-checks.js';

type Tx = Prisma.TransactionClient;

const TRANSACTION = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 5_000, timeout: 10_000 };

interface OccurrenceRow {
  id: string;
  authorizationId: string;
  competence: string;
  dueDate: string;
  amountCents: bigint;
  status: string;
  statusChangedBy: string | null;
  createdAt: Date;
  statusChangedAt: Date | null;
  amountChangedAt: Date | null;
}

const COLUMNS = Prisma.sql`
  o."id"::text AS "id", o."authorization_id"::text AS "authorizationId", o."competence"::text AS "competence",
  to_char(o."due_date", 'YYYY-MM-DD') AS "dueDate", o."amount_cents" AS "amountCents", o."status"::text AS "status",
  o."status_changed_by"::text AS "statusChangedBy", o."created_at" AS "createdAt", o."status_changed_at" AS "statusChangedAt",
  o."amount_changed_at" AS "amountChangedAt"`;

function toOccurrence(row: OccurrenceRow): StoredOccurrence {
  const status = OCCURRENCE_STATUSES.find((known) => known === row.status);
  const changedBy = row.statusChangedBy === null ? null : AUTHORIZATION_ACTORS.find((known) => known === row.statusChangedBy);
  if (status === undefined || changedBy === undefined) {
    throw new IdentityError('ACCESS_CHECK_FAILED');
  }
  return Object.freeze({
    id: row.id,
    authorizationId: row.authorizationId,
    competence: row.competence,
    dueDate: businessDate(row.dueDate),
    amountCents: row.amountCents,
    status,
    statusChangedBy: changedBy,
    createdAt: row.createdAt,
    statusChangedAt: row.statusChangedAt,
    amountChangedAt: row.amountChangedAt,
  });
}

function continuation(after: OccurrencePosition | null): Prisma.Sql {
  return after === null ? Prisma.empty : Prisma.sql`AND (o."due_date", o."id") < (${after.dueDate}::date, ${after.occurrenceId}::uuid)`;
}

function byStatus(status: OccurrenceStatus | null): Prisma.Sql {
  return status === null ? Prisma.empty : Prisma.sql`AND o."status" = ${status}::"pix_automatic_occurrence_status"`;
}

/**
 * Gera as competências e atualiza a elegibilidade pela data simulada (D44, D45, D38), na transação de quem chama e
 * depois da trava do relógio: aprovação (só a autorização aprovada), mudança do relógio e varredura (todo o workspace).
 * - autorizações ACTIVE travadas em modo compartilhado, para um cancelamento concorrente não perder ocorrências;
 * - geração a partir da última competência existente, numa única inserção, sem duplicar (restrição única);
 * - uma auditoria do sistema por autorização com ocorrência nova;
 * - no workspace todo: SCHEDULED vencida vira DUE; DUE com vencimento futuro (retrocesso) volta a SCHEDULED.
 * Expiradas não geram, mas suas ocorrências abertas continuam pagáveis (D46). Nada movimenta saldo.
 */
export async function syncOccurrencesWithin(
  tx: Tx,
  workspaceId: string,
  clock: { date: BusinessDate; revision: number },
  correlationId: string,
  authorizationId: string | null = null,
): Promise<SyncCounts> {
  const scope = authorizationId === null ? Prisma.empty : Prisma.sql`AND a."id" = ${authorizationId}::uuid`;
  const authorizations = await tx.$queryRaw<{ id: string; dueDay: number; startDate: string; endDate: string | null; defaultAmountCents: bigint; last: string | null }[]>`
    SELECT a."id"::text AS "id", a."due_day"::int AS "dueDay", to_char(a."start_date", 'YYYY-MM-DD') AS "startDate",
           to_char(a."end_date", 'YYYY-MM-DD') AS "endDate", a."default_amount_cents" AS "defaultAmountCents",
           (SELECT max(o."competence")::text FROM "pix_automatic_occurrence" o
             WHERE o."workspace_id" = a."workspace_id" AND o."authorization_id" = a."id") AS "last"
      FROM "pix_automatic_authorization" a
     WHERE a."workspace_id" = ${workspaceId}::uuid AND a."status" = 'ACTIVE' ${scope}
     ORDER BY a."id"
       FOR SHARE OF a`;
  const ids: string[] = [];
  const competences: string[] = [];
  const dueDates: string[] = [];
  const amounts: string[] = [];
  const statuses: string[] = [];
  for (const authorization of authorizations) {
    const planned: readonly PlannedOccurrence[] = competencesToGenerate(
      { dueDay: authorization.dueDay, startDate: businessDate(authorization.startDate), endDate: authorization.endDate === null ? null : businessDate(authorization.endDate) },
      clock.date,
      authorization.last,
    );
    for (const occurrence of planned) {
      ids.push(authorization.id);
      competences.push(occurrence.competence);
      dueDates.push(occurrence.dueDate);
      amounts.push(authorization.defaultAmountCents.toString(10));
      statuses.push(occurrence.status);
    }
  }
  let generated = 0;
  if (ids.length > 0) {
    const inserted = await tx.$queryRaw<{ authorizationId: string }[]>`
      INSERT INTO "pix_automatic_occurrence" ("workspace_id", "authorization_id", "competence", "due_date", "amount_cents", "status", "created_clock_revision")
      SELECT ${workspaceId}::uuid, t."authorization_id", t."competence", t."due_date", t."amount_cents", t."status"::"pix_automatic_occurrence_status", ${clock.revision}::int
        FROM unnest(${ids}::uuid[], ${competences}::text[], ${dueDates}::date[], ${amounts}::bigint[], ${statuses}::text[])
             AS t("authorization_id", "competence", "due_date", "amount_cents", "status")
      ON CONFLICT ("workspace_id", "authorization_id", "competence") DO NOTHING
      RETURNING "authorization_id"::text AS "authorizationId"`;
    generated = inserted.length;
    for (const id of [...new Set(inserted.map((row) => row.authorizationId))].sort()) {
      await insertAudit(tx, {
        actor: { type: 'SYSTEM' },
        workspaceId,
        operation: 'PIX_AUTOMATIC_OCCURRENCE_GENERATE',
        resource: 'PIX_AUTOMATIC_AUTHORIZATION',
        resourceId: id,
        changed: true,
        correlationId,
      });
    }
  }
  if (authorizationId !== null) {
    // Recém-aprovada: as ocorrências já nascem com a elegibilidade da data vigente.
    return { generated, due: 0, scheduled: 0 };
  }
  const due = await tx.$executeRaw`
    UPDATE "pix_automatic_occurrence" SET "status" = 'DUE', "status_changed_by" = 'SYSTEM'
     WHERE "workspace_id" = ${workspaceId}::uuid AND "status" = 'SCHEDULED' AND "due_date" <= ${clock.date}::date`;
  const scheduled = await tx.$executeRaw`
    UPDATE "pix_automatic_occurrence" SET "status" = 'SCHEDULED', "status_changed_by" = 'SYSTEM'
     WHERE "workspace_id" = ${workspaceId}::uuid AND "status" = 'DUE' AND "due_date" > ${clock.date}::date`;
  return { generated, due, scheduled };
}

/** Cancelamento da autorização (§21; D46): as ocorrências ainda não processadas são canceladas na mesma transação. */
export async function cancelOpenOccurrencesWithin(tx: Tx, workspaceId: string, authorizationId: string, actor: AuthorizationRole): Promise<number> {
  return tx.$executeRaw`
    UPDATE "pix_automatic_occurrence" SET "status" = 'CANCELLED', "status_changed_by" = ${actor}::"pix_automatic_actor"
     WHERE "workspace_id" = ${workspaceId}::uuid AND "authorization_id" = ${authorizationId}::uuid AND "status" IN ('SCHEDULED', 'DUE')`;
}

export class PrismaPixAutomaticOccurrenceStore implements PixAutomaticOccurrenceStore {
  constructor(private readonly client: PrismaClient) {}

  listForParty(
    workspaceId: string,
    identityId: string,
    authorizationId: string,
    status: OccurrenceStatus | null,
    limit: number,
    after: OccurrencePosition | null,
  ): Promise<readonly StoredOccurrence[] | null> {
    return this.guard(async () => {
      const party = await this.client.$queryRaw<unknown[]>`
        SELECT 1 AS "ok" FROM "pix_automatic_authorization"
         WHERE "id" = ${authorizationId}::uuid AND "workspace_id" = ${workspaceId}::uuid
           AND (${identityId}::uuid IN ("receiver_identity_id", "payer_identity_id"))`;
      if (party.length !== 1) {
        return null;
      }
      const rows = await this.client.$queryRaw<OccurrenceRow[]>`
        SELECT ${COLUMNS} FROM "pix_automatic_occurrence" o
         WHERE o."workspace_id" = ${workspaceId}::uuid AND o."authorization_id" = ${authorizationId}::uuid ${byStatus(status)} ${continuation(after)}
         ORDER BY o."due_date" DESC, o."id" DESC LIMIT ${limit}`;
      return rows.map(toOccurrence);
    });
  }

  listForWorkspace(workspaceId: string, status: OccurrenceStatus | null, limit: number, after: OccurrencePosition | null): Promise<readonly StoredOccurrence[]> {
    return this.guard(async () => {
      const rows = await this.client.$queryRaw<OccurrenceRow[]>`
        SELECT ${COLUMNS} FROM "pix_automatic_occurrence" o
         WHERE o."workspace_id" = ${workspaceId}::uuid ${byStatus(status)} ${continuation(after)}
         ORDER BY o."due_date" DESC, o."id" DESC LIMIT ${limit}`;
      return rows.map(toOccurrence);
    });
  }

  adjust(access: WorkspaceAccess, occurrenceId: string, rule: (snapshot: AdjustSnapshot) => Adjustment, correlationId: string): Promise<AdjustResult> {
    return inSpan('pix.automatic.occurrence.adjust', async () => {
      const result = await this.adjustIn(access, occurrenceId, rule, correlationId);
      markOutcome(result.kind === 'RECORDED'
        ? { result: result.replayed ? 'REPLAYED' : 'CHANGED', operationId: result.occurrence.id }
        : { result: result.kind === 'REFUSED' ? result.decision : result.kind });
      return result;
    });
  }

  rescan(access: WorkspaceAccess, correlationId: string): Promise<RescanResult> {
    return inSpan('pix.automatic.rescan', async () => {
      const result = await this.rescanIn(access, correlationId);
      markOutcome(result.kind === 'DONE' ? { result: 'DONE', count: result.counts.generated } : { result: result.kind });
      return result;
    });
  }

  private adjustIn(access: WorkspaceAccess, occurrenceId: string, rule: (snapshot: AdjustSnapshot) => Adjustment, correlationId: string): Promise<AdjustResult> {
    return this.guard(() =>
      this.client.$transaction(async (tx): Promise<AdjustResult> => {
        const state = await customerIn(tx, access);
        if (state !== 'OK') {
          return { kind: state };
        }
        // Mesma ordem das demais operações: trava do relógio antes das linhas que a mudança do relógio também altera.
        await lockClockShared(tx, access.workspaceId);
        const [row] = await tx.$queryRaw<{ status: string; amountCents: bigint; approvedLimitCents: bigint | null; receiverId: string }[]>`
          SELECT o."status"::text AS "status", o."amount_cents" AS "amountCents", a."approved_limit_cents" AS "approvedLimitCents",
                 a."receiver_identity_id"::text AS "receiverId"
            FROM "pix_automatic_occurrence" o
            JOIN "pix_automatic_authorization" a ON a."id" = o."authorization_id" AND a."workspace_id" = o."workspace_id"
           WHERE o."id" = ${occurrenceId}::uuid AND o."workspace_id" = ${access.workspaceId}::uuid
             AND (${access.identityId}::uuid IN (a."receiver_identity_id", a."payer_identity_id"))
             FOR UPDATE OF o`;
        if (row === undefined) {
          return { kind: 'NOT_FOUND' };
        }
        const status = OCCURRENCE_STATUSES.find((known) => known === row.status);
        if (status === undefined || row.approvedLimitCents === null) {
          throw new IdentityError('ACCESS_CHECK_FAILED');
        }
        const decision = rule({
          status,
          amountCents: row.amountCents,
          approvedLimitCents: row.approvedLimitCents,
          party: row.receiverId === access.identityId ? 'RECEIVER' : 'PAYER',
        });
        if (decision.kind === 'REPLAY') {
          return { kind: 'RECORDED', occurrence: await this.read(tx, access.workspaceId, occurrenceId), replayed: true };
        }
        if (decision.kind !== 'APPLY') {
          return { kind: 'REFUSED', decision: decision.kind };
        }
        await tx.$executeRaw`
          UPDATE "pix_automatic_occurrence" SET "amount_cents" = ${decision.amountCents}
           WHERE "id" = ${occurrenceId}::uuid AND "workspace_id" = ${access.workspaceId}::uuid`;
        await insertAudit(tx, {
          actor: { type: 'IDENTITY', identityId: access.identityId, profile: access.role },
          workspaceId: access.workspaceId,
          operation: 'PIX_AUTOMATIC_OCCURRENCE_ADJUST',
          resource: 'PIX_AUTOMATIC_OCCURRENCE',
          resourceId: occurrenceId,
          changed: true,
          correlationId,
        });
        return { kind: 'RECORDED', occurrence: await this.read(tx, access.workspaceId, occurrenceId), replayed: false };
      }, TRANSACTION),
    );
  }

  private rescanIn(access: WorkspaceAccess, correlationId: string): Promise<RescanResult> {
    return this.guard(() =>
      this.client.$transaction(async (tx): Promise<RescanResult> => {
        await lockFacilitatorUse(tx, access.identityId);
        const allowed = await tx.$queryRaw<unknown[]>`
          SELECT 1 AS "ok" FROM "user_identity" f
            JOIN "workspace_membership" m ON m."identity_id" = f."id" AND m."status" = 'ACTIVE'
           WHERE f."id" = ${access.identityId}::uuid AND f."status" = 'ACTIVE' AND f."profile" = 'FACILITATOR'
             AND m."workspace_id" = ${access.workspaceId}::uuid`;
        if (allowed.length !== 1) {
          return { kind: 'DENIED' };
        }
        await lockWorkspaceUse(tx, access.workspaceId);
        const [workspace] = await tx.$queryRaw<{ status: string }[]>`
          SELECT "status"::text AS "status" FROM "workspace" WHERE "id" = ${access.workspaceId}::uuid`;
        if (workspace?.status !== 'ACTIVE') {
          return { kind: 'ARCHIVED' };
        }
        await lockClockShared(tx, access.workspaceId);
        const counts = await syncOccurrencesWithin(tx, access.workspaceId, await todayIn(tx, access.workspaceId), correlationId);
        await insertAudit(tx, {
          actor: { type: 'IDENTITY', identityId: access.identityId, profile: access.role },
          workspaceId: access.workspaceId,
          operation: 'PIX_AUTOMATIC_SCHEDULER_RESCAN',
          resource: 'WORKSPACE',
          resourceId: access.workspaceId,
          changed: counts.generated + counts.due + counts.scheduled > 0,
          correlationId,
        });
        return { kind: 'DONE', counts };
      }, TRANSACTION),
    );
  }

  private async read(tx: Tx, workspaceId: string, occurrenceId: string): Promise<StoredOccurrence> {
    const [row] = await tx.$queryRaw<OccurrenceRow[]>`
      SELECT ${COLUMNS} FROM "pix_automatic_occurrence" o WHERE o."id" = ${occurrenceId}::uuid AND o."workspace_id" = ${workspaceId}::uuid`;
    if (row === undefined) {
      throw new IdentityError('ACCESS_CHECK_FAILED');
    }
    return toOccurrence(row);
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
