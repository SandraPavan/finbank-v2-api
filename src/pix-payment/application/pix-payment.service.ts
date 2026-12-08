// PIX por chave pelo próprio cliente: prévia sem efeito, confirmação pelo PaymentExecution e consulta do resultado.
import { decodeStaticBrCode } from '../../br-code/domain/br-code.js';
import type { DefectSwitch } from '../../education/application/defect-switch.js';
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import type { PixKeyType } from '../../pix-key/domain/pix-key.js';
import {
  type CalendarPeriod,
  type ConfirmationRequest,
  encodeHistoryCursor,
  type HistoryPosition,
  parseHistoryQuery,
  formatAmount,
  type PaymentModality,
  type PaymentRequest,
  paymentFingerprint,
  paymentOperationKey,
  parsePaymentConfirmation,
  parsePaymentIdempotencyKey,
  parsePreviewRequest,
  type PixPaymentStatus,
  presentRecipient,
  type Recipient,
  type RejectionReason,
} from '../domain/pix-payment.js';

/** Dados do destinatário como estão no cadastro; só a apresentação os mascara. */
export interface RecipientData {
  readonly name: string | null;
  readonly cpf: string | null;
  readonly email: string;
}

export type PreviewResult =
  | { readonly kind: 'RESOLVED'; readonly keyRef: string; readonly recipient: RecipientData }
  | { readonly kind: 'NO_ACCOUNT' | 'PAYER_BLOCKED' | 'NOT_FOUND' | 'SELF' };

export interface ConfirmInput {
  readonly request: ConfirmationRequest;
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  /** Chave da operação do núcleo, derivada do pagador e da chave do pedido. */
  readonly operationKey: string;
}

export interface StoredPayment {
  readonly id: string;
  readonly status: PixPaymentStatus;
  readonly rejectionReason: RejectionReason | null;
  readonly keyType: PixKeyType;
  readonly modality: PaymentModality;
  readonly amountCents: bigint;
  readonly createdAt: Date;
  readonly recipient: RecipientData | null;
}

export type ConfirmResult =
  | { readonly kind: 'RECORDED'; readonly payment: StoredPayment; readonly replayed: boolean }
  | { readonly kind: 'DENIED' | 'ARCHIVED' | 'NO_ACCOUNT' | 'CONFLICT' };

/** Porta de persistência. O workspace e o pagador são sempre os do acesso confirmado. */
export interface PixPaymentStore {
  /** Somente leitura: resolve a chave ativa do workspace e o destinatário, sem gravar nada. */
  /** Só o tipo e o valor canônico da chave contam; o BR Code (DEV-048) usa a mesma resolução, sem valor. */
  preview(workspaceId: string, payerId: string, request: Pick<PaymentRequest, 'keyType' | 'key'>): Promise<PreviewResult>;
  /**
   * Numa transação: pagador e workspace reconferidos; trava por pagador; repetição devolvida antes das regras;
   * chave travada (ponto de decisão diante de uma exclusão); transferência pelo PaymentExecution até um ponto de
   * salvamento; intenção `COMPLETED` ou `REJECTED` e auditoria.
   */
  confirm(access: WorkspaceAccess, input: ConfirmInput, correlationId: string): Promise<ConfirmResult>;
  find(workspaceId: string, payerId: string, paymentId: string): Promise<StoredPayment | null>;
  /** Intenções do pagador, da mais recente para a mais antiga (desempate pelo id), estritamente depois de `after`. */
  history(workspaceId: string, payerId: string, limit: number, after: HistoryPosition | null, status: PixPaymentStatus | null, period: CalendarPeriod): Promise<readonly StoredPayment[]>;
}

export interface PreviewView {
  readonly keyType: PixKeyType;
  readonly keyRef: string;
  readonly amount: string;
  readonly currency: 'BRL';
  readonly recipient: Recipient;
}

export interface PaymentView {
  readonly paymentId: string;
  readonly status: PixPaymentStatus;
  readonly rejectionReason: RejectionReason | null;
  readonly modality: PaymentModality;
  readonly keyType: PixKeyType;
  readonly amount: string;
  readonly currency: 'BRL';
  readonly recipient: Recipient | null;
  readonly createdAt: string;
}

export type PixPaymentErrorCode = 'NOT_FOUND' | 'KEY_NOT_FOUND' | 'SELF_TRANSFER' | 'ACCOUNT_BLOCKED' | 'ACCESS_LOST' | 'WORKSPACE_ARCHIVED' | 'IDEMPOTENCY_CONFLICT';

export class PixPaymentError extends Error {
  constructor(readonly code: PixPaymentErrorCode) {
    super(`Pagamento recusado: ${code}.`);
    this.name = 'PixPaymentError';
  }
}

/** Variantes educacionais, ativas só pela configuração da turma (catálogo em src/education). */
const KEY_PAYMENT_VARIANT = 'd-74c8226022445c5f';
const CODE_PAYMENT_VARIANT = 'd-7b8017ebf8b60cc1';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function view(payment: StoredPayment): PaymentView {
  return Object.freeze({
    paymentId: payment.id,
    status: payment.status,
    rejectionReason: payment.rejectionReason,
    modality: payment.modality,
    keyType: payment.keyType,
    amount: formatAmount(payment.amountCents),
    currency: 'BRL',
    recipient: payment.recipient === null ? null : presentRecipient(payment.recipient),
    createdAt: payment.createdAt.toISOString(),
  });
}

/**
 * Pedido de confirmação na forma da transação do PIX por chave. Um BR Code é interpretado de novo (o codec é puro e a
 * resolução acontece na transação, L10); formato de chave sem tipo no FinBank é o mesmo 404 da interpretação.
 */
