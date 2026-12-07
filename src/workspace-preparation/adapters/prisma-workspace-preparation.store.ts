import { createHash } from 'node:crypto';
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { issueTemporaryCredential } from '../../administration/adapters/temporary-credential-sql.js';
import { insertAudit } from '../../audit/adapters/insert-audit.js';
import type { AuditActor } from '../../audit/domain/audit.js';
import { IdentityError } from '../../identity/domain/errors.js';
import type { WorkspaceModality } from '../../identity/domain/workspace-modality.js';
import { creditWithin, ensureContraAccount, openCustomerAccount } from '../../payment-execution/adapters/prisma-payment-execution.store.js';
import { countWorkspacePreparation } from '../../observability/metrics.js';
import { databaseErrorCode } from '../../persistence/database-errors.js';
import { lockFacilitatorUse } from '../../persistence/facilitator-locks.js';
import { lockWorkspaceUse } from '../../persistence/workspace-locks.js';
import type {
  PopulationInput,
  PreparationInput,
  PreparationRecord,
  PreparationResult,
  PreparedCustomer,
  WorkspacePreparationStore,
} from '../application/workspace-preparation.service.js';

type Tx = Prisma.TransactionClient;

/** Até dez clientes com credencial, conta e crédito: folga de tempo, não meta (hashes já calculados fora). */
const TRANSACTION = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 5_000, timeout: 30_000 };

/** Chave do núcleo para o crédito inicial de um item: única por preparação e referência. */
export function preparationCreditKey(preparationId: string, reference: string): string {
  return createHash('sha256').update(`workspace-preparation|${preparationId}|${reference}`, 'utf8').digest('hex');
}

class AliasTakenSignal extends Error {}
class DeniedSignal extends Error {}

function required<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) {
    throw new IdentityError('ACCESS_CHECK_FAILED');
  }
  return value;
}

