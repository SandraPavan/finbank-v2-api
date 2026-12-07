// Preparação de turma nova a partir de seed (DEV-036): valida, gera as credenciais fora da transação e
// delega ao adaptador o passo atômico. Créditos só pelo PaymentExecution; sem reset de turma existente.
import type { PasswordHasher } from '../../authentication/application/ports.js';
import type { TemporaryCredentialGenerator } from '../../administration/application/temporary-credential.js';
import type { WorkspaceModality } from '../../identity/domain/workspace-modality.js';
import { formatMoney, isPreparationId, parsePreparationRequest, SEEDS, type SeedDefinition } from '../domain/seed.js';

export interface PreparationLimits {
  readonly maxPerOperationCents: bigint;
  readonly maxPerAccountCents: bigint;
}

export interface PreparedCustomerInput {
  readonly reference: string;
  readonly email: string;
  readonly credentialHash: string;
}

/** Massa de uma turma recém-criada: compartilhada pela preparação e pelo reinício (DEV-075). */
export interface PopulationInput {
  readonly facilitatorId: string;
  readonly seed: SeedDefinition;
  readonly initialCreditCents: bigint;
  readonly customers: readonly PreparedCustomerInput[];
  /** Hash Argon2id de um segredo aleatório nunca revelado: a senha permanente nasce invalidada. */
  readonly unusablePasswordHash: string;
  readonly credentialHours: number;
  readonly maxPerAccountCents: bigint;
  readonly correlationId: string;
}

export interface PreparationInput extends PopulationInput {
  readonly alias: string;
  readonly modality: WorkspaceModality;
}

export interface PreparedCustomer {
  readonly reference: string;
  readonly customerId: string;
  readonly email: string;
  readonly accountId: string;
}

export interface PreparationRecord {
  readonly preparationId: string;
  readonly workspaceId: string;
  readonly alias: string;
  readonly modality: WorkspaceModality;
  readonly seedId: string;
  readonly seedVersion: number;
  readonly customers: number;
  readonly initialCreditCents: bigint;
  readonly createdAt: Date;
  readonly items: readonly PreparedCustomer[];
}

export type PreparationResult =
  /** `credentialExpiresAt` na ordem dos itens. */
  | { readonly kind: 'PREPARED'; readonly record: PreparationRecord; readonly credentialExpiresAt: readonly Date[] }
  | { readonly kind: 'ALIAS_TAKEN' | 'DENIED' };

/** Porta de persistência. */
export interface WorkspacePreparationStore {
  /** Numa transação: turma e vínculo pela função dedicada, clientes, credenciais, contas, créditos, auditoria e registro. */
  prepare(input: PreparationInput): Promise<PreparationResult>;
  /** Relatório só para o autor, com vínculo ativo na turma; null caso contrário. */
  report(facilitatorId: string, preparationId: string): Promise<PreparationRecord | null>;
}

export type WorkspacePreparationErrorCode = 'ALIAS_TAKEN' | 'ACCESS_LOST' | 'NOT_FOUND';

export class WorkspacePreparationError extends Error {
  constructor(readonly code: WorkspacePreparationErrorCode) {
    super(`Preparação recusada: ${code}.`);
    this.name = 'WorkspacePreparationError';
  }
}

export interface SeedCatalogView {
  readonly items: readonly {
    readonly seedId: string;
    readonly version: number;
    readonly description: string;
    readonly parameters: {
      readonly customers: { readonly min: number; readonly max: number; readonly default: number };
      readonly initialCredit: { readonly min: string; readonly max: string; readonly default: string };
    };
    readonly creates: readonly string[];
  }[];
}

export interface PreparationCustomerView {
  readonly reference: string;
  readonly customerId: string;
  readonly email: string;
  readonly accountId: string;
  readonly initialBalance: string;
}

export interface PreparationView {
  readonly preparationId: string;
  readonly workspaceId: string;
  readonly alias: string;
  readonly modality: WorkspaceModality;
  readonly seed: { readonly seedId: string; readonly version: number };
  readonly parameters: { readonly customers: number; readonly initialCredit: string };
  readonly createdAt: string;
  readonly customers: readonly PreparationCustomerView[];
}

