// Autorização de recorrência mensal (DEV-054): pedido do recebedor, termos, decisões e estados.
// Puro: sem relógio real, persistência ou HTTP. A data simulada vigente chega como argumento.
import { createHash } from 'node:crypto';
import { normalizeKeyInput, PIX_KEY_TYPES, type PixKeyType } from '../../pix-key/domain/pix-key.js';
import { parseAmount } from '../../pix-payment/domain/pix-payment.js';
import { type BusinessDate, InvalidBusinessDateError, parseBusinessDate } from '../../simulation-clock/domain/business-date.js';

export const AUTHORIZATION_STATUSES = ['PENDING', 'ACTIVE', 'REJECTED', 'CANCELLED', 'EXPIRED'] as const;
export type AuthorizationStatus = (typeof AUTHORIZATION_STATUSES)[number];

/** Partes da autorização, do ponto de vista de quem consulta ou decide. */
export const AUTHORIZATION_ROLES = ['RECEIVER', 'PAYER'] as const;
export type AuthorizationRole = (typeof AUTHORIZATION_ROLES)[number];

/** Quem levou ao estado atual; `SYSTEM` só na expiração pela data simulada. */
export const AUTHORIZATION_ACTORS = ['RECEIVER', 'PAYER', 'SYSTEM'] as const;
export type AuthorizationActor = (typeof AUTHORIZATION_ACTORS)[number];

/** Só mensal no MVP (N2). */
export const AUTHORIZATION_FREQUENCY = 'MONTHLY';

export const DESCRIPTION_MAX_LENGTH = 140;
export const LIST_DEFAULT_LIMIT = 20;
export const LIST_MAX_LIMIT = 100;

