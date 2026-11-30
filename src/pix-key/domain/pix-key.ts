// Chaves PIX do cliente: tipos, valor canônico vindo do cadastro, ciclo de vida e pedido de cadastro.
// O valor nunca vem do cliente; a chave aleatória é gerada no servidor.
import { createHash } from 'node:crypto';

export const PIX_KEY_TYPES = ['CPF', 'EMAIL', 'PHONE', 'RANDOM'] as const;
export type PixKeyType = (typeof PIX_KEY_TYPES)[number];

/** REQUESTED é transitório: a ativação é síncrona e nenhuma chave fica gravada nesse estado. */
export type PixKeyStatus = 'REQUESTED' | 'ACTIVE' | 'DELETED';

/** Máximo de chaves ativas por cliente, somando todos os tipos. Igual ao trigger da migração. */
export const MAX_ACTIVE_KEYS = 5;

const TRANSITIONS: Readonly<Record<PixKeyStatus, readonly PixKeyStatus[]>> = {
  REQUESTED: ['ACTIVE'],
  ACTIVE: ['DELETED'],
  DELETED: [],
};

export function canTransition(from: PixKeyStatus, to: PixKeyStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Campos recusados pelo formato (400), sem valores. */
export class InvalidPixKeyRequestError extends Error {
  constructor(readonly fields: readonly string[]) {
    super(`Pedido de chave inválido: ${fields.join(', ')}.`);
    this.name = 'InvalidPixKeyRequestError';
  }
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,128}$/;

export function parsePixKeyIdempotencyKey(raw: unknown): string {
  if (typeof raw !== 'string' || !IDEMPOTENCY_KEY.test(raw)) {
    throw new InvalidPixKeyRequestError(['Idempotency-Key']);
  }
  return raw;
}

/** Corpo com exatamente `type`. Valor, conta ou qualquer outro campo é recusado. */
export function parsePixKeyRequest(body: unknown): { type: PixKeyType } {
  if (typeof body !== 'object' || body === null || Array.isArray(body) || Object.getPrototypeOf(body) !== Object.prototype) {
    throw new InvalidPixKeyRequestError(['type']);
  }
  const record = body as Record<string, unknown>;
  const type = PIX_KEY_TYPES.find((known) => known === record['type']);
  if (type === undefined) {
    throw new InvalidPixKeyRequestError(['type']);
  }
  if (Object.keys(record).join(',') !== 'type') {
    throw new InvalidPixKeyRequestError([]);
  }
  return { type };
}

/** Impressão digital do pedido canônico: a mesma chave de idempotência com outro conteúdo é conflito. */
export function requestFingerprint(request: { type: PixKeyType }): string {
  return createHash('sha256').update(`pix-key|${request.type}`, 'utf8').digest('hex');
}

/** Dados do cadastro do cliente. CPF e telefone só existem com a solicitação de abertura aprovada e vinculada. */
export interface CustomerRegistration {
  /** E-mail da identidade, já normalizado. */
  readonly email: string;
  /** 11 dígitos, ou null sem solicitação aprovada. */
  readonly cpf: string | null;
  /** DDD + número (10 ou 11 dígitos, sem +55), ou null sem solicitação aprovada. */
  readonly phone: string | null;
}

const CPF = /^[0-9]{11}$/;
const MOBILE = /^[1-9]{2}9[0-9]{8}$/;

/**
 * Valor canônico da chave pelo cadastro (titularidade simulada). Null quando o dado não existe ou não serve:
 * cliente sem solicitação aprovada, ou telefone fixo (a chave de telefone é só de celular).
 */
export function registeredValue(type: Exclude<PixKeyType, 'RANDOM'>, registration: CustomerRegistration): string | null {
  switch (type) {
    case 'CPF':
      return registration.cpf !== null && CPF.test(registration.cpf) ? registration.cpf : null;
    case 'PHONE':
      return registration.phone !== null && MOBILE.test(registration.phone) ? `+55${registration.phone}` : null;
    case 'EMAIL':
      return registration.email;
  }
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Chave aleatória: UUID v4 canônico, em minúsculas. */
export function isRandomKey(value: string): boolean {
  return UUID_V4.test(value);
}
