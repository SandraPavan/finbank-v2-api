// Reiniciar turma (DEV-075): valida o pedido, gera as credenciais fora da transação e delega ao adaptador o passo
// atômico (arquivar a anterior, criar a sucessora com o alias, copiar os vínculos de facilitador, revogar as sessões dos
// clientes e preparar a massa pelo PaymentExecution). Nada é apagado; a anterior fica só para consulta.
import type { PasswordHasher } from '../../authentication/application/ports.js';
import type { TemporaryCredentialGenerator } from '../../administration/application/temporary-credential.js';
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import {
  type PopulationInput,
  type PreparationLimits,
  type PreparationRecord,
  type PreparationView,
  preparationView,
} from '../../workspace-preparation/application/workspace-preparation.service.js';
import { parseResetIdempotencyKey, parseResetRequest, resetFingerprint } from '../domain/reset-request.js';

export interface ResetInput {
  readonly access: WorkspaceAccess;
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly confirmAlias: string;
  readonly population: PopulationInput;
}

export interface ResetRecord {
  readonly resetId: string;
  readonly previousWorkspaceId: string;
  readonly archivedAlias: string | null;
  readonly createdAt: Date;
  readonly workspace: PreparationRecord;
}

export type ResetResult =
  /** `credentialExpiresAt` na ordem dos itens da turma nova. */
  | { readonly kind: 'RESET'; readonly record: ResetRecord; readonly credentialExpiresAt: readonly Date[] }
  /** Mesma chave e mesmo conteúdo: o resultado gravado, sem credenciais. */
  | { readonly kind: 'REPLAYED'; readonly record: ResetRecord }
  | { readonly kind: 'DENIED' | 'ARCHIVED' | 'CONFIRMATION_MISMATCH' | 'IDEMPOTENCY_CONFLICT' };

/** Porta de persistência: tudo numa transação, ou nada. */
export interface WorkspaceResetStore {
  reset(input: ResetInput): Promise<ResetResult>;
}

export type WorkspaceResetErrorCode = 'ACCESS_LOST' | 'WORKSPACE_ARCHIVED' | 'CONFIRMATION_MISMATCH' | 'IDEMPOTENCY_CONFLICT';

export class WorkspaceResetError extends Error {
  constructor(readonly code: WorkspaceResetErrorCode) {
    super(`Reinício recusado: ${code}.`);
    this.name = 'WorkspaceResetError';
  }
}

export interface ResetCustomerCredential {
  readonly temporaryCredential: string;
  readonly credentialExpiresAt: string;
}

export interface ResetView {
  readonly resetId: string;
  readonly previousWorkspace: { readonly workspaceId: string; readonly archivedAlias: string | null };
  readonly workspace: PreparationView;
  readonly createdAt: string;
}

/** Só na resposta do reinício: a repetição idempotente nunca devolve as credenciais. */
export interface ResetResponse {
  readonly replayed: boolean;
  readonly view: ResetView | (Omit<ResetView, 'workspace'> & { readonly workspace: Omit<PreparationView, 'customers'> & { readonly customers: readonly (PreparationView['customers'][number] & ResetCustomerCredential)[] } });
}

export interface WorkspaceResetDeps {
  readonly store: WorkspaceResetStore;
  readonly hasher: PasswordHasher;
  readonly generator: TemporaryCredentialGenerator;
  readonly limits: PreparationLimits;
  readonly credentialHours: number;
  readonly unusableSecret: () => string;
}

function view(record: ResetRecord): ResetView {
  return {
    resetId: record.resetId,
    previousWorkspace: { workspaceId: record.previousWorkspaceId, archivedAlias: record.archivedAlias },
    workspace: preparationView(record.workspace),
    createdAt: record.createdAt.toISOString(),
  };
}

const FAILURES: Record<Exclude<ResetResult['kind'], 'RESET' | 'REPLAYED'>, WorkspaceResetErrorCode> = {
  DENIED: 'ACCESS_LOST',
  ARCHIVED: 'WORKSPACE_ARCHIVED',
  CONFIRMATION_MISMATCH: 'CONFIRMATION_MISMATCH',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
};

export class WorkspaceResetService {
  constructor(private readonly deps: WorkspaceResetDeps) {}

  async reset(access: WorkspaceAccess, rawKey: unknown, body: unknown, correlationId: string): Promise<ResetResponse> {
    const { store, hasher, generator, limits, credentialHours, unusableSecret } = this.deps;
    const idempotencyKey = parseResetIdempotencyKey(rawKey);
    const request = parseResetRequest(body, limits.maxPerOperationCents);
    const characters = request.seed.characters.slice(0, request.customers);
    // Argon2id fora da transação: ela fica curta e as travas duram menos.
    const credentials = characters.map(() => generator.generate());
    const [unusablePasswordHash, ...hashes] = await Promise.all([hasher.hash(unusableSecret()), ...credentials.map((credential) => hasher.hash(credential))]);
    const result = await store.reset({
      access,
      idempotencyKey,
      fingerprint: resetFingerprint(request),
      confirmAlias: request.confirmAlias,
      population: {
        facilitatorId: access.identityId,
        seed: request.seed,
        initialCreditCents: request.initialCreditCents,
        customers: characters.map((character, index) => ({ ...character, credentialHash: hashes[index] ?? '' })),
        unusablePasswordHash: unusablePasswordHash ?? '',
        credentialHours,
        maxPerAccountCents: limits.maxPerAccountCents,
        correlationId,
      },
    });
    switch (result.kind) {
      case 'REPLAYED':
        return { replayed: true, view: view(result.record) };
      case 'RESET': {
        const base = view(result.record);
        return {
          replayed: false,
          view: {
            ...base,
            workspace: {
              ...base.workspace,
              customers: base.workspace.customers.map((customer, index) => ({
                ...customer,
                temporaryCredential: credentials[index] ?? '',
                credentialExpiresAt: (result.credentialExpiresAt[index] ?? new Date(0)).toISOString(),
              })),
            },
          },
        };
      }
      default:
        throw new WorkspaceResetError(FAILURES[result.kind]);
    }
  }
}
