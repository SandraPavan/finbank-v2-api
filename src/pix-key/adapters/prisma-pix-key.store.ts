import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { insertAudit } from '../../audit/adapters/insert-audit.js';
import { IdentityError } from '../../identity/domain/errors.js';
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import { databaseErrorCode } from '../../persistence/database-errors.js';
import { lockWorkspaceUse } from '../../persistence/workspace-locks.js';
import type { CreateInput, CreateResult, DeleteResult, PixKeyStore, StoredPixKey } from '../application/pix-key.service.js';
import { MAX_ACTIVE_KEYS, PIX_KEY_TYPES, type PixKeyType, registeredValue } from '../domain/pix-key.js';

type Tx = Prisma.TransactionClient;

const TRANSACTION = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 5_000, timeout: 10_000 };

/** SQLSTATE do trigger de limite da migração. */
const LIMIT_SQLSTATE = 'PK001';
/** Tentativas de gerar uma chave aleatória livre: colisão de UUID v4 é tratada sem violar a unicidade. */
const RANDOM_ATTEMPTS = 3;

interface KeyRow {
  id: string;
  type: string;
  value: string;
  status: string;
  createdAt: Date;
  deletedAt: Date | null;
}

const KEY_COLUMNS = Prisma.sql`"id"::text AS "id", "type"::text AS "type", "value", "status"::text AS "status", "created_at" AS "createdAt", "deleted_at" AS "deletedAt"`;

function toKey(row: KeyRow): StoredPixKey {
  const type = PIX_KEY_TYPES.find((known) => known === row.type);
  if (type === undefined || (row.status !== 'ACTIVE' && row.status !== 'DELETED')) {
    throw new IdentityError('ACCESS_CHECK_FAILED');
  }
  return { id: row.id, type, value: row.value, status: row.status, createdAt: row.createdAt, deletedAt: row.deletedAt };
}

