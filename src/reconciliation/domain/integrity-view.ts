// Apresentação da investigação (DEV-044): valores em texto decimal com sinal, consultas paginadas por cursor e erros tipados.
// Puro. Só identificadores e valores; nenhum dado pessoal.
import type { DivergenceType, HoldScope } from './integrity-hold.js';
import type { Divergence } from './reconciliation.js';

export const INTEGRITY_ERROR_CODES = [
  'INVALID_INPUT',
  'INVALID_JUSTIFICATION',
  'WORKSPACE_NOT_FOUND',
  'NOT_FOUND',
  'ACCESS_LOST',
  'HOLD_NOT_FOUND',
  'SCOPE_DIVERGENT',
  'WORKSPACE_ARCHIVED',
  'INTEGRITY_FAILED',
] as const;

export type IntegrityErrorCode = (typeof INTEGRITY_ERROR_CODES)[number];

const MESSAGES: Record<IntegrityErrorCode, string> = {
  INVALID_INPUT: 'Entrada inválida',
  INVALID_JUSTIFICATION: 'Justificativa inválida: de 10 a 200 caracteres, sem caracteres de controle',
  WORKSPACE_NOT_FOUND: 'Workspace não encontrado',
  NOT_FOUND: 'Recurso não encontrado',
  ACCESS_LOST: 'Acesso ao workspace não confirmado',
  HOLD_NOT_FOUND: 'Nenhum bloqueio de integridade ativo para o escopo informado',
  SCOPE_DIVERGENT: 'A nova reconciliação ainda mostra divergência no escopo; o bloqueio foi mantido',
  WORKSPACE_ARCHIVED: 'Workspace arquivado não aceita a operação',
  INTEGRITY_FAILED: 'Falha ao reconciliar ou registrar o bloqueio',
};

const SAFE_TECHNICAL_CODE = /^[A-Za-z0-9_]{2,40}$/;

/** Mensagens fixas por código, sem valores recebidos. */
export class IntegrityError extends Error {
  readonly code: IntegrityErrorCode;
  readonly technicalCode: string | undefined;

