// PIX por chave: pedido de prévia e de confirmação, valor, apresentação do destinatário e identidade da intenção.
// O dinheiro vem como texto decimal com duas casas e vira centavos inteiros, sem arredondar.
import { createHash } from 'node:crypto';
import { normalizeKeyInput, PIX_KEY_TYPES, type PixKeyType } from '../../pix-key/domain/pix-key.js';
import { type CalendarPeriod, InvalidPeriodError, parseCalendarPeriod } from '../../simulation-clock/domain/calendar-period.js';

export type { CalendarPeriod };

export const PIX_PAYMENT_STATUSES = ['COMPLETED', 'REJECTED'] as const;

/** Origem funcional do pagamento (baseline 02 §42). Só classifica a operação; nunca autoriza nem muda regra. */
export const PAYMENT_MODALITIES = ['PIX_KEY', 'PIX_COPY_PASTE', 'PIX_QR_STATIC'] as const;
export type PaymentModality = (typeof PAYMENT_MODALITIES)[number];
/** Modalidades do pagamento por BR Code, declaradas pela tela de origem. */
export const CODE_MODALITIES = ['PIX_COPY_PASTE', 'PIX_QR_STATIC'] as const;
export type CodeModality = (typeof CODE_MODALITIES)[number];
export type PixPaymentStatus = (typeof PIX_PAYMENT_STATUSES)[number];

/** Motivos de recusa persistidos: resultado financeiro, nunca falha técnica. */
export const REJECTION_REASONS = ['RECIPIENT_CHANGED', 'SELF_TRANSFER', 'RECIPIENT_UNAVAILABLE', 'PAYER_ACCOUNT_BLOCKED', 'INSUFFICIENT_FUNDS', 'INTEGRITY_HOLD'] as const;
export type RejectionReason = (typeof REJECTION_REASONS)[number];

/** Campos recusados pelo formato (400), sem valores. */
export class InvalidPixPaymentRequestError extends Error {
  constructor(readonly fields: readonly string[]) {
    super(`Pedido de pagamento inválido: ${fields.join(', ')}.`);
    this.name = 'InvalidPixPaymentRequestError';
  }
}

const AMOUNT = /^([0-9]{1,13})\.([0-9]{2})$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Reais com exatamente duas casas para centavos; null fora do formato ou não positivo. */
export function parseAmount(raw: unknown): bigint | null {
  const match = typeof raw === 'string' ? AMOUNT.exec(raw) : null;
  if (match === null) {
    return null;
  }
  const cents = BigInt(match[1] ?? '0') * 100n + BigInt(match[2] ?? '0');
  return cents > 0n ? cents : null;
}

/** Centavos para o texto decimal da API (ex.: 15000n → "150.00"). */
export function formatAmount(cents: bigint): string {
  return `${(cents / 100n).toString(10)}.${(cents % 100n).toString(10).padStart(2, '0')}`;
}

export function parsePaymentIdempotencyKey(raw: unknown): string {
  if (typeof raw !== 'string' || !IDEMPOTENCY_KEY.test(raw)) {
    throw new InvalidPixPaymentRequestError(['Idempotency-Key']);
  }
  return raw;
}

export interface PaymentRequest {
  readonly keyType: PixKeyType;
  /** Forma canônica da chave, a mesma do cadastro. */
  readonly key: string;
  readonly amountCents: bigint;
}

export interface ConfirmationRequest extends PaymentRequest {
  /** Registro da chave apresentado na prévia (L9). */
  readonly keyRef: string;
  readonly modality: PaymentModality;
}

/** Confirmação a partir de um BR Code: o payload é interpretado de novo pela aplicação; o valor é sempre do pagador (N9). */
export interface CodeConfirmationRequest {
  readonly modality: CodeModality;
  readonly payload: string;
  readonly amountCents: bigint;
  readonly keyRef: string;
}

export type PaymentConfirmation = { readonly form: 'KEY'; readonly request: ConfirmationRequest } | { readonly form: 'CODE'; readonly request: CodeConfirmationRequest };