/** Só na resposta da preparação: a consulta do relatório nunca repete as credenciais (D3). */
export interface PreparedView extends Omit<PreparationView, 'customers'> {
  readonly customers: readonly (PreparationCustomerView & { readonly temporaryCredential: string; readonly credentialExpiresAt: string })[];
}

export interface WorkspacePreparationDeps {
  readonly store: WorkspacePreparationStore;
  readonly hasher: PasswordHasher;
  readonly generator: TemporaryCredentialGenerator;
  readonly limits: PreparationLimits;
  readonly credentialHours: number;
  readonly unusableSecret: () => string;
}

/** Relatório da preparação, sem credenciais; também a parte da turma nova no reinício (DEV-075). */
export function preparationView(record: PreparationRecord): PreparationView {
  const initialBalance = formatMoney(record.initialCreditCents);
  return {
    preparationId: record.preparationId,
    workspaceId: record.workspaceId,
    alias: record.alias,
    modality: record.modality,
    seed: { seedId: record.seedId, version: record.seedVersion },
    parameters: { customers: record.customers, initialCredit: initialBalance },
    createdAt: record.createdAt.toISOString(),
    customers: record.items.map((item) => ({ ...item, initialBalance })),
  };
}

export class WorkspacePreparationService {
  constructor(private readonly deps: WorkspacePreparationDeps) {}

  catalog(): SeedCatalogView {
    const max = formatMoney(this.deps.limits.maxPerOperationCents);
    return {
      items: SEEDS.map((seed) => ({
        seedId: seed.seedId,
        version: seed.version,
        description: seed.description,
        parameters: {
          customers: { ...seed.customers },
          initialCredit: { min: '0.00', max, default: formatMoney(seed.defaultInitialCreditCents) },
        },
        creates: [...seed.creates],
      })),
    };
  }

  async prepare(facilitatorId: string, body: unknown, correlationId: string): Promise<PreparedView> {
    const { store, hasher, generator, limits, credentialHours, unusableSecret } = this.deps;
    const request = parsePreparationRequest(body, limits.maxPerOperationCents);
    const characters = request.seed.characters.slice(0, request.customers);
    // Argon2id fora da transação: ela fica curta e as travas duram menos.
    const credentials = characters.map(() => generator.generate());
    const [unusablePasswordHash, ...hashes] = await Promise.all([hasher.hash(unusableSecret()), ...credentials.map((credential) => hasher.hash(credential))]);
    const result = await store.prepare({
      facilitatorId,
      seed: request.seed,
      alias: request.alias,
      modality: request.modality,
      initialCreditCents: request.initialCreditCents,
      customers: characters.map((character, index) => ({ ...character, credentialHash: hashes[index] ?? '' })),
      unusablePasswordHash: unusablePasswordHash ?? '',
      credentialHours,
      maxPerAccountCents: limits.maxPerAccountCents,
      correlationId,
    });
    switch (result.kind) {
      case 'ALIAS_TAKEN':
        throw new WorkspacePreparationError('ALIAS_TAKEN');
      case 'DENIED':
        throw new WorkspacePreparationError('ACCESS_LOST');
      case 'PREPARED': {
        const base = preparationView(result.record);
        return {
          ...base,
          customers: base.customers.map((customer, index) => ({
            ...customer,
            temporaryCredential: credentials[index] ?? '',
            credentialExpiresAt: (result.credentialExpiresAt[index] ?? new Date(0)).toISOString(),
          })),
        };
      }
    }
  }

  async report(facilitatorId: string, rawId: unknown): Promise<PreparationView> {
    if (!isPreparationId(rawId)) {
      throw new WorkspacePreparationError('NOT_FOUND');
    }
    const record = await this.deps.store.report(facilitatorId, rawId);
    if (record === null) {
      throw new WorkspacePreparationError('NOT_FOUND');
    }
    return preparationView(record);
  }
}
