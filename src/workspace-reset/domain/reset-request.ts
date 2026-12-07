// Pedido de reinício de turma (DEV-075): validação inteira antes de qualquer escrita, chave de idempotência e impressão
// digital do conteúdo. Puro. Recusas só com nomes de campos, nunca os valores recebidos.
import { createHash } from 'node:crypto';
import { IdentityError } from '../../identity/domain/errors.js';
import { parseWorkspaceAlias } from '../../identity/domain/workspace-alias.js';
import { parseMoney, SEEDS, type SeedDefinition } from '../../workspace-preparation/domain/seed.js';

const FIELDS = ['confirmAlias', 'customers', 'initialCredit'] as const;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,128}$/;

/** Pedido inválido: só os nomes dos campos (ou do cabeçalho), nunca os valores. */
export class InvalidResetRequestError extends Error {
  constructor(readonly fields: readonly string[]) {
    super('Pedido de reinício inválido.');
    this.name = 'InvalidResetRequestError';
  }
}

/** Crédito inicial acima do limite por crédito do ambiente (L6). */
export class ResetCreditLimitError extends Error {
  constructor() {
    super('Crédito inicial acima do limite.');
    this.name = 'ResetCreditLimitError';
  }
}

export interface ResetRequest {
  readonly confirmAlias: string;
  readonly seed: SeedDefinition;
  readonly customers: number;
  readonly initialCreditCents: bigint;
}

/** A massa da turma nova vem sempre do seed `turma-basica`, na versão vigente. */
export function resetSeed(): SeedDefinition {
  const seed = SEEDS.find((candidate) => candidate.seedId === 'turma-basica');
  if (seed === undefined) {
    throw new Error('seed turma-basica ausente do catálogo');
  }
  return seed;
}

export function parseResetIdempotencyKey(raw: unknown): string {
  if (typeof raw !== 'string' || !IDEMPOTENCY_KEY.test(raw)) {
    throw new InvalidResetRequestError(['Idempotency-Key']);
  }
  return raw;
}

/** Corpo com exatamente `confirmAlias`, `customers` e `initialCredit`; reúne os campos recusados. */
export function parseResetRequest(body: unknown, maxPerOperationCents: bigint): ResetRequest {
  if (typeof body !== 'object' || body === null || Array.isArray(body) || Object.getPrototypeOf(body) !== Object.prototype) {
    throw new InvalidResetRequestError(FIELDS);
  }
  const record = body as Record<string, unknown>;
  if (Object.keys(record).some((key) => !(FIELDS as readonly string[]).includes(key))) {
    throw new InvalidResetRequestError([]);
  }
  const seed = resetSeed();
  const wrong: string[] = [];
  const { confirmAlias, customers, initialCredit } = record;
  // Só a forma do alias; a igualdade com o alias vigente é conferida pelo caso de uso, sob a trava da turma.
  let alias: string | null = null;
  try {
    alias = parseWorkspaceAlias(confirmAlias);
  } catch (error) {
    if (!(error instanceof IdentityError)) {
      throw error;
    }
    wrong.push('confirmAlias');
  }
  if (!Number.isSafeInteger(customers) || (customers as number) < seed.customers.min || (customers as number) > seed.customers.max) {
    wrong.push('customers');
  }
  const credit = parseMoney(initialCredit);
  if (credit === null) {
    wrong.push('initialCredit');
  }
  if (wrong.length > 0 || alias === null || credit === null) {
    throw new InvalidResetRequestError(FIELDS.filter((field) => wrong.includes(field)));
  }
  if (credit > maxPerOperationCents) {
    throw new ResetCreditLimitError();
  }
  return { confirmAlias: alias, seed, customers: customers as number, initialCreditCents: credit };
}

/** SHA-256 do conteúdo normalizado: a mesma chave com outro conteúdo é conflito, nunca repetição. */
export function resetFingerprint(request: ResetRequest): string {
  const canonical = ['workspace-reset', request.confirmAlias, request.seed.seedId, String(request.seed.version), String(request.customers), request.initialCreditCents.toString(10)].join('|');
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}
