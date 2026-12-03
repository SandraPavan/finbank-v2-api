import type { PrismaClient } from '../../generated/prisma/client.js';
import { IdentityError } from '../../identity/domain/errors.js';
import { databaseErrorCode } from '../../persistence/database-errors.js';
import { PIX_KEY_TYPES } from '../../pix-key/domain/pix-key.js';
import type { BrCodeStore, OwnKeyResult } from '../application/br-code.service.js';

interface OwnKeyRow {
  workspaceStatus: string;
  type: string | null;
  value: string | null;
  accountStatus: string | null;
  name: string | null;
  cpf: string | null;
  email: string | null;
}

/** Somente leitura: nada é gravado na geração nem na interpretação (D31). */
export class PrismaBrCodeStore implements BrCodeStore {
  constructor(private readonly client: PrismaClient) {}

  ownKey(workspaceId: string, customerId: string, keyId: string): Promise<OwnKeyResult> {
    return this.guard(async () => {
      // A turma vem sempre; a chave só se for ativa, do próprio cliente e do mesmo workspace.
      const [row] = await this.client.$queryRaw<OwnKeyRow[]>`
        SELECT w."status"::text AS "workspaceStatus", k."type"::text AS "type", k."value", a."status"::text AS "accountStatus",
               r."name", r."cpf", i."email"
          FROM "workspace" w
          LEFT JOIN "pix_key" k ON k."workspace_id" = w."id" AND k."id" = ${keyId}::uuid AND k."identity_id" = ${customerId}::uuid AND k."status" = 'ACTIVE'
          LEFT JOIN "account" a ON a."id" = k."account_id" AND a."workspace_id" = k."workspace_id"
          LEFT JOIN "user_identity" i ON i."id" = k."identity_id" AND i."workspace_id" = k."workspace_id"
          LEFT JOIN "onboarding_request" r ON r."identity_id" = i."id" AND r."workspace_id" = i."workspace_id" AND r."status" = 'APPROVED'
         WHERE w."id" = ${workspaceId}::uuid`;
      if (row === undefined || row.workspaceStatus !== 'ACTIVE') {
        return { kind: 'ARCHIVED' };
      }
      const keyType = PIX_KEY_TYPES.find((known) => known === row.type);
      if (keyType === undefined || row.value === null || row.email === null || row.accountStatus === null) {
        return { kind: 'NOT_FOUND' };
      }
      if (row.accountStatus !== 'ACTIVE') {
        return { kind: 'ACCOUNT_BLOCKED' };
      }
      return { kind: 'FOUND', keyType, key: row.value, owner: { name: row.name, cpf: row.cpf, email: row.email } };
    });
  }

  workspaceActive(workspaceId: string): Promise<boolean> {
    return this.guard(async () => {
      const [row] = await this.client.$queryRaw<{ status: string }[]>`
        SELECT "status"::text AS "status" FROM "workspace" WHERE "id" = ${workspaceId}::uuid`;
      return row?.status === 'ACTIVE';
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
      throw new IdentityError('ACCESS_CHECK_FAILED', databaseErrorCode(error));
    }
  }
}
