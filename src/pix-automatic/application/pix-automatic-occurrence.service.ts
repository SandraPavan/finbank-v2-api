// Ocorrências de PIX Automático (DEV-055): consulta pelas partes, ajuste de valor pelo recebedor, consulta e varredura
// pelo facilitador. Nada aqui movimenta saldo nem processa ocorrência. As regras são do domínio.
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import { formatAmount } from '../../pix-payment/domain/pix-payment.js';
import type { BusinessDate } from '../../simulation-clock/domain/business-date.js';
import { type AuthorizationActor, isAuthorizationId } from '../domain/authorization.js';
import {
  adjust,
  type Adjustment,
  type AdjustSnapshot,
  type Competence,
  encodeOccurrenceCursor,
  type OccurrencePosition,
  type OccurrenceStatus,
  parseAmountAdjustment,
  parseOccurrenceListQuery,
} from '../domain/occurrence.js';
import type { ExecutionRejection } from '../domain/execution.js';
import { PixAutomaticAuthorizationError } from './pix-automatic-authorization.service.js';

export interface StoredOccurrence {
  readonly id: string;
  readonly authorizationId: string;
  readonly competence: Competence;
  readonly dueDate: BusinessDate;
  readonly amountCents: bigint;
  readonly status: OccurrenceStatus;
  readonly statusChangedBy: AuthorizationActor | null;
  readonly createdAt: Date;
  readonly statusChangedAt: Date | null;
  readonly amountChangedAt: Date | null;
  /** Operação do PaymentExecution que pagou a ocorrência (COMPLETED); null nos demais estados (DEV-057). */
  readonly operationId: string | null;
  /** Motivo de negócio da rejeição (REJECTED); null nos demais estados (DEV-057). */
  readonly rejectionReason: ExecutionRejection | null;
}

export type AdjustResult =
  | { readonly kind: 'RECORDED'; readonly occurrence: StoredOccurrence; readonly replayed: boolean }
  | { readonly kind: 'DENIED' | 'ARCHIVED' | 'NOT_FOUND' }
  | { readonly kind: 'REFUSED'; readonly decision: Exclude<Adjustment['kind'], 'APPLY' | 'REPLAY'> };

/** Resultado de uma sincronização: ocorrências geradas e as que mudaram de elegibilidade. */
export interface SyncCounts {
  readonly generated: number;
  readonly due: number;
  readonly scheduled: number;
}

export type RescanResult = { readonly kind: 'DONE'; readonly counts: SyncCounts } | { readonly kind: 'DENIED' | 'ARCHIVED' };

/** Porta de persistência. O workspace e a parte são sempre os do acesso confirmado. */
export interface PixAutomaticOccurrenceStore {
  /** Ocorrências de uma autorização da qual a identidade é parte; null se não for parte (ou não existir). */
  listForParty(
    workspaceId: string,
    identityId: string,
    authorizationId: string,
    status: OccurrenceStatus | null,
    limit: number,
    after: OccurrencePosition | null,
  ): Promise<readonly StoredOccurrence[] | null>;
  /** Ocorrências do workspace, para o facilitador vinculado. */
  listForWorkspace(workspaceId: string, status: OccurrenceStatus | null, limit: number, after: OccurrencePosition | null): Promise<readonly StoredOccurrence[]>;
  /**
   * Numa transação: parte e workspace reconferidos; trava da data vigente; linha travada; a regra (`rule`) decide sobre
   * o estado lido; novo valor e auditoria quando aplicado.
   */
  adjust(access: WorkspaceAccess, occurrenceId: string, rule: (snapshot: AdjustSnapshot) => Adjustment, correlationId: string): Promise<AdjustResult>;
  /** Numa transação: facilitador e workspace reconferidos; gera as competências e atualiza a elegibilidade agora. */
  rescan(access: WorkspaceAccess, correlationId: string): Promise<RescanResult>;
}

