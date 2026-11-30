import { describe, expect, it } from 'vitest';
import { findSeed, formatMoney, InvalidPreparationError, parseMoney, parsePreparationRequest, PreparationCreditLimitError, SEEDS } from '../../../src/workspace-preparation/domain/seed.js';

const LIMIT = 100_000n;
const VALID = { seedId: 'turma-basica', seedVersion: 1, alias: 'turma-nova', modality: 'ISOLATED', customers: 3, initialCredit: '100.00' };

function fields(body: unknown): readonly string[] {
  try {
    parsePreparationRequest(body, LIMIT);
  } catch (error) {
    if (error instanceof InvalidPreparationError) {
      return error.fields;
    }
    throw error;
  }
  throw new Error('aceito');
}

describe('seed turma-basica v1', () => {
  it('declarado, imutável e com referências estáveis em ordem', () => {
    const seed = findSeed('turma-basica', 1);
    expect(seed?.characters.map((c) => c.reference)).toEqual([
      'customer:ana', 'customer:bruno', 'customer:carla', 'customer:diego', 'customer:elisa',
      'customer:fabio', 'customer:gabi', 'customer:hugo', 'customer:iris', 'customer:joao',
    ]);
    expect(seed?.characters.every((c) => c.email.endsWith('@example.test'))).toBe(true);
    expect(seed?.customers).toEqual({ min: 1, max: 10, default: 3 });
    expect(seed?.defaultInitialCreditCents).toBe(10_000n);
    expect(Object.isFrozen(SEEDS) && Object.isFrozen(seed) && Object.isFrozen(seed?.characters)).toBe(true);
    expect(findSeed('turma-basica', 2)).toBeNull();
  });
});

describe('pedido de preparação', () => {
  it('aceita o pedido válido e normaliza o crédito em centavos', () => {
    expect(parsePreparationRequest(VALID, LIMIT)).toMatchObject({ alias: 'turma-nova', modality: 'ISOLATED', customers: 3, initialCreditCents: 10_000n });
    expect(parsePreparationRequest({ ...VALID, initialCredit: '0.00', customers: 10, modality: 'SHARED' }, LIMIT)).toMatchObject({ initialCreditCents: 0n, customers: 10 });
    expect(parsePreparationRequest({ ...VALID, initialCredit: '1000.00' }, LIMIT).initialCreditCents).toBe(100_000n);
  });

  it.each<[string, Record<string, unknown>, string[]]>([
    ['seed desconhecido', { seedId: 'outro' }, ['seedId']],
    ['versão desconhecida', { seedVersion: 2 }, ['seedVersion']],
    ['versão como texto', { seedVersion: '1' }, ['seedVersion']],
    ['alias inválido', { alias: 'Turma Nova' }, ['alias']],
    ['modalidade', { modality: 'PRIVATE' }, ['modality']],
    ['zero clientes', { customers: 0 }, ['customers']],
    ['onze clientes', { customers: 11 }, ['customers']],
    ['clientes fracionário', { customers: 2.5 }, ['customers']],
    ['clientes como texto', { customers: '3' }, ['customers']],
    ['crédito com uma casa', { initialCredit: '100.0' }, ['initialCredit']],
    ['crédito negativo', { initialCredit: '-1.00' }, ['initialCredit']],
    ['crédito como número', { initialCredit: 100 }, ['initialCredit']],
    ['vários de uma vez', { alias: 'X', customers: 0, initialCredit: 'x' }, ['alias', 'customers', 'initialCredit']],
  ])('%s', (_label, change, expected) => {
    expect(fields({ ...VALID, ...change })).toEqual(expected);
  });

  it.each([null, [], 'texto', 3])('corpo %j recusado com todos os campos', (body) => {
    expect(fields(body)).toEqual(['seedId', 'seedVersion', 'alias', 'modality', 'customers', 'initialCredit']);
  });

  it('campo desconhecido é recusado sem nomear campos', () => {
    expect(fields({ ...VALID, workspaceId: 'w' })).toEqual([]);
  });

  it('crédito acima do limite por crédito', () => {
    expect(() => parsePreparationRequest({ ...VALID, initialCredit: '1000.01' }, LIMIT)).toThrow(PreparationCreditLimitError);
  });

  it('dinheiro em centavos exatos, sem ponto flutuante', () => {
    expect(parseMoney('999999999.99')).toBe(99_999_999_999n);
    expect(formatMoney(99_999_999_999n)).toBe('999999999.99');
    expect(formatMoney(5n)).toBe('0.05');
    expect(parseMoney('1.000')).toBeNull();
  });
});
