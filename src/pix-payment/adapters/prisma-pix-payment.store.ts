import { countIntegrityRefusal, countPixPayment } from '../../observability/metrics.js';
import { inSpan, markOutcome } from '../../observability/tracing.js';
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { insertAudit } from '../../audit/adapters/insert-audit.js';
import { IdentityError } from '../../identity/domain/errors.js';
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import { transferWithin } from '../../payment-execution/adapters/prisma-payment-execution.store.js';
import { PaymentExecutionError } from '../../payment-execution/domain/errors.js';
import { databaseErrorCode } from '../../persistence/database-errors.js';
import { lockWorkspaceUse } from '../../persistence/workspace-locks.js';
import { PIX_KEY_TYPES } from '../../pix-key/domain/pix-key.js';
import type { ConfirmInput, ConfirmResult, PixPaymentStore, PreviewResult, RecipientData, StoredPayment } from '../application/pix-payment.service.js';
import { periodCondition } from '../../persistence/calendar-period-sql.js';
import { type CalendarPeriod, type HistoryPosition, PAYMENT_MODALITIES, type PaymentRequest, PIX_PAYMENT_STATUSES, type PixPaymentStatus, REJECTION_REASONS, type RejectionReason } from '../domain/pix-payment.js';

type Tx = Prisma.TransactionClient;

const TRANSACTION = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 5_000, timeout: 10_000 };

interface PaymentRow {
  id: string;
  status: string;
  rejectionReason: string | null;
  keyType: string;
  modality: string;
  amountCents: bigint;
  createdAt: Date;
  name: string | null;
  cpf: string | null;
  email: string | null;
}