export interface OccurrenceView {
  readonly occurrenceId: string;
  readonly authorizationId: string;
  readonly competence: string;
  readonly dueDate: string;
  readonly amount: string;
  readonly currency: 'BRL';
  readonly status: OccurrenceStatus;
  readonly statusChangedBy: AuthorizationActor | null;
  readonly createdAt: string;
  readonly statusChangedAt: string | null;
  readonly amountChangedAt: string | null;
  readonly operationId: string | null;
  readonly rejectionReason: ExecutionRejection | null;
}

export interface OccurrencePage {
  readonly items: readonly OccurrenceView[];
  readonly nextCursor: string | null;
}

function view(occurrence: StoredOccurrence): OccurrenceView {
  return Object.freeze({
    occurrenceId: occurrence.id,
    authorizationId: occurrence.authorizationId,
    competence: occurrence.competence,
    dueDate: occurrence.dueDate,
    amount: formatAmount(occurrence.amountCents),
    currency: 'BRL',
    status: occurrence.status,
    statusChangedBy: occurrence.statusChangedBy,
    createdAt: occurrence.createdAt.toISOString(),
    statusChangedAt: occurrence.statusChangedAt === null ? null : occurrence.statusChangedAt.toISOString(),
    amountChangedAt: occurrence.amountChangedAt === null ? null : occurrence.amountChangedAt.toISOString(),
    operationId: occurrence.operationId,
    rejectionReason: occurrence.rejectionReason,
  });
}

function page(rows: readonly StoredOccurrence[], limit: number): OccurrencePage {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return Object.freeze({
    items: items.map(view),
    nextCursor: rows.length > limit && last !== undefined ? encodeOccurrenceCursor({ dueDate: last.dueDate, occurrenceId: last.id }) : null,
  });
}

const REFUSAL = { FORBIDDEN: 'FORBIDDEN', INVALID_TRANSITION: 'INVALID_TRANSITION', ABOVE_LIMIT: 'AMOUNT_ABOVE_LIMIT' } as const;

function idOf(raw: unknown): string {
  if (!isAuthorizationId(raw)) {
    throw new PixAutomaticAuthorizationError('NOT_FOUND');
  }
  return raw;
}

export class PixAutomaticOccurrenceService {
  constructor(private readonly store: PixAutomaticOccurrenceStore) {}

  async listForParty(access: WorkspaceAccess, rawAuthorizationId: unknown, query: Readonly<Record<string, unknown>>): Promise<OccurrencePage> {
    const authorizationId = idOf(rawAuthorizationId);
    const { status, limit, after } = parseOccurrenceListQuery(query);
    // Um a mais revela se há continuação.
    const rows = await this.store.listForParty(access.workspaceId, access.identityId, authorizationId, status, limit + 1, after);
    if (rows === null) {
      throw new PixAutomaticAuthorizationError('NOT_FOUND');
    }
    return page(rows, limit);
  }

  async listForWorkspace(access: WorkspaceAccess, query: Readonly<Record<string, unknown>>): Promise<OccurrencePage> {
    const { status, limit, after } = parseOccurrenceListQuery(query);
    return page(await this.store.listForWorkspace(access.workspaceId, status, limit + 1, after), limit);
  }

  async adjust(access: WorkspaceAccess, rawOccurrenceId: unknown, body: unknown, correlationId: string): Promise<{ occurrence: OccurrenceView; replayed: boolean }> {
    const id = idOf(rawOccurrenceId);
    const { amountCents } = parseAmountAdjustment(body);
    const result = await this.store.adjust(access, id, (snapshot) => adjust(snapshot, amountCents), correlationId);
    switch (result.kind) {
      case 'RECORDED':
        return { occurrence: view(result.occurrence), replayed: result.replayed };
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

  async rescan(access: WorkspaceAccess, correlationId: string): Promise<SyncCounts> {
    const result = await this.store.rescan(access, correlationId);
    switch (result.kind) {
      case 'DONE':
        return Object.freeze({ ...result.counts });
      case 'DENIED':
        throw new PixAutomaticAuthorizationError('ACCESS_LOST');
      case 'ARCHIVED':
        throw new PixAutomaticAuthorizationError('WORKSPACE_ARCHIVED');
    }
  }
}
