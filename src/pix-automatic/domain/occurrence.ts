// Ocorrências de PIX Automático por competência mensal (DEV-055): vencimento, competências a gerar, elegibilidade pela
// data simulada e ajuste de valor. Puro: sem relógio real, persistência ou HTTP.
import { parseAmount } from '../../pix-payment/domain/pix-payment.js';
import { type BusinessDate, MAX_BUSINESS_DATE, parseBusinessDate } from '../../simulation-clock/domain/business-date.js';
import { type AuthorizationRole, InvalidAuthorizationRequestError, LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT } from './authorization.js';

/** Estados da ocorrência (N4). Esta DEV usa só `SCHEDULED`, `DUE` e `CANCELLED`; os demais são das DEVs seguintes. */
export const OCCURRENCE_STATUSES = ['SCHEDULED', 'DUE', 'PROCESSING', 'COMPLETED', 'REJECTED', 'CANCELLED'] as const;
export type OccurrenceStatus = (typeof OCCURRENCE_STATUSES)[number];

/** Estados em que a ocorrência ainda não começou a ser processada: valor ajustável, cancelável com a autorização. */
export const OPEN_OCCURRENCE_STATUSES: readonly OccurrenceStatus[] = ['SCHEDULED', 'DUE'];

/** Competência `YYYY-MM`. */
export type Competence = string;

const COMPETENCE = /^(\d{4})-(\d{2})$/;
const LAST_COMPETENCE = MAX_BUSINESS_DATE.slice(0, 7);

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function parts(competence: Competence): [number, number] {
  const match = COMPETENCE.exec(competence);
  const year = Number(match?.[1]);
  const month = Number(match?.[2]);
  if (match === null || month < 1 || month > 12) {
    throw new RangeError('competência inválida');
  }
  return [year, month];
}

export function competenceOf(date: BusinessDate): Competence {
  return date.slice(0, 7);
}

export function nextCompetence(competence: Competence): Competence {
  const [year, month] = parts(competence);
  return month === 12 ? `${String(year + 1).padStart(4, '0')}-01` : `${String(year).padStart(4, '0')}-${String(month + 1).padStart(2, '0')}`;
}

/**
 * Vencimento da competência (baseline 04 §9): o dia original; no mês sem esse dia, o último dia do mês. O dia original
 * não muda: cada competência é calculada a partir dele.
 */
export function dueDateOf(competence: Competence, dueDay: number): BusinessDate {
  const [year, month] = parts(competence);
  const day = Math.min(dueDay, daysInMonth(year, month));
  return parseBusinessDate(`${competence}-${String(day).padStart(2, '0')}`);
}

/** Primeira competência (D45): a do primeiro vencimento igual ou posterior à data inicial. */
export function firstCompetence(startDate: BusinessDate, dueDay: number): Competence {
  const own = competenceOf(startDate);
  return dueDateOf(own, dueDay) >= startDate ? own : nextCompetence(own);
}

/** Elegibilidade pela data simulada (§11; D38): `DUE` a partir do vencimento, `SCHEDULED` antes dele. */
export function eligibilityOn(dueDate: BusinessDate, today: BusinessDate): 'SCHEDULED' | 'DUE' {
  return dueDate <= today ? 'DUE' : 'SCHEDULED';
}

export interface Schedule {
  readonly dueDay: number;
  readonly startDate: BusinessDate;
  readonly endDate: BusinessDate | null;
}

export interface PlannedOccurrence {
  readonly competence: Competence;
  readonly dueDate: BusinessDate;
  readonly status: 'SCHEDULED' | 'DUE';
}

/**
 * Competências a gerar (D44, D45), depois da última já gerada: todas com vencimento até a data simulada e mais a
 * primeira com vencimento futuro, nunca depois da data final nem da faixa do relógio. Se a última gerada já vence no
 * futuro, nada a gerar. Uma por competência, sem consolidar (§15).
 */
export function competencesToGenerate(schedule: Schedule, today: BusinessDate, lastGenerated: Competence | null): readonly PlannedOccurrence[] {
  if (lastGenerated !== null && dueDateOf(lastGenerated, schedule.dueDay) > today) {
    return [];
  }
  const planned: PlannedOccurrence[] = [];
  let competence = lastGenerated === null ? firstCompetence(schedule.startDate, schedule.dueDay) : nextCompetence(lastGenerated);
  while (competence <= LAST_COMPETENCE) {
    const dueDate = dueDateOf(competence, schedule.dueDay);
    if (schedule.endDate !== null && dueDate > schedule.endDate) {
      break;
    }
    planned.push(Object.freeze({ competence, dueDate, status: eligibilityOn(dueDate, today) }));
    if (dueDate > today) {
      break;
    }
    competence = nextCompetence(competence);
  }
  return planned;
}

