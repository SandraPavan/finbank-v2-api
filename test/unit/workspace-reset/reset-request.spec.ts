import { describe, expect, it } from 'vitest';
import {
  InvalidResetRequestError,
  parseResetIdempotencyKey,
  parseResetRequest,
  ResetCreditLimitError,
  resetFingerprint,
} from '../../../src/workspace-reset/domain/reset-request.js';

const MAX = 100_000n;
const BODY = { confirmAlias: 'turma-a', customers: 3, initialCredit: '100.00' };

function fields(fn: () => unknown): readonly string[] {
  try {
    fn();
  } catch (error) {
    if (error instanceof InvalidResetRequestError) {
      return error.fields;
    }
    throw error;
  }
  throw new Error('esperava recusa');
}

describe('pedido de reinício', () => {
  it('aceita o pedido completo com o seed vigente', () => {
    const request = parseResetRequest(BODY, MAX);
    expect(request).toMatchObject({ confirmAlias: 'turma-a', customers: 3, initialCreditCents: 10_000n });
    expect(request.seed.seedId).toBe('turma-basica');
  });

  it.each([
    [{ ...BODY, confirmAlias: 'Turma A!' }, ['confirmAlias']],
    [{ ...BODY, confirmAlias: 7 }, ['confirmAlias']],
    [{ ...BODY, customers: 0 }, ['customers']],
    [{ ...BODY, customers: 11 }, ['customers']],
    [{ ...BODY, customers: 2.5 }, ['customers']],
    [{ ...BODY, customers: '3' }, ['customers']],
    [{ ...BODY, initialCredit: 100 }, ['initialCredit']],
    [{ ...BODY, initialCredit: '1.001' }, ['initialCredit']],
    [{ confirmAlias: 'x', customers: 99, initialCredit: '-1' }, ['confirmAlias', 'customers', 'initialCredit']],
    [{}, ['confirmAlias', 'customers', 'initialCredit']],
  ])('recusa %j citando só os campos', (body, expected) => {
    expect(fields(() => parseResetRequest(body, MAX))).toEqual(expected);
  });

  it('recusa campo desconhecido, inclusive seed, alias ou workspace, sem eco', () => {
    for (const extra of ['seedId', 'alias', 'workspaceId', 'modality']) {
      expect(fields(() => parseResetRequest({ ...BODY, [extra]: 'x' }, MAX))).toEqual([]);
    }
  });

  it.each([null, [], 'texto', 3])('recusa corpo que não é objeto: %j', (body) => {
    expect(fields(() => parseResetRequest(body, MAX))).toEqual(['confirmAlias', 'customers', 'initialCredit']);
  });

  it('crédito acima do limite por operação do ambiente', () => {
    expect(() => parseResetRequest({ ...BODY, initialCredit: '1000.01' }, MAX)).toThrow(ResetCreditLimitError);
    expect(parseResetRequest({ ...BODY, initialCredit: '1000.00' }, MAX).initialCreditCents).toBe(MAX);
  });

  it('chave de idempotência: forma estrita', () => {
    expect(parseResetIdempotencyKey('reset-key_0001')).toBe('reset-key_0001');
    for (const raw of [undefined, '', 'curta', 'tem espaço aqui', 'x'.repeat(129), ['reset-key_0001']]) {
      expect(fields(() => parseResetIdempotencyKey(raw))).toEqual(['Idempotency-Key']);
    }
  });

  it('impressão digital: estável para o mesmo conteúdo e diferente para outro', () => {
    const a = resetFingerprint(parseResetRequest(BODY, MAX));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(resetFingerprint(parseResetRequest({ initialCredit: '100.00', customers: 3, confirmAlias: 'turma-a' }, MAX))).toBe(a);
    expect(resetFingerprint(parseResetRequest({ ...BODY, customers: 4 }, MAX))).not.toBe(a);
    expect(resetFingerprint(parseResetRequest({ ...BODY, initialCredit: '100.01' }, MAX))).not.toBe(a);
    expect(resetFingerprint(parseResetRequest({ ...BODY, confirmAlias: 'turma-b' }, MAX))).not.toBe(a);
  });
});