function parse(body: unknown, withRef: boolean): ConfirmationRequest | PaymentRequest {
  const expected = withRef ? ['amount', 'key', 'keyRef', 'keyType'] : ['amount', 'key', 'keyType'];
  if (typeof body !== 'object' || body === null || Array.isArray(body) || Object.getPrototypeOf(body) !== Object.prototype) {
    throw new InvalidPixPaymentRequestError(expected);
  }
  const record = body as Record<string, unknown>;
  const wrong: string[] = [];
  const keyType = PIX_KEY_TYPES.find((known) => known === record['keyType']);
  if (keyType === undefined) {
    wrong.push('keyType');
  }
  const key = keyType === undefined ? null : normalizeKeyInput(keyType, record['key']);
  if (key === null) {
    wrong.push('key');
  }
  const amountCents = parseAmount(record['amount']);
  if (amountCents === null) {
    wrong.push('amount');
  }
  const keyRef = record['keyRef'];
  if (withRef && (typeof keyRef !== 'string' || !UUID.test(keyRef))) {
    wrong.push('keyRef');
  }
  if (wrong.length > 0) {
    throw new InvalidPixPaymentRequestError(wrong.sort());
  }
  if (Object.keys(record).sort().join(',') !== expected.join(',')) {
    throw new InvalidPixPaymentRequestError([]);
  }
  const request = { keyType: keyType as PixKeyType, key: key as string, amountCents: amountCents as bigint };
  return withRef ? { ...request, keyRef: keyRef as string, modality: 'PIX_KEY' } : request;
}

/** Corpo do pagamento por BR Code: exatamente `modality`, `payload`, `amount` e `keyRef`. Sem coerção. */
function parseCode(record: Record<string, unknown>): CodeConfirmationRequest {
  const expected = ['amount', 'keyRef', 'modality', 'payload'];
  const wrong: string[] = [];
  const modality = CODE_MODALITIES.find((known) => known === record['modality']);
  if (modality === undefined) {
    wrong.push('modality');
  }
  const payload = record['payload'];
  if (typeof payload !== 'string') {
    wrong.push('payload');
  }
  const amountCents = parseAmount(record['amount']);
  if (amountCents === null) {
    wrong.push('amount');
  }
  const keyRef = record['keyRef'];
  if (typeof keyRef !== 'string' || !UUID.test(keyRef)) {
    wrong.push('keyRef');
  }
  if (wrong.length > 0) {
    throw new InvalidPixPaymentRequestError(wrong.sort());
  }
  if (Object.keys(record).sort().join(',') !== expected.join(',')) {
    throw new InvalidPixPaymentRequestError([]);
  }
  return { modality: modality as CodeModality, payload: payload as string, amountCents: amountCents as bigint, keyRef: keyRef as string };
}

/**
 * Confirmação em um dos dois formatos: por chave (`keyType`, `key`, `amount`, `keyRef`; modalidade `PIX_KEY`) ou por
 * BR Code (`modality`, `payload`, `amount`, `keyRef`). A presença de `modality` ou `payload` escolhe o formato.
 */
export function parsePaymentConfirmation(body: unknown): PaymentConfirmation {
  const isRecord = typeof body === 'object' && body !== null && !Array.isArray(body) && Object.getPrototypeOf(body) === Object.prototype;
  if (isRecord && (Object.hasOwn(body, 'modality') || Object.hasOwn(body, 'payload'))) {
    return { form: 'CODE', request: parseCode(body as Record<string, unknown>) };
  }
  return { form: 'KEY', request: parseConfirmationRequest(body) };
}

export function parsePreviewRequest(body: unknown): PaymentRequest {
  return parse(body, false);
}

export function parseConfirmationRequest(body: unknown): ConfirmationRequest {
  return parse(body, true) as ConfirmationRequest;
}

/**
 * Impressão digital da intenção: a mesma chave de idempotência com outro conteúdo é conflito. Para `PIX_KEY`, o formato
 * da DEV-040 (as intenções já gravadas continuam repetíveis); nas outras modalidades, a modalidade entra no conteúdo.
 * O payload do BR Code nunca entra: conta só o que foi resolvido (§29).
 */
export function paymentFingerprint(request: ConfirmationRequest): string {
  const content = `${request.keyType}|${request.key}|${request.amountCents.toString(10)}|${request.keyRef}`;
  const tagged = request.modality === 'PIX_KEY' ? `pix-payment|${content}` : `pix-payment|${request.modality}|${content}`;
  return createHash('sha256').update(tagged, 'utf8').digest('hex');
}

/** Chave da operação do núcleo, derivada de tipo, ator e chave do pedido (ADR 011); o núcleo a torna única por workspace. */
export function paymentOperationKey(payerId: string, idempotencyKey: string): string {
  return createHash('sha256').update(`pix-payment|${payerId}|${idempotencyKey}`, 'utf8').digest('hex');
}