function isPlainObject(body: unknown): body is Record<string, unknown> {
  return typeof body === 'object' && body !== null && !Array.isArray(body) && Object.getPrototypeOf(body) === Object.prototype;
}

/** Ajuste de valor: exatamente `amount`, em texto decimal com duas casas e positivo. */
export function parseAmountAdjustment(body: unknown): { amountCents: bigint } {
  if (!isPlainObject(body)) {
    throw new InvalidAuthorizationRequestError(['amount']);
  }
  const amountCents = parseAmount(body['amount']);
  if (amountCents === null) {
    throw new InvalidAuthorizationRequestError(['amount']);
  }
  if (Object.keys(body).join(',') !== 'amount') {
    throw new InvalidAuthorizationRequestError([]);
  }
  return { amountCents };
}

/** Estado da ocorrência no ponto do ajuste, lido na transação com a linha travada. */
export interface AdjustSnapshot {
  readonly status: OccurrenceStatus;
  readonly amountCents: bigint;
  readonly approvedLimitCents: bigint;
  /** Parte de quem ajusta. */
  readonly party: AuthorizationRole;
}

export type Adjustment =
  | { readonly kind: 'APPLY'; readonly amountCents: bigint }
  | { readonly kind: 'REPLAY' }
  | { readonly kind: 'FORBIDDEN' | 'INVALID_TRANSITION' | 'ABOVE_LIMIT' };

/**
 * Ajuste de valor (§10; N3, D41): só o recebedor, só antes do processamento (`SCHEDULED` ou `DUE`), até o limite
 * aprovado; pode ficar abaixo do valor padrão. O mesmo valor já gravado é REPLAY, sem nova mudança.
 */
export function adjust(snapshot: AdjustSnapshot, amountCents: bigint): Adjustment {
  if (snapshot.party !== 'RECEIVER') {
    return { kind: 'FORBIDDEN' };
  }
  if (!OPEN_OCCURRENCE_STATUSES.includes(snapshot.status)) {
    return { kind: 'INVALID_TRANSITION' };
  }
  if (amountCents === snapshot.amountCents) {
    return { kind: 'REPLAY' };
  }
  if (amountCents > snapshot.approvedLimitCents) {
    return { kind: 'ABOVE_LIMIT' };
  }
  return { kind: 'APPLY', amountCents };
}

/** Posição de continuação: a última ocorrência entregue, na ordem de vencimento decrescente. */
export interface OccurrencePosition {
  readonly dueDate: BusinessDate;
  readonly occurrenceId: string;
}

export interface OccurrenceListQuery {
  readonly status: OccurrenceStatus | null;
  readonly limit: number;
  readonly after: OccurrencePosition | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function encodeOccurrenceCursor(position: OccurrencePosition): string {
  return Buffer.from(`${position.dueDate}|${position.occurrenceId}`, 'utf8').toString('base64url');
}

function decodeOccurrenceCursor(raw: string): OccurrencePosition | null {
  const [due, id, ...rest] = Buffer.from(raw, 'base64url').toString('utf8').split('|');
  if (rest.length > 0 || due === undefined || id === undefined || !UUID.test(id)) {
    return null;
  }
  try {
    return { dueDate: parseBusinessDate(due), occurrenceId: id };
  } catch {
    return null;
  }
}

/** Filtros das listas de ocorrências: `status`, `limit` e `cursor`, opcionais; qualquer outro parâmetro é 400. */
export function parseOccurrenceListQuery(query: Readonly<Record<string, unknown>>): OccurrenceListQuery {
  if (Object.keys(query).some((key) => !['cursor', 'limit', 'status'].includes(key))) {
    throw new InvalidAuthorizationRequestError([]);
  }
  const wrong: string[] = [];
  const status = query['status'] === undefined ? null : (OCCURRENCE_STATUSES.find((s) => s === query['status']) ?? undefined);
  if (status === undefined) {
    wrong.push('status');
  }
  const rawLimit = query['limit'];
  const limit = rawLimit === undefined ? LIST_DEFAULT_LIMIT : typeof rawLimit === 'string' && /^[1-9][0-9]{0,2}$/.test(rawLimit) ? Number(rawLimit) : 0;
  if (limit < 1 || limit > LIST_MAX_LIMIT) {
    wrong.push('limit');
  }
  const rawCursor = query['cursor'];
  const after = rawCursor === undefined ? null : typeof rawCursor === 'string' && rawCursor.length <= 200 ? decodeOccurrenceCursor(rawCursor) : null;
  if (rawCursor !== undefined && after === null) {
    wrong.push('cursor');
  }
  if (wrong.length > 0) {
    throw new InvalidAuthorizationRequestError(wrong.sort());
  }
  return { status: status ?? null, limit, after };
}