function confirmationOf(confirmation: ReturnType<typeof parsePaymentConfirmation>): { request: ConfirmationRequest; codeAmountCents: bigint | null } {
  if (confirmation.form === 'KEY') {
    return { request: confirmation.request, codeAmountCents: null };
  }
  const { modality, payload, amountCents, keyRef } = confirmation.request;
  const decoded = decodeStaticBrCode(payload);
  if (decoded.keyType === null) {
    throw new PixPaymentError('KEY_NOT_FOUND');
  }
  return { request: { keyType: decoded.keyType, key: decoded.key, amountCents, keyRef, modality }, codeAmountCents: decoded.amountCents };
}

/** Chave como veio no corpo já validado, sem os espaços das pontas. */
function enteredKey<T extends PaymentRequest>(request: T, body: unknown): T {
  const raw = (body as Readonly<Record<string, unknown>>)['key'];
  return typeof raw === 'string' ? { ...request, key: raw.trim() } : request;
}

export class PixPaymentService {
  constructor(
    private readonly store: PixPaymentStore,
    private readonly defects: DefectSwitch,
  ) {}

  private async variant(workspaceId: string, operation: 'PIX_PAYMENT_PREVIEW' | 'PIX_PAYMENT_CONFIRM'): Promise<boolean> {
    return this.defects.isActive({ workspaceId }, operation, KEY_PAYMENT_VARIANT);
  }

  /** Pedido efetivo da confirmação; as variantes só valem pela configuração da turma. */
  private async requestOf(workspaceId: string, confirmation: ReturnType<typeof parsePaymentConfirmation>, body: unknown): Promise<ConfirmationRequest> {
    if (confirmation.form === 'KEY' && (await this.variant(workspaceId, 'PIX_PAYMENT_CONFIRM'))) {
      return enteredKey(confirmation.request, body);
    }
    const { request, codeAmountCents } = confirmationOf(confirmation);
    if (codeAmountCents !== null && (await this.defects.isActive({ workspaceId }, 'PIX_PAYMENT_CONFIRM', CODE_PAYMENT_VARIANT))) {
      return { ...request, amountCents: codeAmountCents };
    }
    return request;
  }

  async preview(access: WorkspaceAccess, body: unknown): Promise<PreviewView> {
    const parsed = parsePreviewRequest(body);
    const request = (await this.variant(access.workspaceId, 'PIX_PAYMENT_PREVIEW')) ? enteredKey(parsed, body) : parsed;
    const result = await this.store.preview(access.workspaceId, access.identityId, request);
    switch (result.kind) {
      case 'RESOLVED':
        return Object.freeze({ keyType: request.keyType, keyRef: result.keyRef, amount: formatAmount(request.amountCents), currency: 'BRL', recipient: presentRecipient(result.recipient) });
      case 'NO_ACCOUNT':
        throw new PixPaymentError('NOT_FOUND');
      case 'PAYER_BLOCKED':
        throw new PixPaymentError('ACCOUNT_BLOCKED');
      case 'NOT_FOUND':
        throw new PixPaymentError('KEY_NOT_FOUND');
      case 'SELF':
        throw new PixPaymentError('SELF_TRANSFER');
    }
  }

  async confirm(access: WorkspaceAccess, rawKey: unknown, body: unknown, correlationId: string): Promise<{ payment: PaymentView; replayed: boolean }> {
    const idempotencyKey = parsePaymentIdempotencyKey(rawKey);
    const confirmation = parsePaymentConfirmation(body);
    const request = await this.requestOf(access.workspaceId, confirmation, body);
    const result = await this.store.confirm(
      access,
      { request, idempotencyKey, fingerprint: paymentFingerprint(request), operationKey: paymentOperationKey(access.identityId, idempotencyKey) },
      correlationId,
    );
    switch (result.kind) {
      case 'RECORDED':
        return { payment: view(result.payment), replayed: result.replayed };
      case 'DENIED':
        throw new PixPaymentError('ACCESS_LOST');
      case 'ARCHIVED':
        throw new PixPaymentError('WORKSPACE_ARCHIVED');
      case 'NO_ACCOUNT':
        throw new PixPaymentError('NOT_FOUND');
      case 'CONFLICT':
        throw new PixPaymentError('IDEMPOTENCY_CONFLICT');
    }
  }

  /** Histórico do próprio pagador (HIST-001 a 006): concluídas e recusadas, com filtros e cursor. */
  async history(access: WorkspaceAccess, query: Readonly<Record<string, unknown>>): Promise<{ items: readonly PaymentView[]; nextCursor: string | null }> {
    const { limit, after, status, period } = parseHistoryQuery(query);
    // Um a mais revela se há continuação.
    const rows = await this.store.history(access.workspaceId, access.identityId, limit + 1, after, status, period);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return Object.freeze({
      items: page.map(view),
      nextCursor: rows.length > limit && last !== undefined ? encodeHistoryCursor({ createdAt: last.createdAt, paymentId: last.id }) : null,
    });
  }

  async find(access: WorkspaceAccess, rawPaymentId: unknown): Promise<PaymentView> {
    if (typeof rawPaymentId !== 'string' || !UUID.test(rawPaymentId)) {
      throw new PixPaymentError('NOT_FOUND');
    }
    const payment = await this.store.find(access.workspaceId, access.identityId, rawPaymentId);
    if (payment === null) {
      throw new PixPaymentError('NOT_FOUND');
    }
    return view(payment);
  }
}