/** Trava por cliente, a mesma do trigger de limite: serializa cadastros e exclusões do cliente. */
async function lockOwner(tx: Tx, identityId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`finbank:pix-key-owner:${identityId}`}, 0))`;
}

/** Cliente ativo do workspace e workspace ativo, reconferidos na transação. */
async function customerIn(tx: Tx, access: WorkspaceAccess): Promise<'OK' | 'DENIED' | 'ARCHIVED'> {
  const allowed = await tx.$queryRaw<unknown[]>`
    SELECT 1 AS "ok" FROM "user_identity"
     WHERE "id" = ${access.identityId}::uuid AND "status" = 'ACTIVE' AND "profile" = 'CUSTOMER'
       AND "workspace_id" = ${access.workspaceId}::uuid`;
  if (allowed.length !== 1) {
    return 'DENIED';
  }
  await lockWorkspaceUse(tx, access.workspaceId);
  const [workspace] = await tx.$queryRaw<{ status: string }[]>`
    SELECT "status"::text AS "status" FROM "workspace" WHERE "id" = ${access.workspaceId}::uuid`;
  return workspace?.status === 'ACTIVE' ? 'OK' : 'ARCHIVED';
}

export class PrismaPixKeyStore implements PixKeyStore {
  constructor(private readonly client: PrismaClient) {}

  create(access: WorkspaceAccess, input: CreateInput, correlationId: string): Promise<CreateResult> {
    return this.guard(
      () =>
        this.client.$transaction(async (tx): Promise<CreateResult> => {
          const state = await customerIn(tx, access);
          if (state !== 'OK') {
            return { kind: state };
          }
          await lockOwner(tx, access.identityId);
          // Repetição antes das regras: o resultado original vale mesmo se a chave foi excluída ou a conta bloqueada depois.
          const [previous] = await tx.$queryRaw<(KeyRow & { fingerprint: string })[]>`
            SELECT ${KEY_COLUMNS}, "request_fingerprint" AS "fingerprint" FROM "pix_key"
             WHERE "workspace_id" = ${access.workspaceId}::uuid AND "identity_id" = ${access.identityId}::uuid
               AND "idempotency_key" = ${input.idempotencyKey}`;
          if (previous !== undefined) {
            return previous.fingerprint === input.fingerprint ? { kind: 'CREATED', key: toKey(previous), replayed: true } : { kind: 'CONFLICT' };
          }
          const [owner] = await tx.$queryRaw<{ accountId: string; accountStatus: string; email: string; cpf: string | null; phone: string | null }[]>`
            SELECT c."account_id"::text AS "accountId", a."status"::text AS "accountStatus", i."email", r."cpf", r."phone"
              FROM "user_identity" i
              JOIN "customer_account" c ON c."identity_id" = i."id" AND c."workspace_id" = i."workspace_id"
              JOIN "account" a ON a."id" = c."account_id" AND a."workspace_id" = c."workspace_id"
              LEFT JOIN "onboarding_request" r ON r."identity_id" = i."id" AND r."workspace_id" = i."workspace_id" AND r."status" = 'APPROVED'
             WHERE i."id" = ${access.identityId}::uuid AND i."workspace_id" = ${access.workspaceId}::uuid`;
          if (owner === undefined) {
            return { kind: 'NO_ACCOUNT' };
          }
          if (owner.accountStatus !== 'ACTIVE') {
            return { kind: 'BLOCKED' };
          }
          const fixed = input.type === 'RANDOM' ? null : registeredValue(input.type, owner);
          if (input.type !== 'RANDOM' && fixed === null) {
            return { kind: 'DATA_UNAVAILABLE' };
          }
          const [active] = await tx.$queryRaw<{ total: number }[]>`
            SELECT count(*)::int AS "total" FROM "pix_key"
             WHERE "workspace_id" = ${access.workspaceId}::uuid AND "identity_id" = ${access.identityId}::uuid AND "status" = 'ACTIVE'`;
          if ((active?.total ?? 0) >= MAX_ACTIVE_KEYS) {
            return { kind: 'LIMIT' };
          }
          let created: KeyRow | undefined;
          for (let attempt = 0; created === undefined && attempt < (fixed === null ? RANDOM_ATTEMPTS : 1); attempt += 1) {
            created = await insertKey(tx, access, owner.accountId, input, fixed ?? randomUUID());
          }
          if (created === undefined) {
            if (fixed === null) {
              throw new IdentityError('ACCESS_CHECK_FAILED');
            }
            return { kind: 'DUPLICATE' };
          }
          await insertAudit(tx, {
            actor: { type: 'IDENTITY', identityId: access.identityId, profile: access.role },
            workspaceId: access.workspaceId,
            operation: 'PIX_KEY_CREATE',
            resource: 'PIX_KEY',
            resourceId: created.id,
            changed: true,
            correlationId,
          });
          return { kind: 'CREATED', key: toKey(created), replayed: false };
        }, TRANSACTION),
      (code) => (code === LIMIT_SQLSTATE ? { kind: 'LIMIT' } : undefined),
    );
  }

  delete(access: WorkspaceAccess, keyId: string, correlationId: string): Promise<DeleteResult> {
    return this.guard(() =>
      this.client.$transaction(async (tx): Promise<DeleteResult> => {
        const state = await customerIn(tx, access);
        if (state !== 'OK') {
          return { kind: state };
        }
        await lockOwner(tx, access.identityId);
        // A linha é travada antes do UPDATE (a mesma trava dele, sem bloquear referências por chave estrangeira): se uma
        // confirmação de PIX a estiver usando, a espera acontece aqui e o instante da exclusão é o de depois da espera.
        const [found] = await tx.$queryRaw<KeyRow[]>`
          SELECT ${KEY_COLUMNS} FROM "pix_key"
           WHERE "id" = ${keyId}::uuid AND "workspace_id" = ${access.workspaceId}::uuid AND "identity_id" = ${access.identityId}::uuid
             FOR NO KEY UPDATE`;
        if (found === undefined) {
          return { kind: 'NOT_FOUND' };
        }
        if (found.status === 'DELETED') {
          return { kind: 'DELETED', key: toKey(found) };
        }
        const [deleted] = await tx.$queryRaw<KeyRow[]>`
          UPDATE "pix_key" SET "status" = 'DELETED', "deleted_at" = clock_timestamp()
           WHERE "id" = ${keyId}::uuid AND "status" = 'ACTIVE'
           RETURNING ${KEY_COLUMNS}`;
        if (deleted === undefined) {
          throw new IdentityError('ACCESS_CHECK_FAILED');
        }
        await insertAudit(tx, {
          actor: { type: 'IDENTITY', identityId: access.identityId, profile: access.role },
          workspaceId: access.workspaceId,
          operation: 'PIX_KEY_DELETE',
          resource: 'PIX_KEY',
          resourceId: deleted.id,
          changed: true,
          correlationId,
        });
        return { kind: 'DELETED', key: toKey(deleted) };
      }, TRANSACTION),
    );
  }

  listActive(workspaceId: string, customerId: string): Promise<readonly StoredPixKey[] | null> {
    return this.guard(async () => {
      const customer = await this.client.$queryRaw<unknown[]>`
        SELECT 1 AS "ok" FROM "user_identity"
         WHERE "id" = ${customerId}::uuid AND "profile" = 'CUSTOMER' AND "workspace_id" = ${workspaceId}::uuid`;
      if (customer.length !== 1) {
        return null;
      }
      const rows = await this.client.$queryRaw<KeyRow[]>`
        SELECT ${KEY_COLUMNS} FROM "pix_key"
         WHERE "workspace_id" = ${workspaceId}::uuid AND "identity_id" = ${customerId}::uuid AND "status" = 'ACTIVE'
         ORDER BY "created_at", "id"`;
      return rows.map(toKey);
    });
  }

  findOwn(workspaceId: string, customerId: string, keyId: string): Promise<StoredPixKey | null> {
    return this.guard(async () => {
      const [row] = await this.client.$queryRaw<KeyRow[]>`
        SELECT ${KEY_COLUMNS} FROM "pix_key"
         WHERE "id" = ${keyId}::uuid AND "workspace_id" = ${workspaceId}::uuid AND "identity_id" = ${customerId}::uuid`;
      return row === undefined ? null : toKey(row);
    });
  }

  /** Falha de banco vira falha de verificação tipada, sem detalhes; `outcome` converte códigos conhecidos em resultado. */
  private async guard<T>(work: () => Promise<T>, outcome: (code: string | undefined) => T | undefined = () => undefined): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof IdentityError) {
        throw error;
      }
      const code = databaseErrorCode(error);
      const known = outcome(code);
      if (known !== undefined) {
        return known;
      }
      throw new IdentityError('ACCESS_CHECK_FAILED', code);
    }
  }
}

/** Insere a chave ativa; sem retorno se o valor já está ativo no workspace (índice parcial), sem abortar a transação. */
async function insertKey(tx: Tx, access: WorkspaceAccess, accountId: string, input: CreateInput, value: string): Promise<KeyRow | undefined> {
  const type: PixKeyType = input.type;
  const [row] = await tx.$queryRaw<KeyRow[]>`
    INSERT INTO "pix_key" ("workspace_id", "identity_id", "account_id", "type", "value", "status", "idempotency_key", "request_fingerprint")
    VALUES (${access.workspaceId}::uuid, ${access.identityId}::uuid, ${accountId}::uuid, ${type}::"pix_key_type", ${value},
            'ACTIVE', ${input.idempotencyKey}, ${input.fingerprint})
    ON CONFLICT ("workspace_id", "value") WHERE "status" = 'ACTIVE' DO NOTHING
    RETURNING ${KEY_COLUMNS}`;
  return row;
}