  constructor(code: IntegrityErrorCode, details: { technicalCode?: string; cause?: unknown } = {}) {
    super(`${MESSAGES[code]}.`, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = 'IntegrityError';
    this.code = code;
    this.technicalCode =
      details.technicalCode !== undefined && SAFE_TECHNICAL_CODE.test(details.technicalCode) ? details.technicalCode : undefined;
  }
}

/** Parâmetros de consulta recusados (400), sem valores. */
export class InvalidIntegrityQueryError extends Error {
  constructor(readonly fields: readonly string[]) {
    super(`Consulta inválida${fields.length > 0 ? `: ${fields.join(', ')}` : ''}.`);
    this.name = 'InvalidIntegrityQueryError';
  }
}

/** Reais com duas casas e sinal quando negativo, a partir de centavos inteiros, sem arredondar. */
export function formatSignedAmount(cents: bigint): string {
  const negative = cents < 0n;
  const absolute = negative ? -cents : cents;
  return `${negative ? '-' : ''}${(absolute / 100n).toString(10)}.${(absolute % 100n).toString(10).padStart(2, '0')}`;
}

export type DivergenceView =
  | {
      readonly type: 'BALANCE_MISMATCH';
      readonly accountId: string;
      readonly customerId: string | null;
      readonly recorded: string;
      readonly ledger: string;
      readonly difference: string;
    }
  | {
      readonly type: 'UNBALANCED_OPERATION';
      readonly operationId: string;
      readonly entryCount: number;
      readonly sum: string;
      readonly accounts: readonly { readonly accountId: string; readonly customerId: string | null }[];
    }
  | { readonly type: 'WORKSPACE_TOTAL_NONZERO'; readonly total: string };

/** `customers` liga conta a cliente; contas técnicas ficam com null. */
export function toDivergenceView(divergence: Divergence, customers: ReadonlyMap<string, string>): DivergenceView {
  switch (divergence.type) {
    case 'BALANCE_MISMATCH':
      return Object.freeze({
        type: divergence.type,
        accountId: divergence.accountId,
        customerId: customers.get(divergence.accountId) ?? null,
        recorded: formatSignedAmount(divergence.recordedCents),
        ledger: formatSignedAmount(divergence.ledgerCents),
        difference: formatSignedAmount(divergence.recordedCents - divergence.ledgerCents),
      });
    case 'UNBALANCED_OPERATION':
      return Object.freeze({
        type: divergence.type,
        operationId: divergence.operationId,
        entryCount: divergence.entryCount,
        sum: formatSignedAmount(divergence.sumCents),
        accounts: Object.freeze(divergence.accountIds.map((accountId) => Object.freeze({ accountId, customerId: customers.get(accountId) ?? null }))),
      });
    case 'WORKSPACE_TOTAL_NONZERO':
      return Object.freeze({ type: divergence.type, total: formatSignedAmount(divergence.totalCents) });
  }
}

export type RunPurpose = 'CHECK' | 'RELEASE';
export type RunTrigger = 'FACILITATOR' | 'OPERATOR';

export interface HoldView {
  readonly holdId: string;
  readonly scope: HoldScope;
  readonly accountId: string | null;
  readonly customerId: string | null;
  readonly reason: DivergenceType;
  readonly originRunId: string;
  readonly createdAt: string;
  readonly status: 'ACTIVE' | 'RELEASED';
  readonly releasedAt: string | null;
  readonly releaseRunId: string | null;
  readonly releaseJustification: string | null;
}

export interface RunView {
  readonly runId: string;
  readonly workspaceId: string;
  readonly purpose: RunPurpose;
  readonly triggeredBy: RunTrigger;
  readonly consistent: boolean;
  readonly accountCount: number;
  readonly operationCount: number;
  readonly divergences: readonly DivergenceView[];
  readonly createdAt: string;
}

/** Posição de continuação: itens estritamente anteriores a (instante, id) na ordem decrescente. */
export interface ListPosition {
  readonly createdAt: Date;
  readonly id: string;
}

export interface ListQuery {
  readonly limit: number;
  readonly after: ListPosition | null;
}

export interface HoldListQuery extends ListQuery {
  readonly status: 'ACTIVE' | 'RELEASED' | null;
}

export const LIST_DEFAULT_LIMIT = 20;
export const LIST_MAX_LIMIT = 50;

const LIMIT = /^(0|[1-9][0-9]{0,2})$/;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
// Opaco para o cliente: versão, instante em milissegundos e identificador.
const CURSOR = new RegExp(`^i1\\.(0|[1-9][0-9]{0,15})\\.(${UUID})$`);
const MAX_MILLIS = 8_640_000_000_000_000;
const UUID_ONLY = new RegExp(`^${UUID}$`);

export function encodeListCursor(position: ListPosition): string {
  return `i1.${position.createdAt.getTime()}.${position.id}`;
}

function decodeListCursor(raw: unknown): ListPosition | null {
  const match = typeof raw === 'string' ? CURSOR.exec(raw) : null;
  if (match === null) {
    return null;
  }
  const millis = Number(match[1]);
  if (!Number.isSafeInteger(millis) || millis > MAX_MILLIS) {
    return null;
  }
  return { createdAt: new Date(millis), id: match[2] ?? '' };
}

function parseList(query: Readonly<Record<string, unknown>>, allowed: readonly string[]): ListQuery {
  if (Object.keys(query).some((name) => !allowed.includes(name))) {
    throw new InvalidIntegrityQueryError([]);
  }
  let limit = LIST_DEFAULT_LIMIT;
  const rawLimit = query['limit'];
  if (rawLimit !== undefined) {
    const value = typeof rawLimit === 'string' && LIMIT.test(rawLimit) ? Number(rawLimit) : NaN;
    if (!(value >= 1 && value <= LIST_MAX_LIMIT)) {
      throw new InvalidIntegrityQueryError(['limit']);
    }
    limit = value;
  }
  let after: ListPosition | null = null;
  if (query['cursor'] !== undefined) {
    after = decodeListCursor(query['cursor']);
    if (after === null) {
      throw new InvalidIntegrityQueryError(['cursor']);
    }
  }
  return { limit, after };
}

/** `limit` e `cursor` estritos: sem coerção, repetição ou parâmetro desconhecido. */
export function parseRunListQuery(query: Readonly<Record<string, unknown>>): ListQuery {
  return parseList(query, ['limit', 'cursor']);
}

/** Como a lista de execuções, mais `status` (ACTIVE ou RELEASED). */
export function parseHoldListQuery(query: Readonly<Record<string, unknown>>): HoldListQuery {
  const list = parseList(query, ['limit', 'cursor', 'status']);
  const raw = query['status'];
  if (raw !== undefined && raw !== 'ACTIVE' && raw !== 'RELEASED') {
    throw new InvalidIntegrityQueryError(['status']);
  }
  return { ...list, status: raw ?? null };
}

/** Identificador do caminho; malformado é o mesmo 404 de inexistente. */
export function parseRunId(raw: unknown): string {
  if (typeof raw !== 'string' || !UUID_ONLY.test(raw)) {
    throw new IntegrityError('NOT_FOUND');
  }
  return raw;
}

/** Identificador de conta informado pelo operador. */
export function parseAccountId(raw: unknown): string {
  if (typeof raw !== 'string' || !UUID_ONLY.test(raw)) {
    throw new IntegrityError('INVALID_INPUT');
  }
  return raw;
}

const CONTROL = /\p{Cc}/u;
const LONE_SURROGATE = /\p{Surrogate}/u;
export const JUSTIFICATION_MIN_LENGTH = 10;
export const JUSTIFICATION_MAX_LENGTH = 200;

/** Justificativa da liberação: sem espaços nas pontas, 10 a 200 pontos de código, sem caracteres de controle. */
export function parseJustification(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > JUSTIFICATION_MAX_LENGTH * 4 || CONTROL.test(raw) || LONE_SURROGATE.test(raw)) {
    throw new IntegrityError('INVALID_JUSTIFICATION');
  }
  const text = raw.trim();
  const length = [...text].length;
  if (length < JUSTIFICATION_MIN_LENGTH || length > JUSTIFICATION_MAX_LENGTH) {
    throw new IntegrityError('INVALID_JUSTIFICATION');
  }
  return text;
}