/** Dados do destinatário para apresentação; nunca e-mail, CPF ou telefone completos. */
export interface Recipient {
  readonly name: string;
  readonly document: string | null;
}

/** CPF com só os seis dígitos centrais visíveis: `***.982.247-**`. */
export function maskCpf(cpf: string): string {
  return /^\d{11}$/.test(cpf) ? `***.${cpf.slice(3, 6)}.${cpf.slice(6, 9)}-**` : '***.***.***-**';
}

/** E-mail com no máximo dois caracteres iniciais visíveis: `an***@example.test`. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  const local = at > 0 ? email.slice(0, at) : email;
  const domain = at > 0 ? email.slice(at + 1) : '';
  return `${local.slice(0, Math.min(2, Math.max(local.length - 1, 1)))}***@${domain}`;
}

/** Nome e CPF mascarado do cadastro aprovado; sem cadastro, o e-mail mascarado no lugar do nome e nenhum documento. */
export function presentRecipient(data: { name: string | null; cpf: string | null; email: string }): Recipient {
  if (data.name !== null && data.cpf !== null) {
    return Object.freeze({ name: data.name, document: maskCpf(data.cpf) });
  }
  return Object.freeze({ name: maskEmail(data.email), document: null });
}

export const HISTORY_DEFAULT_LIMIT = 20;
export const HISTORY_MAX_LIMIT = 100;

/** Posição de continuação do histórico: a última intenção já entregue. */
export interface HistoryPosition {
  readonly createdAt: Date;
  readonly paymentId: string;
}

export interface HistoryQuery {
  readonly limit: number;
  readonly after: HistoryPosition | null;
  readonly status: PixPaymentStatus | null;
  readonly period: CalendarPeriod;
}

const LIMIT = /^(0|[1-9][0-9]{0,2})$/;
// Opaco para o cliente: versão, instante em milissegundos e identificador da intenção.
const HISTORY_CURSOR = /^p1\.(0|[1-9][0-9]{0,15})\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const MAX_MILLIS = 8_640_000_000_000_000;

export function encodeHistoryCursor(position: HistoryPosition): string {
  return `p1.${position.createdAt.getTime()}.${position.paymentId}`;
}

export function decodeHistoryCursor(raw: string): HistoryPosition | null {
  const match = HISTORY_CURSOR.exec(raw);
  const millis = match === null ? NaN : Number(match[1]);
  if (match === null || !Number.isSafeInteger(millis) || millis > MAX_MILLIS) {
    return null;
  }
  return { createdAt: new Date(millis), paymentId: match[2] ?? '' };
}

/** `limit`, `cursor`, `status`, `from` e `to` estritos: sem coerção, repetição ou parâmetro desconhecido. */
export function parseHistoryQuery(query: Readonly<Record<string, unknown>>): HistoryQuery {
  if (Object.keys(query).some((name) => !['limit', 'cursor', 'status', 'from', 'to'].includes(name))) {
    throw new InvalidPixPaymentRequestError([]);
  }
  const wrong: string[] = [];
  let limit = HISTORY_DEFAULT_LIMIT;
  const rawLimit = query['limit'];
  if (rawLimit !== undefined) {
    const value = typeof rawLimit === 'string' && LIMIT.test(rawLimit) ? Number(rawLimit) : NaN;
    if (value >= 1 && value <= HISTORY_MAX_LIMIT) {
      limit = value;
    } else {
      wrong.push('limit');
    }
  }
  let after: HistoryPosition | null = null;
  const rawCursor = query['cursor'];
  if (rawCursor !== undefined) {
    after = typeof rawCursor === 'string' ? decodeHistoryCursor(rawCursor) : null;
    if (after === null) {
      wrong.push('cursor');
    }
  }
  const rawStatus = query['status'];
  const status = rawStatus === undefined ? null : (PIX_PAYMENT_STATUSES.find((known) => known === rawStatus) ?? null);
  if (rawStatus !== undefined && status === null) {
    wrong.push('status');
  }
  let period: CalendarPeriod = { from: null, to: null };
  try {
    period = parseCalendarPeriod(query);
  } catch (error) {
    if (!(error instanceof InvalidPeriodError)) {
      throw error;
    }
    wrong.push(...error.fields);
  }
  if (wrong.length > 0) {
    throw new InvalidPixPaymentRequestError(wrong.sort());
  }
  return Object.freeze({ limit, after, status, period });
}