async function createWorkspace(tx: Tx, alias: string, modality: WorkspaceModality, facilitatorId: string): Promise<string> {
  try {
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      SELECT "create_prepared_workspace"(${alias}, ${modality}::"workspace_modality", ${facilitatorId}::uuid)::text AS "id"`;
    return required(row?.id);
  } catch (error) {
    const code = databaseErrorCode(error);
    if (code === '23505') {
      throw new AliasTakenSignal();
    }
    if (code === '42501') {
      throw new DeniedSignal();
    }
    throw error;
  }
}

/** Cliente ativo, senha permanente nunca revelada, conta comum de saldo zero pelo PaymentExecution e vínculo. */
async function createCustomer(tx: Tx, workspaceId: string, email: string, unusablePasswordHash: string): Promise<{ identityId: string; accountId: string }> {
  const [identity] = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO "user_identity" ("status", "profile", "email", "workspace_id")
    VALUES ('ACTIVE', 'CUSTOMER', ${email}, ${workspaceId}::uuid)
    RETURNING "id"::text AS "id"`;
  const identityId = required(identity?.id);
  await tx.$executeRaw`
    INSERT INTO "password_credential" ("identity_id", "hash") VALUES (${identityId}::uuid, ${unusablePasswordHash})`;
  const accountId = await openCustomerAccount(tx, workspaceId);
  await tx.$executeRaw`
    INSERT INTO "customer_account" ("identity_id", "workspace_id", "account_id")
    VALUES (${identityId}::uuid, ${workspaceId}::uuid, ${accountId}::uuid)`;
  return { identityId, accountId };
}

const CREDIT_JUSTIFICATION = (seedId: string, version: number): string => `Crédito inicial da preparação ${seedId} v${version}`;

/** Resultado da massa: registro de preparação, clientes e expirações das credenciais na ordem dos itens. */
export interface Population {
  readonly preparationId: string;
  readonly createdAt: Date;
  readonly items: readonly PreparedCustomer[];
  readonly expirations: readonly Date[];
}

/**
 * Massa de uma turma recém-criada, na transação de quem chama (preparação e reinício, DEV-075): registro da preparação,
 * clientes ativos com credencial temporária, contas de saldo zero e o crédito inicial pelo PaymentExecution.
 */
export async function populateWorkspace(tx: Tx, workspaceId: string, input: PopulationInput): Promise<Population> {
  const actor: AuditActor = { type: 'IDENTITY', identityId: input.facilitatorId, profile: 'FACILITATOR' };
  const audit = (operation: Parameters<typeof insertAudit>[1]['operation'], resource: Parameters<typeof insertAudit>[1]['resource'], resourceId: string) =>
    insertAudit(tx, { actor, workspaceId, operation, resource, resourceId, changed: true, correlationId: input.correlationId });
  const [preparation] = await tx.$queryRaw<{ id: string; createdAt: Date }[]>`
    INSERT INTO "workspace_preparation" ("workspace_id", "seed_id", "seed_version", "customers", "initial_credit_cents", "created_by", "correlation_id")
    VALUES (${workspaceId}::uuid, ${input.seed.seedId}, ${input.seed.version}::int, ${input.customers.length}::int,
            ${input.initialCreditCents}, ${input.facilitatorId}::uuid, ${input.correlationId})
    RETURNING "id"::text AS "id", "created_at" AS "createdAt"`;
  const preparationId = required(preparation?.id);
  if (input.initialCreditCents > 0n) {
    await ensureContraAccount(tx, workspaceId);
  }

  const items: PreparedCustomer[] = [];
  const expirations: Date[] = [];
  for (const customer of input.customers) {
    const { identityId, accountId } = await createCustomer(tx, workspaceId, customer.email, input.unusablePasswordHash);
    await audit('CUSTOMER_CREATE', 'IDENTITY', identityId);
    // A emissão invalida a senha permanente recém-criada: só a credencial temporária entra, uma vez.
    expirations.push(required(await issueTemporaryCredential(tx, identityId, customer.credentialHash, input.credentialHours)));
    let operationId: string | null = null;
    if (input.initialCreditCents > 0n) {
      const operationKey = preparationCreditKey(preparationId, customer.reference);
      const result = await creditWithin(tx, {
        workspaceId,
        operationKey,
        accountId,
        amountCents: input.initialCreditCents,
        ceilingCents: input.maxPerAccountCents,
      });
      operationId = result.operationId;
      const [record] = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO "educational_credit" ("workspace_id", "operation_id", "account_id", "amount_cents", "justification", "created_by", "operation_key")
        VALUES (${workspaceId}::uuid, ${operationId}::uuid, ${accountId}::uuid, ${input.initialCreditCents},
                ${CREDIT_JUSTIFICATION(input.seed.seedId, input.seed.version)}, ${input.facilitatorId}::uuid, ${operationKey})
        RETURNING "id"::text AS "id"`;
      await audit('EDUCATIONAL_CREDIT', 'EDUCATIONAL_CREDIT', required(record?.id));
    }
    await tx.$executeRaw`
      INSERT INTO "workspace_preparation_item" ("preparation_id", "workspace_id", "reference", "identity_id", "account_id", "operation_id")
      VALUES (${preparationId}::uuid, ${workspaceId}::uuid, ${customer.reference}, ${identityId}::uuid, ${accountId}::uuid, ${operationId}::uuid)`;
    items.push({ reference: customer.reference, customerId: identityId, email: customer.email, accountId });
  }
  return { preparationId, createdAt: required(preparation?.createdAt), items, expirations };
}

export class PrismaWorkspacePreparationStore implements WorkspacePreparationStore {
  constructor(private readonly client: PrismaClient) {}

  async prepare(input: PreparationInput): Promise<PreparationResult> {
    // Métricas (DEV-063): resultado da preparação; falha técnica conta como FAILED (falha de provisionamento).
    try {
      const result = await this.prepareIn(input);
      countWorkspacePreparation(result.kind);
      return result;
    } catch (error) {
      countWorkspacePreparation('FAILED');
      throw error;
    }
  }

  private async prepareIn(input: PreparationInput): Promise<PreparationResult> {
    try {
      return await this.client.$transaction(async (tx): Promise<PreparationResult> => {
        await lockFacilitatorUse(tx, input.facilitatorId);
        const actor: AuditActor = { type: 'IDENTITY', identityId: input.facilitatorId, profile: 'FACILITATOR' };
        const workspaceId = await createWorkspace(tx, input.alias, input.modality, input.facilitatorId);
        await lockWorkspaceUse(tx, workspaceId);
        const audit = (operation: Parameters<typeof insertAudit>[1]['operation'], resource: Parameters<typeof insertAudit>[1]['resource'], resourceId: string) =>
          insertAudit(tx, { actor, workspaceId, operation, resource, resourceId, changed: true, correlationId: input.correlationId });
        await audit('WORKSPACE_CREATE', 'WORKSPACE', workspaceId);
        await audit('MEMBERSHIP_GRANT', 'MEMBERSHIP', input.facilitatorId);

        const population = await populateWorkspace(tx, workspaceId, input);
        return {
          kind: 'PREPARED',
          credentialExpiresAt: population.expirations,
          record: {
            preparationId: population.preparationId,
            workspaceId,
            alias: input.alias,
            modality: input.modality,
            seedId: input.seed.seedId,
            seedVersion: input.seed.version,
            customers: input.customers.length,
            initialCreditCents: input.initialCreditCents,
            createdAt: population.createdAt,
            items: population.items,
          },
        };
      }, TRANSACTION);
    } catch (error) {
      if (error instanceof AliasTakenSignal || databaseErrorCode(error) === '23505') {
        return { kind: 'ALIAS_TAKEN' };
      }
      if (error instanceof DeniedSignal) {
        return { kind: 'DENIED' };
      }
      throw error instanceof IdentityError ? error : new IdentityError('ACCESS_CHECK_FAILED', databaseErrorCode(error));
    }
  }

  async report(facilitatorId: string, preparationId: string): Promise<PreparationRecord | null> {
    try {
      const [head] = await this.client.$queryRaw<
        { id: string; workspaceId: string; alias: string; modality: WorkspaceModality; seedId: string; seedVersion: number; customers: number; initialCreditCents: bigint; createdAt: Date }[]
      >`
        SELECT p."id"::text AS "id", p."workspace_id"::text AS "workspaceId", w."alias", w."modality"::text AS "modality",
               p."seed_id" AS "seedId", p."seed_version" AS "seedVersion", p."customers", p."initial_credit_cents" AS "initialCreditCents",
               p."created_at" AS "createdAt"
          FROM "workspace_preparation" p
          JOIN "workspace" w ON w."id" = p."workspace_id"
          JOIN "workspace_membership" m ON m."workspace_id" = p."workspace_id" AND m."identity_id" = ${facilitatorId}::uuid AND m."status" = 'ACTIVE'
          JOIN "user_identity" f ON f."id" = m."identity_id" AND f."status" = 'ACTIVE' AND f."profile" = 'FACILITATOR'
         WHERE p."id" = ${preparationId}::uuid AND p."created_by" = ${facilitatorId}::uuid`;
      if (head === undefined) {
        return null;
      }
      const items = await this.client.$queryRaw<PreparedCustomer[]>`
        SELECT i."reference", i."identity_id"::text AS "customerId", u."email", i."account_id"::text AS "accountId"
          FROM "workspace_preparation_item" i
          JOIN "user_identity" u ON u."id" = i."identity_id"
         WHERE i."preparation_id" = ${preparationId}::uuid
         ORDER BY i."reference"`;
      return { preparationId: head.id, workspaceId: head.workspaceId, alias: head.alias, modality: head.modality, seedId: head.seedId, seedVersion: head.seedVersion, customers: head.customers, initialCreditCents: head.initialCreditCents, createdAt: head.createdAt, items };
    } catch (error) {
      throw new IdentityError('ACCESS_CHECK_FAILED', databaseErrorCode(error));
    }
  }
}
