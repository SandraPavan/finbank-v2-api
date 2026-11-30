// Chaves PIX: cadastro, consulta e exclusão pelo próprio cliente; consulta das ativas pelo facilitador vinculado.
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import {
  parsePixKeyIdempotencyKey,
  parsePixKeyRequest,
  type PixKeyStatus,
  type PixKeyType,
  requestFingerprint,
} from '../domain/pix-key.js';

export interface StoredPixKey {
  readonly id: string;
  readonly type: PixKeyType;
  readonly value: string;
  readonly status: PixKeyStatus;
  readonly createdAt: Date;
  readonly deletedAt: Date | null;
}

export interface CreateInput {
  readonly type: PixKeyType;
  readonly idempotencyKey: string;
  readonly fingerprint: string;
}

export type CreateResult =
  | { readonly kind: 'CREATED'; readonly key: StoredPixKey; readonly replayed: boolean }
  | { readonly kind: 'DENIED' | 'ARCHIVED' | 'NO_ACCOUNT' | 'BLOCKED' | 'CONFLICT' | 'DATA_UNAVAILABLE' | 'LIMIT' | 'DUPLICATE' };

export type DeleteResult =
  | { readonly kind: 'DELETED'; readonly key: StoredPixKey }
  | { readonly kind: 'DENIED' | 'ARCHIVED' | 'NOT_FOUND' };

/** Porta de persistência. O workspace e o cliente são sempre os do acesso confirmado. */
export interface PixKeyStore {
  /**
   * Numa transação: cliente e workspace reconferidos; trava por cliente; repetição devolvida antes das regras;
   * conta bloqueada recusada; valor pelo cadastro; limite; unicidade pelo índice parcial; auditoria.
   */
  create(access: WorkspaceAccess, input: CreateInput, correlationId: string): Promise<CreateResult>;
  /** Numa transação: chave do próprio cliente; já excluída é devolvida sem nova auditoria. */
  delete(access: WorkspaceAccess, keyId: string, correlationId: string): Promise<DeleteResult>;
  /** Chaves ativas do cliente do workspace, em ordem de criação; null se o cliente não é do workspace. */
  listActive(workspaceId: string, customerId: string): Promise<readonly StoredPixKey[] | null>;
  /** Chave do cliente em qualquer estado, ou null. */
  findOwn(workspaceId: string, customerId: string, keyId: string): Promise<StoredPixKey | null>;
}

export interface PixKeyView {
  readonly id: string;
  readonly type: PixKeyType;
  readonly value: string;
  readonly status: PixKeyStatus;
  readonly createdAt: string;
  readonly deletedAt: string | null;
}

export type PixKeyErrorCode =
  | 'NOT_FOUND'
  | 'ACCESS_LOST'
  | 'WORKSPACE_ARCHIVED'
  | 'ACCOUNT_BLOCKED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'DATA_UNAVAILABLE'
  | 'LIMIT_EXCEEDED'
  | 'ALREADY_REGISTERED';

export class PixKeyError extends Error {
  constructor(readonly code: PixKeyErrorCode) {
    super(`Chave PIX recusada: ${code}.`);
    this.name = 'PixKeyError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function view(key: StoredPixKey): PixKeyView {
  return Object.freeze({
    id: key.id,
    type: key.type,
    value: key.value,
    status: key.status,
    createdAt: key.createdAt.toISOString(),
    deletedAt: key.deletedAt === null ? null : key.deletedAt.toISOString(),
  });
}

const CREATE_ERRORS: Record<Exclude<CreateResult['kind'], 'CREATED'>, PixKeyErrorCode> = {
  DENIED: 'ACCESS_LOST',
  ARCHIVED: 'WORKSPACE_ARCHIVED',
  NO_ACCOUNT: 'NOT_FOUND',
  BLOCKED: 'ACCOUNT_BLOCKED',
  CONFLICT: 'IDEMPOTENCY_CONFLICT',
  DATA_UNAVAILABLE: 'DATA_UNAVAILABLE',
  LIMIT: 'LIMIT_EXCEEDED',
  DUPLICATE: 'ALREADY_REGISTERED',
};

export class PixKeyService {
  constructor(private readonly store: PixKeyStore) {}

  async create(access: WorkspaceAccess, rawKey: unknown, body: unknown, correlationId: string): Promise<{ key: PixKeyView; replayed: boolean }> {
    const idempotencyKey = parsePixKeyIdempotencyKey(rawKey);
    const request = parsePixKeyRequest(body);
    const result = await this.store.create(access, { type: request.type, idempotencyKey, fingerprint: requestFingerprint(request) }, correlationId);
    if (result.kind !== 'CREATED') {
      throw new PixKeyError(CREATE_ERRORS[result.kind]);
    }
    return { key: view(result.key), replayed: result.replayed };
  }

  async delete(access: WorkspaceAccess, rawKeyId: unknown, correlationId: string): Promise<PixKeyView> {
    const keyId = parseKeyId(rawKeyId);
    const result = await this.store.delete(access, keyId, correlationId);
    switch (result.kind) {
      case 'DELETED':
        return view(result.key);
      case 'NOT_FOUND':
        throw new PixKeyError('NOT_FOUND');
      case 'DENIED':
        throw new PixKeyError('ACCESS_LOST');
      case 'ARCHIVED':
        throw new PixKeyError('WORKSPACE_ARCHIVED');
    }
  }

  async listOwn(access: WorkspaceAccess): Promise<{ items: readonly PixKeyView[] }> {
    const keys = await this.store.listActive(access.workspaceId, access.identityId);
    return Object.freeze({ items: (keys ?? []).map(view) });
  }

  async findOwn(access: WorkspaceAccess, rawKeyId: unknown): Promise<PixKeyView> {
    const key = await this.store.findOwn(access.workspaceId, access.identityId, parseKeyId(rawKeyId));
    if (key === null) {
      throw new PixKeyError('NOT_FOUND');
    }
    return view(key);
  }

  /** Facilitador vinculado: somente leitura, só as chaves ativas. */
  async listForFacilitator(access: WorkspaceAccess, rawCustomerId: unknown): Promise<{ customerId: string; items: readonly PixKeyView[] }> {
    if (typeof rawCustomerId !== 'string' || !UUID.test(rawCustomerId)) {
      throw new PixKeyError('NOT_FOUND');
    }
    const keys = await this.store.listActive(access.workspaceId, rawCustomerId);
    if (keys === null) {
      throw new PixKeyError('NOT_FOUND');
    }
    return Object.freeze({ customerId: rawCustomerId, items: keys.map(view) });
  }
}

/** Identificador malformado é o mesmo 404 de uma chave alheia ou inexistente. */
function parseKeyId(raw: unknown): string {
  if (typeof raw !== 'string' || !UUID.test(raw)) {
    throw new PixKeyError('NOT_FOUND');
  }
  return raw;
}