/** Campos recusados pelo formato (400), sem valores. */
export class InvalidAuthorizationRequestError extends Error {
  constructor(readonly fields: readonly string[]) {
    super(`Pedido de autorização inválido: ${fields.join(', ')}.`);
    this.name = 'InvalidAuthorizationRequestError';
  }
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Caracteres de controle (C0, DEL e C1) e separadores de linha não entram na descrição.
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;

function isPlainObject(body: unknown): body is Record<string, unknown> {
  return typeof body === 'object' && body !== null && !Array.isArray(body) && Object.getPrototypeOf(body) === Object.prototype;
}

function date(raw: unknown): BusinessDate | null {
  if (typeof raw !== 'string') {
    return null;
  }
  try {
    return parseBusinessDate(raw);
  } catch (error) {
    if (error instanceof InvalidBusinessDateError) {
      return null;
    }
    throw error;
  }
}

export function parseAuthorizationIdempotencyKey(raw: unknown): string {
  if (typeof raw !== 'string' || !IDEMPOTENCY_KEY.test(raw)) {
    throw new InvalidAuthorizationRequestError(['Idempotency-Key']);
  }
  return raw;
}

export function isAuthorizationId(raw: unknown): raw is string {
  return typeof raw === 'string' && UUID.test(raw);
}

/** Pedido do recebedor, já normalizado: chave canônica, centavos e datas validadas. */
export interface AuthorizationRequest {
  readonly payerKeyType: PixKeyType;
  readonly payerKey: string;
  readonly description: string;
  readonly defaultAmountCents: bigint;
  readonly suggestedLimitCents: bigint;
  readonly dueDay: number;
  readonly startDate: BusinessDate;
  readonly endDate: BusinessDate | null;
}

const REQUIRED = ['defaultAmount', 'description', 'dueDay', 'payerKey', 'payerKeyType', 'startDate', 'suggestedLimit'];

/**
 * Corpo da solicitação: exatamente os campos do contrato (`endDate` opcional; ausente ou null = sem data final).
 * Sem coerção: valores em texto decimal com duas casas, dia como inteiro JSON, datas `YYYY-MM-DD`. Periodicidade não é
 * campo: é sempre mensal.
 */
export function parseAuthorizationRequest(body: unknown): AuthorizationRequest {
  if (!isPlainObject(body)) {
    throw new InvalidAuthorizationRequestError([...REQUIRED]);
  }
  const wrong: string[] = [];
  const payerKeyType = PIX_KEY_TYPES.find((known) => known === body['payerKeyType']);
  if (payerKeyType === undefined) {
    wrong.push('payerKeyType');
  }
  const payerKey = payerKeyType === undefined ? null : normalizeKeyInput(payerKeyType, body['payerKey']);
  if (payerKey === null) {
    wrong.push('payerKey');
  }
  const rawDescription = body['description'];
  const description = typeof rawDescription === 'string' ? rawDescription.trim() : '';
  const length = [...description].length;
  if (length < 1 || length > DESCRIPTION_MAX_LENGTH || CONTROL.test(description)) {
    wrong.push('description');
  }
  const defaultAmountCents = parseAmount(body['defaultAmount']);
  if (defaultAmountCents === null) {
    wrong.push('defaultAmount');
  }
  const suggestedLimitCents = parseAmount(body['suggestedLimit']);
  if (suggestedLimitCents === null) {
    wrong.push('suggestedLimit');
  }
  const dueDay = body['dueDay'];
  if (typeof dueDay !== 'number' || !Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31) {
    wrong.push('dueDay');
  }
  const startDate = date(body['startDate']);
  if (startDate === null) {
    wrong.push('startDate');
  }
  const rawEnd = body['endDate'];
  const endDate = rawEnd === undefined || rawEnd === null ? null : date(rawEnd);
  if (rawEnd !== undefined && rawEnd !== null && endDate === null) {
    wrong.push('endDate');
  }
  if (wrong.length > 0) {
    throw new InvalidAuthorizationRequestError(wrong.sort());
  }
  if (Object.keys(body).some((key) => !REQUIRED.includes(key) && key !== 'endDate')) {
    throw new InvalidAuthorizationRequestError([]);
  }
  return Object.freeze({
    payerKeyType: payerKeyType as PixKeyType,
    payerKey: payerKey as string,
    description,
    defaultAmountCents: defaultAmountCents as bigint,
    suggestedLimitCents: suggestedLimitCents as bigint,
    dueDay: dueDay as number,
    startDate: startDate as BusinessDate,
    endDate,
  });
}

/**
 * Termos recusados pelas regras (422), conferidos com a data simulada vigente: valor padrão acima do limite sugerido,
 * data inicial anterior à data vigente, data final anterior à inicial. Lista vazia: termos aceitos.
 */
export function termsViolations(request: AuthorizationRequest, today: BusinessDate): readonly string[] {
  const fields: string[] = [];
  if (request.defaultAmountCents > request.suggestedLimitCents) {
    fields.push('suggestedLimit');
  }
  if (request.startDate < today) {
    fields.push('startDate');
  }
  if (request.endDate !== null && request.endDate < request.startDate) {
    fields.push('endDate');
  }
  return fields;
}

/** Impressão digital da solicitação: a mesma chave de idempotência com outro conteúdo é conflito. */
export function authorizationFingerprint(request: AuthorizationRequest): string {
  const content = [
    'pix-automatic-authorization', request.payerKeyType, request.payerKey, request.description, request.defaultAmountCents.toString(10),
    request.suggestedLimitCents.toString(10), String(request.dueDay), request.startDate, request.endDate ?? '',
  ].join('|');
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/** Aprovação: exatamente `approvedLimit`, em texto decimal com duas casas. */
export function parseApproval(body: unknown): { approvedLimitCents: bigint } {
  if (!isPlainObject(body)) {
    throw new InvalidAuthorizationRequestError(['approvedLimit']);
  }
  const approvedLimitCents = parseAmount(body['approvedLimit']);
  if (approvedLimitCents === null) {
    throw new InvalidAuthorizationRequestError(['approvedLimit']);
  }
  if (Object.keys(body).join(',') !== 'approvedLimit') {
    throw new InvalidAuthorizationRequestError([]);
  }
  return { approvedLimitCents };
}

/** Rejeição e cancelamento não levam dados: corpo ausente ou objeto vazio. */
export function parseEmptyDecision(body: unknown): void {
  if (body === undefined || (isPlainObject(body) && Object.keys(body).length === 0)) {
    return;
  }
  throw new InvalidAuthorizationRequestError([]);
}

export type AuthorizationAction = 'APPROVE' | 'REJECT' | 'CANCEL';

const TARGET: Record<AuthorizationAction, AuthorizationStatus> = { APPROVE: 'ACTIVE', REJECT: 'REJECTED', CANCEL: 'CANCELLED' };

/** Estado da autorização no ponto da decisão, lido na transação. */
export interface DecisionSnapshot {
  readonly status: AuthorizationStatus;
  readonly statusChangedBy: AuthorizationActor | null;
  readonly defaultAmountCents: bigint;
  readonly suggestedLimitCents: bigint;
  readonly approvedLimitCents: bigint | null;
  readonly startDate: BusinessDate;
  /** Parte de quem decide. */
  readonly party: AuthorizationRole;
  readonly payerAccountActive: boolean;
  readonly today: BusinessDate;
}

export type Decision =
  | { readonly kind: 'APPLY'; readonly status: AuthorizationStatus; readonly approvedLimitCents: bigint | null; readonly actor: AuthorizationRole }
  | { readonly kind: 'REPLAY' }
  | { readonly kind: 'FORBIDDEN' | 'INVALID_TRANSITION' | 'LIMIT_OUT_OF_RANGE' | 'ACCOUNT_BLOCKED' };

/** Origens permitidas de cada ação, por parte (baseline 04 §6, §7 e §21; D37). */
function allowedFrom(action: AuthorizationAction, party: AuthorizationRole): readonly AuthorizationStatus[] {
  if (action === 'CANCEL') {
    return party === 'RECEIVER' ? ['PENDING', 'ACTIVE'] : ['ACTIVE'];
  }
  return ['PENDING'];
}

/**
 * Decide uma ação sobre a autorização:
 * - aprovar e rejeitar são só do pagador (o recebedor recebe FORBIDDEN);
 * - repetir a mesma transição já aplicada pela mesma parte (e, na aprovação, com o mesmo limite) é REPLAY, sem nova
 *   transição;
 * - origem não permitida, inclusive estados terminais, é INVALID_TRANSITION;
 * - na aprovação, a conta do pagador precisa estar ativa e o limite fica entre o valor padrão e o limite sugerido (D41);
 *   depois da data inicial, a solicitação já expirou (D37) e não é aprovada.
 */
export function decide(action: AuthorizationAction, snapshot: DecisionSnapshot, approvedLimitCents: bigint | null = null): Decision {
  const { party } = snapshot;
  if (action !== 'CANCEL' && party !== 'PAYER') {
    return { kind: 'FORBIDDEN' };
  }
  const target = TARGET[action];
  if (snapshot.status === target && snapshot.statusChangedBy === party && (action !== 'APPROVE' || snapshot.approvedLimitCents === approvedLimitCents)) {
    return { kind: 'REPLAY' };
  }
  if (!allowedFrom(action, party).includes(snapshot.status)) {
    return { kind: 'INVALID_TRANSITION' };
  }
  if (action !== 'APPROVE') {
    return { kind: 'APPLY', status: target, approvedLimitCents: snapshot.approvedLimitCents, actor: party };
  }
  if (snapshot.today > snapshot.startDate) {
    return { kind: 'INVALID_TRANSITION' };
  }
  if (!snapshot.payerAccountActive) {
    return { kind: 'ACCOUNT_BLOCKED' };
  }
  if (approvedLimitCents === null || approvedLimitCents < snapshot.defaultAmountCents || approvedLimitCents > snapshot.suggestedLimitCents) {
    return { kind: 'LIMIT_OUT_OF_RANGE' };
  }
  return { kind: 'APPLY', status: 'ACTIVE', approvedLimitCents, actor: 'PAYER' };
}

/**
 * Expiração pela data simulada (D37, D42): PENDING depois da data inicial; ACTIVE depois da data final, se houver.
 * Estritamente depois: na própria data ainda vale. Terminais não mudam.
 */
export function expiresOn(today: BusinessDate, authorization: { status: AuthorizationStatus; startDate: BusinessDate; endDate: BusinessDate | null }): boolean {
  if (authorization.status === 'PENDING') {
    return today > authorization.startDate;
  }
  if (authorization.status === 'ACTIVE') {
    return authorization.endDate !== null && today > authorization.endDate;
  }
  return false;
}

/** Posição de continuação da lista: a última autorização já entregue. */
export interface ListPosition {
  readonly createdAt: Date;
  readonly authorizationId: string;
}

export interface ListQuery {
  readonly role: AuthorizationRole | null;
  readonly status: AuthorizationStatus | null;
  readonly limit: number;
  readonly after: ListPosition | null;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function encodeListCursor(position: ListPosition): string {
  return Buffer.from(`${position.createdAt.toISOString()}|${position.authorizationId}`, 'utf8').toString('base64url');
}

function decodeListCursor(raw: string): ListPosition | null {
  const [at, id, ...rest] = Buffer.from(raw, 'base64url').toString('utf8').split('|');
  if (rest.length > 0 || at === undefined || id === undefined || !ISO.test(at) || !UUID.test(id)) {
    return null;
  }
  const createdAt = new Date(at);
  return Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== at ? null : { createdAt, authorizationId: id };
}

/** Filtros da lista: `role`, `status`, `limit` e `cursor`, todos opcionais; qualquer outro parâmetro é 400. */
export function parseListQuery(query: Readonly<Record<string, unknown>>): ListQuery {
  const wrong: string[] = [];
  const known = ['cursor', 'limit', 'role', 'status'];
  if (Object.keys(query).some((key) => !known.includes(key))) {
    throw new InvalidAuthorizationRequestError([]);
  }
  const role = query['role'] === undefined ? null : (AUTHORIZATION_ROLES.find((r) => r === query['role']) ?? undefined);
  if (role === undefined) {
    wrong.push('role');
  }
  const status = query['status'] === undefined ? null : (AUTHORIZATION_STATUSES.find((s) => s === query['status']) ?? undefined);
  if (status === undefined) {
    wrong.push('status');
  }
  const rawLimit = query['limit'];
  const limit = rawLimit === undefined ? LIST_DEFAULT_LIMIT : typeof rawLimit === 'string' && /^[1-9][0-9]{0,2}$/.test(rawLimit) ? Number(rawLimit) : 0;
  if (limit < 1 || limit > LIST_MAX_LIMIT) {
    wrong.push('limit');
  }
  const rawCursor = query['cursor'];
  const after = rawCursor === undefined ? null : typeof rawCursor === 'string' && rawCursor.length <= 200 ? decodeListCursor(rawCursor) : null;
  if (rawCursor !== undefined && after === null) {
    wrong.push('cursor');
  }
  if (wrong.length > 0) {
    throw new InvalidAuthorizationRequestError(wrong.sort());
  }
  return { role: role ?? null, status: status ?? null, limit, after };
}
