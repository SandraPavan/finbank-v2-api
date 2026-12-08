// Autorização de PIX Automático pelo próprio cliente (DEV-054): solicitação, decisão, cancelamento e consulta.
// Nada aqui movimenta saldo. As regras são do domínio; a persistência só as aplica na transação.
import type { DefectSwitch } from '../../education/application/defect-switch.js';
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import { formatAmount, presentRecipient, type Recipient } from '../../pix-payment/domain/pix-payment.js';
import type { BusinessDate } from '../../simulation-clock/domain/business-date.js';
import {
  type AuthorizationAction,
  type AuthorizationActor,
  type AuthorizationRequest,
  type AuthorizationRole,
  type AuthorizationStatus,
  AUTHORIZATION_FREQUENCY,
  authorizationFingerprint,
  decide,
  type Decision,
  type DecisionSnapshot,
  encodeListCursor,
  isAuthorizationId,
  type ListPosition,
  parseApproval,
  parseAuthorizationIdempotencyKey,
  parseAuthorizationRequest,
  parseEmptyDecision,
  parseListQuery,
  termsViolations,
} from '../domain/authorization.js';
import { occurrenceVariant } from './occurrence-planning.js';

/** Dados de uma parte como estão no cadastro; só a apresentação os mascara. */
export interface PartyData {
  readonly name: string | null;
  readonly cpf: string | null;
  readonly email: string;
}

export interface StoredAuthorization {
  readonly id: string;
  readonly receiverIdentityId: string;
  readonly payerIdentityId: string;
  readonly status: AuthorizationStatus;
  readonly statusChangedBy: AuthorizationActor | null;
  readonly description: string;
  readonly defaultAmountCents: bigint;
  readonly suggestedLimitCents: bigint;
  readonly approvedLimitCents: bigint | null;
  readonly dueDay: number;
  readonly startDate: BusinessDate;
  readonly endDate: BusinessDate | null;
  readonly createdAt: Date;
  readonly statusChangedAt: Date | null;
  readonly receiver: PartyData;
  readonly payer: PartyData;
}

export interface CreateInput {
  readonly request: AuthorizationRequest;
  readonly idempotencyKey: string;
  readonly fingerprint: string;
}

export type CreateResult =
  | { readonly kind: 'RECORDED'; readonly authorization: StoredAuthorization; readonly replayed: boolean }
  | { readonly kind: 'TERMS_INVALID'; readonly fields: readonly string[] }
  | { readonly kind: 'DENIED' | 'ARCHIVED' | 'NO_ACCOUNT' | 'RECEIVER_BLOCKED' | 'KEY_NOT_FOUND' | 'SELF' | 'CONFLICT' };

export type DecideResult =
  | { readonly kind: 'RECORDED'; readonly authorization: StoredAuthorization; readonly replayed: boolean }
  | { readonly kind: 'DENIED' | 'ARCHIVED' | 'NOT_FOUND' }
  | { readonly kind: 'REFUSED'; readonly decision: Exclude<Decision['kind'], 'APPLY' | 'REPLAY'> };

/** Porta de persistência. O workspace e a parte são sempre os do acesso confirmado. */
export interface PixAutomaticAuthorizationStore {
  /**
   * Numa transação: recebedor e workspace reconferidos; trava da data vigente; repetição devolvida antes das regras;
   * conta do recebedor; chave ativa do pagador no workspace; termos conferidos com a data lida na transação
   * (`terms`); inserção PENDING e auditoria.
   */
  create(access: WorkspaceAccess, input: CreateInput, terms: (today: BusinessDate) => readonly string[], correlationId: string): Promise<CreateResult>;
  /**
   * Numa transação: parte e workspace reconferidos; trava da data vigente antes da linha; linha travada; a regra
   * (`rule`) decide sobre o estado lido; transição e auditoria quando aplicada. `variant` segue para a geração das
   * competências da aprovação (DEV-081).
   */
  decide(
    access: WorkspaceAccess,
    authorizationId: string,
    action: AuthorizationAction,
    rule: (snapshot: DecisionSnapshot) => Decision,
    correlationId: string,
    variant: boolean,
  ): Promise<DecideResult>;
  /** Autorização em que a identidade é recebedora ou pagadora; null caso contrário. */
  find(workspaceId: string, identityId: string, authorizationId: string): Promise<StoredAuthorization | null>;
  /** Da mais recente para a mais antiga (desempate pelo id), estritamente depois de `after`. */
  list(workspaceId: string, identityId: string, filter: { role: AuthorizationRole | null; status: AuthorizationStatus | null }, limit: number, after: ListPosition | null): Promise<readonly StoredAuthorization[]>;
}

