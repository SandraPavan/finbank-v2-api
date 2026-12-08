// Ocorrências de PIX Automático (DEV-055): consulta pelas partes, ajuste de valor pelo recebedor, consulta e varredura
// pelo facilitador. Nada aqui movimenta saldo nem processa ocorrência. As regras são do domínio. Desde a DEV-058, o
// facilitador vê a série técnica de cada ocorrência e pede uma nova série para uma ocorrência suspensa (D56, D59).
import type { DefectSwitch } from '../../education/application/defect-switch.js';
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
import type { FailureClass, SuspensionReason } from '../domain/recovery.js';
import { occurrenceVariant } from './occurrence-planning.js';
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

/** Série técnica da ocorrência (DEV-058), como gravada; null se a ocorrência nunca teve falha técnica. */
export interface StoredRecovery {
  readonly series: number;
  readonly attempts: number;
  readonly lastFailureClass: FailureClass;
  readonly lastFailureAt: Date;
  readonly nextAttemptAt: Date | null;
  readonly suspendedAt: Date | null;
  readonly suspensionReason: SuspensionReason | null;
}

/** Ocorrência vista pelo facilitador: a da parte mais a série técnica (D59). */
/** Identificação da cobrança para o facilitador (DEV-061, P5): sem nome, CPF ou chave. */
export interface FacilitatorAuthorizationView {
  readonly description: string;
  readonly payerEmail: string;
  readonly receiverEmail: string;
}

export interface StoredWorkspaceOccurrence extends StoredOccurrence {
  readonly recovery: StoredRecovery | null;
  readonly authorization: FacilitatorAuthorizationView;
}

export type RetryResult =
  | { readonly kind: 'RECORDED'; readonly occurrence: StoredWorkspaceOccurrence }
  | { readonly kind: 'DENIED' | 'ARCHIVED' | 'NOT_FOUND' | 'NOT_SUSPENDED' };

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
  listForWorkspace(workspaceId: string, status: OccurrenceStatus | null, limit: number, after: OccurrencePosition | null): Promise<readonly StoredWorkspaceOccurrence[]>;
  /**
   * Numa transação: parte e workspace reconferidos; trava da data vigente; linha travada; a regra (`rule`) decide sobre
   * o estado lido; novo valor e auditoria quando aplicado.
   */
  adjust(access: WorkspaceAccess, occurrenceId: string, rule: (snapshot: AdjustSnapshot) => Adjustment, correlationId: string): Promise<AdjustResult>;
  /** Numa transação: facilitador e workspace reconferidos; gera as competências e atualiza a elegibilidade agora. */
  rescan(access: WorkspaceAccess, correlationId: string, variant: boolean): Promise<RescanResult>;
  /**
   * Numa transação: facilitador e workspace reconferidos; ocorrência e série travadas; só série suspensa de ocorrência
   * não terminal recomeça (série + 1, sem tentativas), com auditoria e pedido de ciclo imediato.
   */
  retry(access: WorkspaceAccess, occurrenceId: string, correlationId: string): Promise<RetryResult>;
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

/** Série técnica para o facilitador: contagem, última falha (classe neutra), próxima tentativa e suspensão (D59). */
export interface RecoveryView {
  readonly series: number;
  readonly attempts: number;
  readonly lastFailureClass: FailureClass;
  readonly lastFailureAt: string;
  readonly nextAttemptAt: string | null;
  readonly suspended: boolean;
  readonly suspendedAt: string | null;
  readonly suspensionReason: SuspensionReason | null;
}

export interface FacilitatorOccurrenceView extends OccurrenceView {
  readonly recovery: RecoveryView | null;
  readonly authorization: FacilitatorAuthorizationView;
}

export interface FacilitatorOccurrencePage {
  readonly items: readonly FacilitatorOccurrenceView[];
  readonly nextCursor: string | null;
}

function recoveryView(recovery: StoredRecovery | null): RecoveryView | null {
  if (recovery === null) {
    return null;
  }
  return Object.freeze({
    series: recovery.series,
    attempts: recovery.attempts,
    lastFailureClass: recovery.lastFailureClass,
    lastFailureAt: recovery.lastFailureAt.toISOString(),
    nextAttemptAt: recovery.nextAttemptAt === null ? null : recovery.nextAttemptAt.toISOString(),
    suspended: recovery.suspendedAt !== null,
    suspendedAt: recovery.suspendedAt === null ? null : recovery.suspendedAt.toISOString(),
    suspensionReason: recovery.suspensionReason,
  });
}

function facilitatorView(occurrence: StoredWorkspaceOccurrence): FacilitatorOccurrenceView {
  const { description, payerEmail, receiverEmail } = occurrence.authorization;
  return Object.freeze({ ...view(occurrence), recovery: recoveryView(occurrence.recovery), authorization: Object.freeze({ description, payerEmail, receiverEmail }) });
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

function page<T extends StoredOccurrence, V>(rows: readonly T[], limit: number, render: (row: T) => V): { items: readonly V[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return Object.freeze({
    items: items.map(render),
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
  constructor(
    private readonly store: PixAutomaticOccurrenceStore,
    private readonly defects: DefectSwitch,
  ) {}

  async listForParty(access: WorkspaceAccess, rawAuthorizationId: unknown, query: Readonly<Record<string, unknown>>): Promise<OccurrencePage> {
    const authorizationId = idOf(rawAuthorizationId);
    const { status, limit, after } = parseOccurrenceListQuery(query);
    // Um a mais revela se há continuação.
    const rows = await this.store.listForParty(access.workspaceId, access.identityId, authorizationId, status, limit + 1, after);
    if (rows === null) {
      throw new PixAutomaticAuthorizationError('NOT_FOUND');
    }
    return page(rows, limit, view);
  }

  async listForWorkspace(access: WorkspaceAccess, query: Readonly<Record<string, unknown>>): Promise<FacilitatorOccurrencePage> {
    const { status, limit, after } = parseOccurrenceListQuery(query);
    return page(await this.store.listForWorkspace(access.workspaceId, status, limit + 1, after), limit, facilitatorView);
  }

  /** Nova série de tentativas para uma ocorrência suspensa (D56): a próxima tentativa segue todas as regras. */
  async retry(access: WorkspaceAccess, rawOccurrenceId: unknown, correlationId: string): Promise<FacilitatorOccurrenceView> {
    const result = await this.store.retry(access, idOf(rawOccurrenceId), correlationId);
    switch (result.kind) {
      case 'RECORDED':
        return facilitatorView(result.occurrence);
      case 'NOT_SUSPENDED':
        throw new PixAutomaticAuthorizationError('INVALID_TRANSITION');
      case 'DENIED':
        throw new PixAutomaticAuthorizationError('ACCESS_LOST');
      case 'ARCHIVED':
        throw new PixAutomaticAuthorizationError('WORKSPACE_ARCHIVED');
      case 'NOT_FOUND':
        throw new PixAutomaticAuthorizationError('NOT_FOUND');
    }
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
    const result = await this.store.rescan(access, correlationId, await occurrenceVariant(this.defects, access.workspaceId));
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
