import { insertAudit } from '../../audit/adapters/insert-audit.js';
import { insertOutboxEvent } from '../../notifications/adapters/insert-outbox-event.js';
import type { AuditOperation } from '../../audit/domain/audit.js';
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { IdentityError } from '../../identity/domain/errors.js';
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import { inSpan, markOutcome } from '../../observability/tracing.js';
import { lockClockShared } from '../../persistence/clock-locks.js';
import { databaseErrorCode } from '../../persistence/database-errors.js';
import type { BusinessDate } from '../../simulation-clock/domain/business-date.js';
import type {
  CreateInput,
  CreateResult,
  DecideResult,
  PixAutomaticAuthorizationStore,
  StoredAuthorization,
} from '../application/pix-automatic-authorization.service.js';
import {
  AUTHORIZATION_ACTORS,
  AUTHORIZATION_STATUSES,
  type AuthorizationAction,
  type AuthorizationRole,
  type AuthorizationStatus,
  type Decision,
  type DecisionSnapshot,
  expiresOn,
  type ListPosition,
} from '../domain/authorization.js';
import { cancelOpenOccurrencesWithin, syncOccurrencesWithin } from './prisma-pix-automatic-occurrence.store.js';
import { businessDate, customerIn, todayIn } from './transaction-checks.js';

type Tx = Prisma.TransactionClient;

const TRANSACTION = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 5_000, timeout: 10_000 };

const RESOURCE = 'PIX_AUTOMATIC_AUTHORIZATION' as const;
const OPERATION: Record<AuthorizationAction, AuditOperation> = {
  APPROVE: 'PIX_AUTOMATIC_AUTHORIZATION_APPROVE',
  REJECT: 'PIX_AUTOMATIC_AUTHORIZATION_REJECT',
  CANCEL: 'PIX_AUTOMATIC_AUTHORIZATION_CANCEL',
};

interface AuthorizationRow {
  id: string;
  receiverId: string;
  payerId: string;
  status: string;
  statusChangedBy: string | null;
  description: string;
  defaultAmountCents: bigint;
  suggestedLimitCents: bigint;
  approvedLimitCents: bigint | null;
  dueDay: number;
  startDate: string;
  endDate: string | null;
  createdAt: Date;
  statusChangedAt: Date | null;
  receiverName: string | null;
  receiverCpf: string | null;
  receiverEmail: string;
  payerName: string | null;
  payerCpf: string | null;
  payerEmail: string;
}