/** Intenção do pagador com o destinatário pela chave registrada (nome e CPF do cadastro aprovado, ou só o e-mail). */
function paymentQuery(workspaceId: string, payerId: string, condition: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
    SELECT p."id"::text AS "id", p."status"::text AS "status", p."rejection_reason"::text AS "rejectionReason", p."key_type"::text AS "keyType",
           p."modality"::text AS "modality", p."amount_cents" AS "amountCents", p."created_at" AS "createdAt", r."name", r."cpf", i."email"
      FROM "pix_payment" p
      LEFT JOIN "pix_key" k ON k."id" = p."recipient_key_id" AND k."workspace_id" = p."workspace_id"
      LEFT JOIN "user_identity" i ON i."id" = k."identity_id"
      LEFT JOIN "onboarding_request" r ON r."identity_id" = i."id" AND r."workspace_id" = i."workspace_id" AND r."status" = 'APPROVED'
     WHERE p."workspace_id" = ${workspaceId}::uuid AND p."payer_identity_id" = ${payerId}::uuid AND ${condition}`;
}

function toPayment(row: PaymentRow): StoredPayment {
  const status = PIX_PAYMENT_STATUSES.find((known) => known === row.status);
  const keyType = PIX_KEY_TYPES.find((known) => known === row.keyType);
  const modality = PAYMENT_MODALITIES.find((known) => known === row.modality);
  const reason = row.rejectionReason === null ? null : REJECTION_REASONS.find((known) => known === row.rejectionReason);
  if (status === undefined || keyType === undefined || modality === undefined || reason === undefined) {
    throw new IdentityError('ACCESS_CHECK_FAILED');
  }
  const recipient: RecipientData | null = row.email === null ? null : { name: row.name, cpf: row.cpf, email: row.email };
  return { id: row.id, status, rejectionReason: reason, keyType, modality, amountCents: row.amountCents, createdAt: row.createdAt, recipient };
}

/** Cliente ativo do workspace e workspace ativo, reconferidos na transação. */
async function payerIn(tx: Tx, access: WorkspaceAccess): Promise<'OK' | 'DENIED' | 'ARCHIVED'> {
  const allowed = await tx.$queryRaw<unknown[]>`
    SELECT 1 AS "ok" FROM "user_identity"
     WHERE "id" = ${access.identityId}::uuid AND "status" = 'ACTIVE' AND "profile" = 'CUSTOMER' AND "workspace_id" = ${access.workspaceId}::uuid`;
  if (allowed.length !== 1) {
    return 'DENIED';
  }
  await lockWorkspaceUse(tx, access.workspaceId);
  const [workspace] = await tx.$queryRaw<{ status: string }[]>`
    SELECT "status"::text AS "status" FROM "workspace" WHERE "id" = ${access.workspaceId}::uuid`;
  return workspace?.status === 'ACTIVE' ? 'OK' : 'ARCHIVED';
}

/** Recusas do núcleo que viram resultado financeiro persistido; as demais seguem como falha. */
function rejectionOf(error: unknown): RejectionReason | null {
  if (!(error instanceof PaymentExecutionError)) {
    return null;
  }
  if (error.code === 'INSUFFICIENT_FUNDS') {
    return 'INSUFFICIENT_FUNDS';
  }
  // Bloqueio de integridade em qualquer lado (ou da turma): motivo próprio, sem revelar a divergência.
  if (error.code === 'INTEGRITY_HOLD') {
    return 'INTEGRITY_HOLD';
  }
  if (error.code === 'ACCOUNT_BLOCKED') {
    return error.field === 'debit' ? 'PAYER_ACCOUNT_BLOCKED' : 'RECIPIENT_UNAVAILABLE';
  }
  return null;
}

export class PrismaPixPaymentStore implements PixPaymentStore {
  constructor(private readonly client: PrismaClient) {}

  preview(workspaceId: string, payerId: string, request: Pick<PaymentRequest, 'keyType' | 'key'>): Promise<PreviewResult> {
    return this.guard(async () => {
      const [payer] = await this.client.$queryRaw<{ status: string }[]>`
        SELECT a."status"::text AS "status" FROM "customer_account" c
          JOIN "account" a ON a."id" = c."account_id" AND a."workspace_id" = c."workspace_id"
         WHERE c."identity_id" = ${payerId}::uuid AND c."workspace_id" = ${workspaceId}::uuid`;
      if (payer === undefined) {
        return { kind: 'NO_ACCOUNT' };
      }
      if (payer.status !== 'ACTIVE') {
        return { kind: 'PAYER_BLOCKED' };
      }
      const [key] = await this.client.$queryRaw<{ id: string; ownerId: string; identityStatus: string; accountStatus: string; name: string | null; cpf: string | null; email: string }[]>`
        SELECT k."id"::text AS "id", k."identity_id"::text AS "ownerId", i."status"::text AS "identityStatus", a."status"::text AS "accountStatus",
               r."name", r."cpf", i."email"
          FROM "pix_key" k
          JOIN "user_identity" i ON i."id" = k."identity_id"
          JOIN "account" a ON a."id" = k."account_id" AND a."workspace_id" = k."workspace_id"
          LEFT JOIN "onboarding_request" r ON r."identity_id" = i."id" AND r."workspace_id" = i."workspace_id" AND r."status" = 'APPROVED'
         WHERE k."workspace_id" = ${workspaceId}::uuid AND k."type" = ${request.keyType}::"pix_key_type" AND k."value" = ${request.key} AND k."status" = 'ACTIVE'`;
      // Inexistente, de outro workspace ou de destinatário indisponível: a mesma resposta, sem revelar o estado de contas alheias.
      if (key === undefined || (key.ownerId !== payerId && (key.identityStatus !== 'ACTIVE' || key.accountStatus !== 'ACTIVE'))) {
        return { kind: 'NOT_FOUND' };
      }
      if (key.ownerId === payerId) {
        return { kind: 'SELF' };
      }
      return { kind: 'RESOLVED', keyRef: key.id, recipient: { name: key.name, cpf: key.cpf, email: key.email } };
    });
  }

  confirm(access: WorkspaceAccess, input: ConfirmInput, correlationId: string): Promise<ConfirmResult> {
    return inSpan('pix.confirm', async () => {
      const result = await this.confirmIn(access, input, correlationId);
      markOutcome(result.kind === 'RECORDED'
        ? { result: result.replayed ? 'REPLAYED' : result.payment.status, code: result.payment.rejectionReason, operationId: result.payment.id, modality: result.payment.modality }
        : { result: result.kind });
      // Métricas (DEV-063): só resultado novo; a repetição idempotente devolve o anterior sem contar de novo.
      if (result.kind === 'RECORDED' && !result.replayed) {
        countPixPayment(result.payment.status, result.payment.rejectionReason, result.payment.modality);
        if (result.payment.rejectionReason === 'INTEGRITY_HOLD') {
          countIntegrityRefusal('PIX_PAYMENT');
        }
      }
      return result;
    });
  }

  private confirmIn(access: WorkspaceAccess, input: ConfirmInput, correlationId: string): Promise<ConfirmResult> {
    return this.guard(() =>
      this.client.$transaction(async (tx): Promise<ConfirmResult> => {
        const state = await payerIn(tx, access);
        if (state !== 'OK') {
          return { kind: state };
        }
        // Trava por pagador: repetições simultâneas da mesma intenção esperam a primeira e devolvem o resultado dela.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`finbank:pix-payer:${access.identityId}`}, 0))`;
        const [previous] = await tx.$queryRaw<{ id: string; fingerprint: string }[]>`
          SELECT "id"::text AS "id", "request_fingerprint" AS "fingerprint" FROM "pix_payment"
           WHERE "workspace_id" = ${access.workspaceId}::uuid AND "payer_identity_id" = ${access.identityId}::uuid
             AND "idempotency_key" = ${input.idempotencyKey}`;
        if (previous !== undefined) {
          if (previous.fingerprint !== input.fingerprint) {
            return { kind: 'CONFLICT' };
          }
          return { kind: 'RECORDED', payment: await readPayment(tx, access, previous.id), replayed: true };
        }
        const [payer] = await tx.$queryRaw<{ accountId: string }[]>`
          SELECT "account_id"::text AS "accountId" FROM "customer_account"
           WHERE "identity_id" = ${access.identityId}::uuid AND "workspace_id" = ${access.workspaceId}::uuid`;
        if (payer === undefined) {
          return { kind: 'NO_ACCOUNT' };
        }
        const { request } = input;
        // Ponto de decisão diante de uma exclusão concorrente: a linha da chave fica travada até o fim da transação.
        const [key] = await tx.$queryRaw<{ id: string; ownerId: string; accountId: string; identityStatus: string }[]>`
          SELECT k."id"::text AS "id", k."identity_id"::text AS "ownerId", k."account_id"::text AS "accountId", i."status"::text AS "identityStatus"
            FROM "pix_key" k
            JOIN "user_identity" i ON i."id" = k."identity_id"
           WHERE k."workspace_id" = ${access.workspaceId}::uuid AND k."type" = ${request.keyType}::"pix_key_type" AND k."value" = ${request.key}
             AND k."status" = 'ACTIVE'
             FOR SHARE OF k`;
        let reason: RejectionReason | null = null;
        let operationId: string | null = null;
        if (key === undefined || key.id !== request.keyRef) {
          reason = 'RECIPIENT_CHANGED';
        } else if (key.ownerId === access.identityId) {
          reason = 'SELF_TRANSFER';
        } else if (key.identityStatus !== 'ACTIVE') {
          reason = 'RECIPIENT_UNAVAILABLE';
        } else {
          await tx.$executeRaw`SAVEPOINT pix_execution`;
          try {
            const executed = await transferWithin(tx, {
              workspaceId: access.workspaceId,
              operationKey: input.operationKey,
              debitAccountId: payer.accountId,
              creditAccountId: key.accountId,
              amountCents: request.amountCents,
              modality: request.modality,
            });
            operationId = executed.operationId;
          } catch (error) {
            // O núcleo registra a operação antes das conferências: a recusa desfaz tudo o que ele gravou.
            await tx.$executeRaw`ROLLBACK TO SAVEPOINT pix_execution`;
            reason = rejectionOf(error);
            if (reason === null) {
              if (error instanceof PaymentExecutionError && error.code === 'WORKSPACE_ARCHIVED') {
                return { kind: 'ARCHIVED' };
              }
              throw error;
            }
          }
        }
        const recipientKeyId = reason === 'RECIPIENT_CHANGED' ? null : (key?.id ?? null);
        const [created] = await tx.$queryRaw<{ id: string }[]>`
          INSERT INTO "pix_payment" ("workspace_id", "payer_identity_id", "payer_account_id", "idempotency_key", "request_fingerprint", "key_type",
                                     "amount_cents", "reviewed_key_id", "recipient_key_id", "status", "rejection_reason", "operation_id", "modality")
          VALUES (${access.workspaceId}::uuid, ${access.identityId}::uuid, ${payer.accountId}::uuid, ${input.idempotencyKey}, ${input.fingerprint},
                  ${request.keyType}::"pix_key_type", ${request.amountCents}, ${request.keyRef}::uuid, ${recipientKeyId}::uuid,
                  ${reason === null ? 'COMPLETED' : 'REJECTED'}::"pix_payment_status", ${reason}::"pix_payment_rejection", ${operationId}::uuid,
                  ${request.modality}::"payment_modality")
          RETURNING "id"::text AS "id"`;
        if (created === undefined) {
          throw new IdentityError('ACCESS_CHECK_FAILED');
        }
        await insertAudit(tx, {
          actor: { type: 'IDENTITY', identityId: access.identityId, profile: access.role },
          workspaceId: access.workspaceId,
          operation: 'PIX_PAYMENT_CONFIRM',
          resource: 'PIX_PAYMENT',
          resourceId: created.id,
          changed: reason === null,
          correlationId,
        });
        return { kind: 'RECORDED', payment: await readPayment(tx, access, created.id), replayed: false };
      }, TRANSACTION),
    );
  }

  find(workspaceId: string, payerId: string, paymentId: string): Promise<StoredPayment | null> {
    return this.guard(async () => {
      const [row] = await this.client.$queryRaw<PaymentRow[]>(paymentQuery(workspaceId, payerId, Prisma.sql`p."id" = ${paymentId}::uuid`));
      return row === undefined ? null : toPayment(row);
    });
  }

  history(workspaceId: string, payerId: string, limit: number, after: HistoryPosition | null, status: PixPaymentStatus | null, period: CalendarPeriod): Promise<readonly StoredPayment[]> {
    return this.guard(async () => {
      const continuation = after === null ? Prisma.empty : Prisma.sql`AND (p."created_at", p."id") < (${after.createdAt}::timestamptz, ${after.paymentId}::uuid)`;
      const byStatus = status === null ? Prisma.empty : Prisma.sql`AND p."status" = ${status}::"pix_payment_status"`;
      const condition = Prisma.sql`TRUE ${byStatus} ${periodCondition(Prisma.sql`p."created_at"`, period)} ${continuation}`;
      const rows = await this.client.$queryRaw<PaymentRow[]>(
        Prisma.sql`${paymentQuery(workspaceId, payerId, condition)} ORDER BY p."created_at" DESC, p."id" DESC LIMIT ${limit}`,
      );
      return rows.map(toPayment);
    });
  }

  /** Falha de banco vira falha de verificação tipada, sem detalhes. */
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

async function readPayment(tx: Tx, access: WorkspaceAccess, paymentId: string): Promise<StoredPayment> {
  const [row] = await tx.$queryRaw<PaymentRow[]>(paymentQuery(access.workspaceId, access.identityId, Prisma.sql`p."id" = ${paymentId}::uuid`));
  if (row === undefined) {
    throw new IdentityError('ACCESS_CHECK_FAILED');
  }
  return toPayment(row);
}