export interface AuthorizationView {
  readonly authorizationId: string;
  readonly role: AuthorizationRole;
  readonly status: AuthorizationStatus;
  readonly statusChangedBy: AuthorizationActor | null;
  readonly frequency: typeof AUTHORIZATION_FREQUENCY;
  readonly description: string;
  readonly defaultAmount: string;
  readonly suggestedLimit: string;
  readonly approvedLimit: string | null;
  readonly currency: 'BRL';
  readonly dueDay: number;
  readonly startDate: string;
  readonly endDate: string | null;
  /** A outra parte, mascarada (D9). */
  readonly counterpart: Recipient;
  readonly createdAt: string;
  readonly statusChangedAt: string | null;
}

export type AuthorizationErrorCode =
  | 'NOT_FOUND' | 'KEY_NOT_FOUND' | 'SELF_AUTHORIZATION' | 'ACCOUNT_BLOCKED' | 'ACCESS_LOST' | 'WORKSPACE_ARCHIVED' | 'IDEMPOTENCY_CONFLICT'
  | 'FORBIDDEN' | 'INVALID_TRANSITION' | 'LIMIT_OUT_OF_RANGE' | 'TERMS_INVALID' | 'AMOUNT_ABOVE_LIMIT';

export class PixAutomaticAuthorizationError extends Error {
  constructor(readonly code: AuthorizationErrorCode, readonly fields: readonly string[] = []) {
    super(`Autorização recusada: ${code}.`);
    this.name = 'PixAutomaticAuthorizationError';
  }
}

function view(authorization: StoredAuthorization, identityId: string): AuthorizationView {
  const role: AuthorizationRole = authorization.receiverIdentityId === identityId ? 'RECEIVER' : 'PAYER';
  return Object.freeze({
    authorizationId: authorization.id,
    role,
    status: authorization.status,
    statusChangedBy: authorization.statusChangedBy,
    frequency: AUTHORIZATION_FREQUENCY,
    description: authorization.description,
    defaultAmount: formatAmount(authorization.defaultAmountCents),
    suggestedLimit: formatAmount(authorization.suggestedLimitCents),
    approvedLimit: authorization.approvedLimitCents === null ? null : formatAmount(authorization.approvedLimitCents),
    currency: 'BRL',
    dueDay: authorization.dueDay,
    startDate: authorization.startDate,
    endDate: authorization.endDate,
    counterpart: presentRecipient(role === 'RECEIVER' ? authorization.payer : authorization.receiver),
    createdAt: authorization.createdAt.toISOString(),
    statusChangedAt: authorization.statusChangedAt === null ? null : authorization.statusChangedAt.toISOString(),
  });
}

const REFUSAL: Record<Exclude<Decision['kind'], 'APPLY' | 'REPLAY'>, AuthorizationErrorCode> = {
  FORBIDDEN: 'FORBIDDEN',
  INVALID_TRANSITION: 'INVALID_TRANSITION',
  LIMIT_OUT_OF_RANGE: 'LIMIT_OUT_OF_RANGE',
  ACCOUNT_BLOCKED: 'ACCOUNT_BLOCKED',
};

export class PixAutomaticAuthorizationService {
  constructor(
    private readonly store: PixAutomaticAuthorizationStore,
    private readonly defects: DefectSwitch,
  ) {}