/** Autorização da qual a identidade é parte, com as duas partes pelo cadastro aprovado (ou só o e-mail). */
function authorizationQuery(workspaceId: string, identityId: string, condition: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
    SELECT a."id"::text AS "id", a."receiver_identity_id"::text AS "receiverId", a."payer_identity_id"::text AS "payerId",
           a."status"::text AS "status", a."status_changed_by"::text AS "statusChangedBy", a."description",
           a."default_amount_cents" AS "defaultAmountCents", a."suggested_limit_cents" AS "suggestedLimitCents",
           a."approved_limit_cents" AS "approvedLimitCents", a."due_day"::int AS "dueDay",
           to_char(a."start_date", 'YYYY-MM-DD') AS "startDate", to_char(a."end_date", 'YYYY-MM-DD') AS "endDate",
           a."created_at" AS "createdAt", a."status_changed_at" AS "statusChangedAt",
           rr."name" AS "receiverName", rr."cpf" AS "receiverCpf", ri."email" AS "receiverEmail",
           pr."name" AS "payerName", pr."cpf" AS "payerCpf", pi."email" AS "payerEmail"
      FROM "pix_automatic_authorization" a
      JOIN "user_identity" ri ON ri."id" = a."receiver_identity_id"
      LEFT JOIN "onboarding_request" rr ON rr."identity_id" = ri."id" AND rr."workspace_id" = a."workspace_id" AND rr."status" = 'APPROVED'
      JOIN "user_identity" pi ON pi."id" = a."payer_identity_id"
      LEFT JOIN "onboarding_request" pr ON pr."identity_id" = pi."id" AND pr."workspace_id" = a."workspace_id" AND pr."status" = 'APPROVED'
     WHERE a."workspace_id" = ${workspaceId}::uuid
       AND (a."receiver_identity_id" = ${identityId}::uuid OR a."payer_identity_id" = ${identityId}::uuid)
       AND ${condition}`;
}

function toAuthorization(row: AuthorizationRow): StoredAuthorization {
  const status = AUTHORIZATION_STATUSES.find((known) => known === row.status);
  const changedBy = row.statusChangedBy === null ? null : AUTHORIZATION_ACTORS.find((known) => known === row.statusChangedBy);
  if (status === undefined || changedBy === undefined) {
    throw new IdentityError('ACCESS_CHECK_FAILED');
  }
  return {
    id: row.id,
    receiverIdentityId: row.receiverId,
    payerIdentityId: row.payerId,
    status,
    statusChangedBy: changedBy,
    description: row.description,
    defaultAmountCents: row.defaultAmountCents,
    suggestedLimitCents: row.suggestedLimitCents,
    approvedLimitCents: row.approvedLimitCents,
    dueDay: row.dueDay,
    startDate: businessDate(row.startDate),
    endDate: row.endDate === null ? null : businessDate(row.endDate),
    createdAt: row.createdAt,
    statusChangedAt: row.statusChangedAt,
    receiver: { name: row.receiverName, cpf: row.receiverCpf, email: row.receiverEmail },
    payer: { name: row.payerName, cpf: row.payerCpf, email: row.payerEmail },
  };
}

async function readAuthorization(tx: Tx, access: WorkspaceAccess, id: string): Promise<StoredAuthorization> {
  const [row] = await tx.$queryRaw<AuthorizationRow[]>(authorizationQuery(access.workspaceId, access.identityId, Prisma.sql`a."id" = ${id}::uuid`));
  if (row === undefined) {
    throw new IdentityError('ACCESS_CHECK_FAILED');
  }
  return toAuthorization(row);
}

/**
 * Efeito da mudança do relógio (D37, D42), chamado pelo adaptador do relógio na transação que grava a revisão, depois
 * da trava exclusiva do relógio: PENDING depois da data inicial e ACTIVE depois da data final viram EXPIRED, com
 * auditoria do sistema. A regra é a do domínio. Retroceder não expira nada nem reativa terminais.
 */
export async function expireAuthorizationsWithin(tx: Tx, workspaceId: string, today: BusinessDate, correlationId: string): Promise<number> {
  const candidates = await tx.$queryRaw<{ id: string; status: string; startDate: string; endDate: string | null; payerId: string; receiverId: string }[]>`
    SELECT "id"::text AS "id", "status"::text AS "status", to_char("start_date", 'YYYY-MM-DD') AS "startDate", to_char("end_date", 'YYYY-MM-DD') AS "endDate",
           "payer_identity_id"::text AS "payerId", "receiver_identity_id"::text AS "receiverId"
      FROM "pix_automatic_authorization"
     WHERE "workspace_id" = ${workspaceId}::uuid AND "status" IN ('PENDING', 'ACTIVE')
     ORDER BY "id"
       FOR UPDATE`;
  const expiring = candidates.filter((row) => {
    const status = AUTHORIZATION_STATUSES.find((known) => known === row.status) as AuthorizationStatus;
    return expiresOn(today, { status, startDate: businessDate(row.startDate), endDate: row.endDate === null ? null : businessDate(row.endDate) });
  });
  for (const row of expiring) {
    await tx.$executeRaw`
      UPDATE "pix_automatic_authorization" SET "status" = 'EXPIRED', "status_changed_by" = 'SYSTEM'
       WHERE "id" = ${row.id}::uuid AND "workspace_id" = ${workspaceId}::uuid`;
    await insertAudit(tx, {
      actor: { type: 'SYSTEM' },
      workspaceId,
      operation: 'PIX_AUTOMATIC_AUTHORIZATION_EXPIRE',
      resource: RESOURCE,
      resourceId: row.id,
      changed: true,
      correlationId,
    });
    // Evento na mesma transação do relógio (DEV-059): o recebedor é avisado da expiração (D62).
    await insertOutboxEvent(tx, workspaceId, { type: 'AUTHORIZATION_EXPIRED', parties: { authorizationId: row.id, payerIdentityId: row.payerId, receiverIdentityId: row.receiverId } }, correlationId);
  }
  return expiring.length;
}

export class PrismaPixAutomaticAuthorizationStore implements PixAutomaticAuthorizationStore {
  constructor(private readonly client: PrismaClient) {}

  create(access: WorkspaceAccess, input: CreateInput, terms: (today: BusinessDate) => readonly string[], correlationId: string): Promise<CreateResult> {
    return inSpan('pix.automatic.request', async () => {
      const result = await this.createIn(access, input, terms, correlationId);
      markOutcome(result.kind === 'RECORDED'
        ? { result: result.replayed ? 'REPLAYED' : result.authorization.status, operationId: result.authorization.id }
        : { result: result.kind });
      return result;
    });
  }

  decide(
    access: WorkspaceAccess,
    authorizationId: string,
    action: AuthorizationAction,
    rule: (snapshot: DecisionSnapshot) => Decision,
    correlationId: string,
    variant = false,
  ): Promise<DecideResult> {
    return inSpan('pix.automatic.decide', async () => {
      const result = await this.decideIn(access, authorizationId, action, rule, correlationId, variant);
      markOutcome(result.kind === 'RECORDED'
        ? { result: result.replayed ? 'REPLAYED' : result.authorization.status, operationType: action, operationId: result.authorization.id }
        : { result: result.kind === 'REFUSED' ? result.decision : result.kind, operationType: action });
      return result;
    });
  }

  find(workspaceId: string, identityId: string, authorizationId: string): Promise<StoredAuthorization | null> {
    return this.guard(async () => {
      const [row] = await this.client.$queryRaw<AuthorizationRow[]>(authorizationQuery(workspaceId, identityId, Prisma.sql`a."id" = ${authorizationId}::uuid`));
      return row === undefined ? null : toAuthorization(row);
    });
  }

  list(
    workspaceId: string,
    identityId: string,
    filter: { role: AuthorizationRole | null; status: AuthorizationStatus | null },
    limit: number,
    after: ListPosition | null,
  ): Promise<readonly StoredAuthorization[]> {
    return this.guard(async () => {
      const byRole = filter.role === null
        ? Prisma.empty
        : filter.role === 'RECEIVER'
          ? Prisma.sql`AND a."receiver_identity_id" = ${identityId}::uuid`
          : Prisma.sql`AND a."payer_identity_id" = ${identityId}::uuid`;
      const byStatus = filter.status === null ? Prisma.empty : Prisma.sql`AND a."status" = ${filter.status}::"pix_automatic_status"`;
      const continuation = after === null ? Prisma.empty : Prisma.sql`AND (a."created_at", a."id") < (${after.createdAt}::timestamptz, ${after.authorizationId}::uuid)`;
      const rows = await this.client.$queryRaw<AuthorizationRow[]>(
        Prisma.sql`${authorizationQuery(workspaceId, identityId, Prisma.sql`TRUE ${byRole} ${byStatus} ${continuation}`)} ORDER BY a."created_at" DESC, a."id" DESC LIMIT ${limit}`,
      );
      return rows.map(toAuthorization);
    });
  }

  private createIn(access: WorkspaceAccess, input: CreateInput, terms: (today: BusinessDate) => readonly string[], correlationId: string): Promise<CreateResult> {
    return this.guard(() =>
      this.client.$transaction(async (tx): Promise<CreateResult> => {
        const state = await customerIn(tx, access);
        if (state !== 'OK') {
          return { kind: state };
        }
        // Antes de qualquer linha: a mudança do relógio espera esta solicitação, ou esta vê a data nova.
        await lockClockShared(tx, access.workspaceId);
        // Trava por recebedor: repetições simultâneas da mesma solicitação esperam a primeira e devolvem o resultado dela.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`finbank:pix-automatic-receiver:${access.identityId}`}, 0))`;
        const [previous] = await tx.$queryRaw<{ id: string; fingerprint: string }[]>`
          SELECT "id"::text AS "id", "request_fingerprint" AS "fingerprint" FROM "pix_automatic_authorization"
           WHERE "workspace_id" = ${access.workspaceId}::uuid AND "receiver_identity_id" = ${access.identityId}::uuid
             AND "idempotency_key" = ${input.idempotencyKey}`;
        if (previous !== undefined) {
          if (previous.fingerprint !== input.fingerprint) {
            return { kind: 'CONFLICT' };
          }
          return { kind: 'RECORDED', authorization: await readAuthorization(tx, access, previous.id), replayed: true };
        }
        const [receiver] = await tx.$queryRaw<{ accountId: string; status: string }[]>`
          SELECT c."account_id"::text AS "accountId", a."status"::text AS "status" FROM "customer_account" c
            JOIN "account" a ON a."id" = c."account_id" AND a."workspace_id" = c."workspace_id"
           WHERE c."identity_id" = ${access.identityId}::uuid AND c."workspace_id" = ${access.workspaceId}::uuid`;
        if (receiver === undefined) {
          return { kind: 'NO_ACCOUNT' };
        }
        if (receiver.status !== 'ACTIVE') {
          return { kind: 'RECEIVER_BLOCKED' };
        }
        const { request } = input;
        // Chave ativa do workspace; a linha fica travada diante de uma exclusão concorrente.
        const [key] = await tx.$queryRaw<{ id: string; ownerId: string; identityStatus: string; accountId: string | null; accountStatus: string | null }[]>`
          SELECT k."id"::text AS "id", k."identity_id"::text AS "ownerId", i."status"::text AS "identityStatus",
                 c."account_id"::text AS "accountId", a."status"::text AS "accountStatus"
            FROM "pix_key" k
            JOIN "user_identity" i ON i."id" = k."identity_id"
            LEFT JOIN "customer_account" c ON c."identity_id" = k."identity_id" AND c."workspace_id" = k."workspace_id"
            LEFT JOIN "account" a ON a."id" = c."account_id" AND a."workspace_id" = c."workspace_id"
           WHERE k."workspace_id" = ${access.workspaceId}::uuid AND k."type" = ${request.payerKeyType}::"pix_key_type" AND k."value" = ${request.payerKey}
             AND k."status" = 'ACTIVE'
             FOR SHARE OF k`;
        if (key !== undefined && key.ownerId === access.identityId) {
          return { kind: 'SELF' };
        }
        // Inexistente, de outro workspace ou de pagador indisponível: a mesma resposta, sem revelar o estado de contas alheias.
        if (key === undefined || key.identityStatus !== 'ACTIVE' || key.accountId === null || key.accountStatus !== 'ACTIVE') {
          return { kind: 'KEY_NOT_FOUND' };
        }
        const today = await todayIn(tx, access.workspaceId);
        const violations = terms(today.date);
        if (violations.length > 0) {
          return { kind: 'TERMS_INVALID', fields: violations };
        }
        const [created] = await tx.$queryRaw<{ id: string }[]>`
          INSERT INTO "pix_automatic_authorization"
            ("workspace_id", "receiver_identity_id", "receiver_account_id", "payer_identity_id", "payer_account_id", "payer_key_id",
             "idempotency_key", "request_fingerprint", "description", "default_amount_cents", "suggested_limit_cents", "due_day",
             "start_date", "end_date", "created_clock_revision", "status")
          VALUES (${access.workspaceId}::uuid, ${access.identityId}::uuid, ${receiver.accountId}::uuid, ${key.ownerId}::uuid, ${key.accountId}::uuid,
                  ${key.id}::uuid, ${input.idempotencyKey}, ${input.fingerprint}, ${request.description}, ${request.defaultAmountCents},
                  ${request.suggestedLimitCents}, ${request.dueDay}::smallint, ${request.startDate}::date, ${request.endDate}::date,
                  ${today.revision}::int, 'PENDING')
          RETURNING "id"::text AS "id"`;
        if (created === undefined) {
          throw new IdentityError('ACCESS_CHECK_FAILED');
        }
        await insertAudit(tx, {
          actor: { type: 'IDENTITY', identityId: access.identityId, profile: access.role },
          workspaceId: access.workspaceId,
          operation: 'PIX_AUTOMATIC_AUTHORIZATION_REQUEST',
          resource: RESOURCE,
          resourceId: created.id,
          changed: true,
          correlationId,
        });
        // Evento na mesma transação (DEV-059): o pagador é avisado da solicitação (D62). A repetição idempotente não grava.
        await insertOutboxEvent(tx, access.workspaceId, { type: 'AUTHORIZATION_REQUESTED', parties: { authorizationId: created.id, payerIdentityId: key.ownerId, receiverIdentityId: access.identityId } }, correlationId);
        return { kind: 'RECORDED', authorization: await readAuthorization(tx, access, created.id), replayed: false };
      }, TRANSACTION),
    );
  }

  private decideIn(
    access: WorkspaceAccess,
    authorizationId: string,
    action: AuthorizationAction,
    rule: (snapshot: DecisionSnapshot) => Decision,
    correlationId: string,
    variant: boolean,
  ): Promise<DecideResult> {
    return this.guard(() =>
      this.client.$transaction(async (tx): Promise<DecideResult> => {
        const state = await customerIn(tx, access);
        if (state !== 'OK') {
          return { kind: state };
        }
        // A trava do relógio vem antes da linha: a mudança do relógio trava a data e depois as linhas que expira.
        await lockClockShared(tx, access.workspaceId);
        const [row] = await tx.$queryRaw<{
          receiverId: string; payerId: string; status: string; statusChangedBy: string | null; defaultAmountCents: bigint; suggestedLimitCents: bigint;
          approvedLimitCents: bigint | null; startDate: string; payerAccountStatus: string;
        }[]>`
          SELECT z."receiver_identity_id"::text AS "receiverId", z."payer_identity_id"::text AS "payerId", z."status"::text AS "status", z."status_changed_by"::text AS "statusChangedBy",
                 z."default_amount_cents" AS "defaultAmountCents", z."suggested_limit_cents" AS "suggestedLimitCents",
                 z."approved_limit_cents" AS "approvedLimitCents", to_char(z."start_date", 'YYYY-MM-DD') AS "startDate",
                 pa."status"::text AS "payerAccountStatus"
            FROM "pix_automatic_authorization" z
            JOIN "account" pa ON pa."id" = z."payer_account_id" AND pa."workspace_id" = z."workspace_id"
           WHERE z."id" = ${authorizationId}::uuid AND z."workspace_id" = ${access.workspaceId}::uuid
             AND (z."receiver_identity_id" = ${access.identityId}::uuid OR z."payer_identity_id" = ${access.identityId}::uuid)
             FOR UPDATE OF z`;
        if (row === undefined) {
          return { kind: 'NOT_FOUND' };
        }
        const status = AUTHORIZATION_STATUSES.find((known) => known === row.status);
        const changedBy = row.statusChangedBy === null ? null : AUTHORIZATION_ACTORS.find((known) => known === row.statusChangedBy);
        if (status === undefined || changedBy === undefined) {
          throw new IdentityError('ACCESS_CHECK_FAILED');
        }
        const today = await todayIn(tx, access.workspaceId);
        const decision = rule({
          status,
          statusChangedBy: changedBy,
          defaultAmountCents: row.defaultAmountCents,
          suggestedLimitCents: row.suggestedLimitCents,
          approvedLimitCents: row.approvedLimitCents,
          startDate: businessDate(row.startDate),
          party: row.receiverId === access.identityId ? 'RECEIVER' : 'PAYER',
          payerAccountActive: row.payerAccountStatus === 'ACTIVE',
          today: today.date,
        });
        if (decision.kind === 'REPLAY') {
          return { kind: 'RECORDED', authorization: await readAuthorization(tx, access, authorizationId), replayed: true };
        }
        if (decision.kind !== 'APPLY') {
          return { kind: 'REFUSED', decision: decision.kind };
        }
        await tx.$executeRaw`
          UPDATE "pix_automatic_authorization"
             SET "status" = ${decision.status}::"pix_automatic_status", "approved_limit_cents" = ${decision.approvedLimitCents},
                 "status_changed_by" = ${decision.actor}::"pix_automatic_actor"
           WHERE "id" = ${authorizationId}::uuid AND "workspace_id" = ${access.workspaceId}::uuid`;
        await insertAudit(tx, {
          actor: { type: 'IDENTITY', identityId: access.identityId, profile: access.role },
          workspaceId: access.workspaceId,
          operation: OPERATION[action],
          resource: RESOURCE,
          resourceId: authorizationId,
          changed: true,
          correlationId,
        });
        // Evento na mesma transação (DEV-059): aprovação e rejeição ao recebedor; cancelamento à outra parte (D62).
        const parties = { authorizationId, payerIdentityId: row.payerId, receiverIdentityId: row.receiverId };
        if (decision.status === 'ACTIVE') {
          await insertOutboxEvent(tx, access.workspaceId, { type: 'AUTHORIZATION_APPROVED', parties }, correlationId);
        } else if (decision.status === 'REJECTED') {
          await insertOutboxEvent(tx, access.workspaceId, { type: 'AUTHORIZATION_REJECTED', parties }, correlationId);
        } else if (decision.status === 'CANCELLED') {
          await insertOutboxEvent(tx, access.workspaceId, { type: 'AUTHORIZATION_CANCELLED', parties, actor: decision.actor }, correlationId);
        }
        // Efeitos nas ocorrências, na mesma transação (DEV-055): a aprovação gera as competências; o cancelamento
        // cancela as ainda não processadas (D46).
        if (decision.status === 'ACTIVE') {
          await syncOccurrencesWithin(tx, access.workspaceId, today, correlationId, authorizationId, variant);
        } else if (decision.status === 'CANCELLED') {
          await cancelOpenOccurrencesWithin(tx, access.workspaceId, authorizationId, decision.actor);
        }
        return { kind: 'RECORDED', authorization: await readAuthorization(tx, access, authorizationId), replayed: false };
      }, TRANSACTION),
    );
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
