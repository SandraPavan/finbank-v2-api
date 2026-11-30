// Seeds de preparação de turma: declarativos, versionados e imutáveis depois de publicados (baseline 05 §10 e §16).
// Personagens fictícios; e-mails em domínio reservado para exemplos. Não é laboratório e não ativa defeitos.
import { IdentityError } from '../../identity/domain/errors.js';
import { parseWorkspaceAlias } from '../../identity/domain/workspace-alias.js';
import { isWorkspaceModality, type WorkspaceModality } from '../../identity/domain/workspace-modality.js';

export interface SeedCharacter {
  /** Referência estável do cenário (baseline 05 §11). */
  readonly reference: string;
  readonly email: string;
}

export interface SeedDefinition {
  readonly seedId: string;
  readonly version: number;
  readonly description: string;
  readonly characters: readonly SeedCharacter[];
  readonly customers: { readonly min: number; readonly max: number; readonly default: number };
  readonly defaultInitialCreditCents: bigint;
  readonly creates: readonly string[];
}

const NAMES = ['ana', 'bruno', 'carla', 'diego', 'elisa', 'fabio', 'gabi', 'hugo', 'iris', 'joao'] as const;

/** `turma-basica` v1: publicada na DEV-036. Mudar o conteúdo exige nova versão. */
const TURMA_BASICA_V1: SeedDefinition = Object.freeze({
  seedId: 'turma-basica',
  version: 1,
  description: 'Turma básica: clientes fictícios, cada um com conta e um crédito educacional inicial.',
  characters: Object.freeze(NAMES.map((name) => Object.freeze({ reference: `customer:${name}`, email: `${name}@example.test` }))),
  customers: Object.freeze({ min: 1, max: 10, default: 3 }),
  defaultInitialCreditCents: 10_000n,
  creates: Object.freeze(['Clientes ativos com credencial temporária', 'Uma conta comum por cliente, aberta com saldo zero', 'Um crédito educacional inicial por cliente, pelo PaymentExecution']),
});

export const SEEDS: readonly SeedDefinition[] = Object.freeze([TURMA_BASICA_V1]);

export function findSeed(seedId: string, version: number): SeedDefinition | null {
  return SEEDS.find((seed) => seed.seedId === seedId && seed.version === version) ?? null;
}

/** Pedido inválido: só os nomes dos campos, nunca os valores. */
export class InvalidPreparationError extends Error {
  constructor(readonly fields: readonly string[]) {
    super('Pedido de preparação inválido.');
    this.name = 'InvalidPreparationError';
  }
}

/** Crédito inicial acima do limite por crédito do ambiente (L6). */
export class PreparationCreditLimitError extends Error {
  constructor() {
    super('Crédito inicial acima do limite.');
    this.name = 'PreparationCreditLimitError';
  }
}

export interface PreparationRequest {
  readonly seed: SeedDefinition;
  readonly alias: string;
  readonly modality: WorkspaceModality;
  readonly customers: number;
  readonly initialCreditCents: bigint;
}

const FIELDS = ['seedId', 'seedVersion', 'alias', 'modality', 'customers', 'initialCredit'] as const;
const MONEY = /^([0-9]{1,9})\.([0-9]{2})$/;

export function parseMoney(raw: unknown): bigint | null {
  const match = typeof raw === 'string' ? MONEY.exec(raw) : null;
  return match === null ? null : BigInt(match[1] ?? '') * 100n + BigInt(match[2] ?? '');
}

export function formatMoney(cents: bigint): string {
  const reais = cents / 100n;
  const rest = cents % 100n;
  return `${reais}.${rest.toString().padStart(2, '0')}`;
}

/** Corpo com exatamente os campos declarados; validado inteiro antes de qualquer escrita (baseline 05 §12). */
export function parsePreparationRequest(body: unknown, maxPerOperationCents: bigint): PreparationRequest {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new InvalidPreparationError(FIELDS);
  }
  const record = body as Record<string, unknown>;
  if (Object.keys(record).some((key) => !(FIELDS as readonly string[]).includes(key))) {
    throw new InvalidPreparationError([]);
  }
  const wrong: string[] = [];
  const { seedId, seedVersion, alias, modality, customers, initialCredit } = record;
  if (typeof seedId !== 'string') {
    wrong.push('seedId');
  }
  if (!Number.isSafeInteger(seedVersion)) {
    wrong.push('seedVersion');
  }
  const seed = typeof seedId === 'string' && Number.isSafeInteger(seedVersion) ? findSeed(seedId, seedVersion as number) : null;
  if (seed === null && wrong.length === 0) {
    wrong.push(SEEDS.some((known) => known.seedId === seedId) ? 'seedVersion' : 'seedId');
  }
  let parsedAlias: string | null = null;
  try {
    parsedAlias = parseWorkspaceAlias(alias);
  } catch (error) {
    if (!(error instanceof IdentityError)) {
      throw error;
    }
    wrong.push('alias');
  }
  if (!isWorkspaceModality(modality)) {
    wrong.push('modality');
  }
  const range = seed?.customers ?? { min: 1, max: 10 };
  if (!Number.isSafeInteger(customers) || (customers as number) < range.min || (customers as number) > range.max) {
    wrong.push('customers');
  }
  const credit = parseMoney(initialCredit);
  if (credit === null) {
    wrong.push('initialCredit');
  }
  if (wrong.length > 0 || seed === null || parsedAlias === null || !isWorkspaceModality(modality) || credit === null) {
    throw new InvalidPreparationError(FIELDS.filter((field) => wrong.includes(field)));
  }
  if (credit > maxPerOperationCents) {
    throw new PreparationCreditLimitError();
  }
  return { seed, alias: parsedAlias, modality, customers: customers as number, initialCreditCents: credit };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isPreparationId(raw: unknown): raw is string {
  return typeof raw === 'string' && UUID.test(raw);
}