  async create(access: WorkspaceAccess, rawKey: unknown, body: unknown, correlationId: string): Promise<{ authorization: AuthorizationView; replayed: boolean }> {
    const idempotencyKey = parseAuthorizationIdempotencyKey(rawKey);
    const request = parseAuthorizationRequest(body);
    const result = await this.store.create(access, { request, idempotencyKey, fingerprint: authorizationFingerprint(request) }, (today) => termsViolations(request, today), correlationId);
    switch (result.kind) {
      case 'RECORDED':
        return { authorization: view(result.authorization, access.identityId), replayed: result.replayed };
      case 'TERMS_INVALID':
        throw new PixAutomaticAuthorizationError('TERMS_INVALID', result.fields);
      case 'DENIED':
        throw new PixAutomaticAuthorizationError('ACCESS_LOST');
      case 'ARCHIVED':
        throw new PixAutomaticAuthorizationError('WORKSPACE_ARCHIVED');
      case 'NO_ACCOUNT':
        throw new PixAutomaticAuthorizationError('NOT_FOUND');
      case 'RECEIVER_BLOCKED':
        throw new PixAutomaticAuthorizationError('ACCOUNT_BLOCKED');
      case 'KEY_NOT_FOUND':
        throw new PixAutomaticAuthorizationError('KEY_NOT_FOUND');
      case 'SELF':
        throw new PixAutomaticAuthorizationError('SELF_AUTHORIZATION');
      case 'CONFLICT':
        throw new PixAutomaticAuthorizationError('IDEMPOTENCY_CONFLICT');
    }
  }

  async approve(access: WorkspaceAccess, rawId: unknown, body: unknown, correlationId: string): Promise<{ authorization: AuthorizationView; replayed: boolean }> {
    const id = this.idOf(rawId);
    const { approvedLimitCents } = parseApproval(body);
    return await this.apply(access, id, 'APPROVE', (snapshot) => decide('APPROVE', snapshot, approvedLimitCents), correlationId);
  }

  async reject(access: WorkspaceAccess, rawId: unknown, body: unknown, correlationId: string): Promise<{ authorization: AuthorizationView; replayed: boolean }> {
    const id = this.idOf(rawId);
    parseEmptyDecision(body);
    return await this.apply(access, id, 'REJECT', (snapshot) => decide('REJECT', snapshot), correlationId);
  }

  async cancel(access: WorkspaceAccess, rawId: unknown, body: unknown, correlationId: string): Promise<{ authorization: AuthorizationView; replayed: boolean }> {
    const id = this.idOf(rawId);
    parseEmptyDecision(body);
    return await this.apply(access, id, 'CANCEL', (snapshot) => decide('CANCEL', snapshot), correlationId);
  }

  async find(access: WorkspaceAccess, rawId: unknown): Promise<AuthorizationView> {
    const authorization = await this.store.find(access.workspaceId, access.identityId, this.idOf(rawId));
    if (authorization === null) {
      throw new PixAutomaticAuthorizationError('NOT_FOUND');
    }
    return view(authorization, access.identityId);
  }

  async list(access: WorkspaceAccess, query: Readonly<Record<string, unknown>>): Promise<{ items: readonly AuthorizationView[]; nextCursor: string | null }> {
    const { role, status, limit, after } = parseListQuery(query);
    // Um a mais revela se há continuação.
    const rows = await this.store.list(access.workspaceId, access.identityId, { role, status }, limit + 1, after);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return Object.freeze({
      items: page.map((row) => view(row, access.identityId)),
      nextCursor: rows.length > limit && last !== undefined ? encodeListCursor({ createdAt: last.createdAt, authorizationId: last.id }) : null,
    });
  }

  private idOf(raw: unknown): string {
    if (!isAuthorizationId(raw)) {
      throw new PixAutomaticAuthorizationError('NOT_FOUND');
    }
    return raw;
  }

  private async apply(
    access: WorkspaceAccess,
    id: string,
    action: AuthorizationAction,
    rule: (snapshot: DecisionSnapshot) => Decision,
    correlationId: string,
  ): Promise<{ authorization: AuthorizationView; replayed: boolean }> {
    const variant = action === 'APPROVE' ? await occurrenceVariant(this.defects, access.workspaceId) : false;
    const result = await this.store.decide(access, id, action, rule, correlationId, variant);
    switch (result.kind) {
      case 'RECORDED':
        return { authorization: view(result.authorization, access.identityId), replayed: result.replayed };
      case 'REFUSED':
        throw new PixAutomaticAuthorizationError(REFUSAL[result.decision]);
      case 'DENIED':
        throw new PixAutomaticAuthorizationError('ACCESS_LOST');
      case 'ARCHIVED':
        throw new PixAutomaticAuthorizationError('WORKSPACE_ARCHIVED');
      case 'NOT_FOUND':
        throw new PixAutomaticAuthorizationError('NOT_FOUND');
    }
  }
}
