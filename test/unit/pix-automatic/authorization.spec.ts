// Regras puras da autorização de PIX Automático (DEV-054): pedido, termos, decisões, expiração e lista.
import { describe, expect, it } from 'vitest';
import {
  authorizationFingerprint,
  type AuthorizationRequest,
  decide,
  type DecisionSnapshot,
  encodeListCursor,
  expiresOn,
  InvalidAuthorizationRequestError,
  parseApproval,
  parseAuthorizationIdempotencyKey,
  parseAuthorizationRequest,
  parseEmptyDecision,
  parseListQuery,
  termsViolations,
} from '../../../src/pix-automatic/domain/authorization.js';
import { type BusinessDate, parseBusinessDate } from '../../../src/simulation-clock/domain/business-date.js';

const d = (raw: string): BusinessDate => parseBusinessDate(raw);
const body = (change: Record<string, unknown> = {}) => ({
  payerKeyType: 'CPF', payerKey: '529.982.247-25', description: '  Mensalidade da academia  ', defaultAmount: '89.90', suggestedLimit: '120.00',
  dueDay: 31, startDate: '2027-01-10', ...change,
});

function fieldsOf(work: () => unknown): readonly string[] {
  try {
    work();
  } catch (error) {
    if (error instanceof InvalidAuthorizationRequestError) {
      return error.fields;
    }
    throw error;
  }
  throw new Error('esperava recusa');
}

describe('pedido do recebedor', () => {
  it('normaliza chave, descrição, centavos e datas; sem data final', () => {
    expect(parseAuthorizationRequest(body())).toEqual({
      payerKeyType: 'CPF', payerKey: '52998224725', description: 'Mensalidade da academia', defaultAmountCents: 8_990n, suggestedLimitCents: 12_000n,
      dueDay: 31, startDate: '2027-01-10', endDate: null,
    });
    expect(parseAuthorizationRequest(body({ endDate: null })).endDate).toBeNull();
    expect(parseAuthorizationRequest(body({ endDate: '2027-12-31' })).endDate).toBe('2027-12-31');
  });

  it.each<[string, Record<string, unknown>, string[]]>([
    ['valor zero', { defaultAmount: '0.00' }, ['defaultAmount']],
    ['valor negativo', { defaultAmount: '-1.00' }, ['defaultAmount']],
    ['três casas', { suggestedLimit: '1.505' }, ['suggestedLimit']],
    ['vírgula', { defaultAmount: '1,00' }, ['defaultAmount']],
    ['notação científica', { suggestedLimit: '1e3' }, ['suggestedLimit']],
    ['número JSON', { defaultAmount: 10 }, ['defaultAmount']],
    ['dia 0', { dueDay: 0 }, ['dueDay']],
    ['dia 32', { dueDay: 32 }, ['dueDay']],
    ['dia fracionário', { dueDay: 10.5 }, ['dueDay']],
    ['dia em texto', { dueDay: '10' }, ['dueDay']],
    ['data inexistente', { startDate: '2027-02-30' }, ['startDate']],
    ['data fora do formato', { startDate: '10/01/2027' }, ['startDate']],
    ['data final inválida', { endDate: '2027-13-01' }, ['endDate']],
    ['descrição vazia', { description: '   ' }, ['description']],
    ['descrição longa', { description: 'x'.repeat(141) }, ['description']],
    ['descrição com controle', { description: 'linha\nquebrada' }, ['description']],
    ['descrição com separador de linha', { description: 'linha quebrada' }, ['description']],
    ['tipo de chave desconhecido', { payerKeyType: 'EVP' }, ['payerKey', 'payerKeyType']],
    ['CPF inválido', { payerKey: '123.456.789-00' }, ['payerKey']],
    ['periodicidade (campo extra)', { frequency: 'WEEKLY' }, []],
    ['campo extra', { approvedLimit: '1.00' }, []],
  ])('%s: 400 com os campos', (_label, change, fields) => {
    expect(fieldsOf(() => parseAuthorizationRequest(body(change)))).toEqual(fields);
  });

  it('descrição de 140 caracteres (com acentos) é aceita; corpo que não é objeto é recusado', () => {
    expect(parseAuthorizationRequest(body({ description: 'ç'.repeat(140) })).description).toHaveLength(140);
    expect(fieldsOf(() => parseAuthorizationRequest([]))).toContain('payerKey');
    expect(fieldsOf(() => parseAuthorizationRequest(null))).toContain('startDate');
  });

  it('chave de idempotência no formato da API', () => {
    expect(parseAuthorizationIdempotencyKey('auto-0001')).toBe('auto-0001');
    for (const raw of [undefined, 'curta', 'com espaço aqui', 'x'.repeat(129)]) {
      expect(fieldsOf(() => parseAuthorizationIdempotencyKey(raw))).toEqual(['Idempotency-Key']);
    }
  });
});

describe('termos conferidos com a data simulada', () => {
  const request = (change: Record<string, unknown> = {}): AuthorizationRequest => parseAuthorizationRequest(body(change));

  it('aceitos: valor igual ao limite, data inicial igual à vigente, data final igual à inicial', () => {
    expect(termsViolations(request({ suggestedLimit: '89.90', startDate: '2027-01-10', endDate: '2027-01-10' }), d('2027-01-10'))).toEqual([]);
  });

  it('recusados: valor acima do limite, início no passado, fim antes do início', () => {
    expect(termsViolations(request({ defaultAmount: '120.01' }), d('2027-01-01'))).toEqual(['suggestedLimit']);
    expect(termsViolations(request(), d('2027-01-11'))).toEqual(['startDate']);
    expect(termsViolations(request({ endDate: '2027-01-09' }), d('2027-01-01'))).toEqual(['endDate']);
  });

  it('impressão digital: mesmo conteúdo, mesmo valor; qualquer termo diferente muda', () => {
    const base = authorizationFingerprint(request());
    expect(authorizationFingerprint(request({ description: 'Mensalidade da academia' }))).toBe(base);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    for (const change of [{ defaultAmount: '89.91' }, { dueDay: 30 }, { endDate: '2027-12-31' }, { payerKey: '11144477735' }, { description: 'Outra' }]) {
      expect(authorizationFingerprint(request(change))).not.toBe(base);
    }
  });
});

describe('decisões', () => {
  const snapshot = (change: Partial<DecisionSnapshot> = {}): DecisionSnapshot => ({
    status: 'PENDING', statusChangedBy: null, defaultAmountCents: 8_990n, suggestedLimitCents: 12_000n, approvedLimitCents: null,
    startDate: d('2027-01-10'), party: 'PAYER', payerAccountActive: true, today: d('2027-01-01'), ...change,
  });

  it('aprovação pelo pagador com limite entre o valor padrão e o sugerido (D41)', () => {
    expect(decide('APPROVE', snapshot(), 8_990n)).toEqual({ kind: 'APPLY', status: 'ACTIVE', approvedLimitCents: 8_990n, actor: 'PAYER' });
    expect(decide('APPROVE', snapshot(), 12_000n)).toMatchObject({ kind: 'APPLY', approvedLimitCents: 12_000n });
    expect(decide('APPROVE', snapshot(), 8_989n)).toEqual({ kind: 'LIMIT_OUT_OF_RANGE' });
    expect(decide('APPROVE', snapshot(), 12_001n)).toEqual({ kind: 'LIMIT_OUT_OF_RANGE' });
  });

  it('aprovar e rejeitar só pelo pagador; o recebedor recebe FORBIDDEN', () => {
    expect(decide('APPROVE', snapshot({ party: 'RECEIVER' }), 10_000n)).toEqual({ kind: 'FORBIDDEN' });
    expect(decide('REJECT', snapshot({ party: 'RECEIVER' }))).toEqual({ kind: 'FORBIDDEN' });
    expect(decide('REJECT', snapshot())).toEqual({ kind: 'APPLY', status: 'REJECTED', approvedLimitCents: null, actor: 'PAYER' });
  });

  it('cancelamento: recebedor em PENDING ou ACTIVE; pagador só em ACTIVE (D37)', () => {
    expect(decide('CANCEL', snapshot({ party: 'RECEIVER' }))).toMatchObject({ kind: 'APPLY', status: 'CANCELLED', actor: 'RECEIVER' });
    const active = { status: 'ACTIVE' as const, statusChangedBy: 'PAYER' as const, approvedLimitCents: 10_000n };
    expect(decide('CANCEL', snapshot({ ...active, party: 'RECEIVER' }))).toEqual({ kind: 'APPLY', status: 'CANCELLED', approvedLimitCents: 10_000n, actor: 'RECEIVER' });
    expect(decide('CANCEL', snapshot(active))).toMatchObject({ kind: 'APPLY', status: 'CANCELLED', actor: 'PAYER' });
    expect(decide('CANCEL', snapshot())).toEqual({ kind: 'INVALID_TRANSITION' });
  });

  it('estados terminais nunca voltam; transições fora da tabela são INVALID_TRANSITION', () => {
    for (const status of ['REJECTED', 'CANCELLED', 'EXPIRED'] as const) {
      const terminal = snapshot({ status, statusChangedBy: status === 'EXPIRED' ? 'SYSTEM' : 'PAYER' });
      expect(decide('APPROVE', terminal, 10_000n)).toEqual({ kind: 'INVALID_TRANSITION' });
      expect(decide('CANCEL', { ...terminal, party: 'RECEIVER' })).toEqual({ kind: 'INVALID_TRANSITION' });
    }
    const active = snapshot({ status: 'ACTIVE', statusChangedBy: 'PAYER', approvedLimitCents: 10_000n });
    expect(decide('REJECT', active)).toEqual({ kind: 'INVALID_TRANSITION' });
    expect(decide('APPROVE', active, 11_000n)).toEqual({ kind: 'INVALID_TRANSITION' });
  });

  it('repetir a mesma decisão já aplicada pela mesma parte é REPLAY; por outra parte ou com outro limite, não', () => {
    const active = snapshot({ status: 'ACTIVE', statusChangedBy: 'PAYER', approvedLimitCents: 10_000n });
    expect(decide('APPROVE', active, 10_000n)).toEqual({ kind: 'REPLAY' });
    expect(decide('REJECT', snapshot({ status: 'REJECTED', statusChangedBy: 'PAYER' }))).toEqual({ kind: 'REPLAY' });
    const cancelledByReceiver = snapshot({ status: 'CANCELLED', statusChangedBy: 'RECEIVER' });
    expect(decide('CANCEL', { ...cancelledByReceiver, party: 'RECEIVER' })).toEqual({ kind: 'REPLAY' });
    expect(decide('CANCEL', cancelledByReceiver)).toEqual({ kind: 'INVALID_TRANSITION' });
  });

  it('aprovação: conta do pagador bloqueada é ACCOUNT_BLOCKED; depois da data inicial é INVALID_TRANSITION; rejeitar e cancelar valem com conta bloqueada', () => {
    expect(decide('APPROVE', snapshot({ payerAccountActive: false }), 10_000n)).toEqual({ kind: 'ACCOUNT_BLOCKED' });
    expect(decide('APPROVE', snapshot({ today: d('2027-01-10') }), 10_000n)).toMatchObject({ kind: 'APPLY' });
    expect(decide('APPROVE', snapshot({ today: d('2027-01-11') }), 10_000n)).toEqual({ kind: 'INVALID_TRANSITION' });
    expect(decide('REJECT', snapshot({ payerAccountActive: false }))).toMatchObject({ kind: 'APPLY' });
    expect(decide('CANCEL', snapshot({ status: 'ACTIVE', statusChangedBy: 'PAYER', approvedLimitCents: 10_000n, payerAccountActive: false }))).toMatchObject({ kind: 'APPLY' });
  });

  it('corpos das decisões', () => {
    expect(parseApproval({ approvedLimit: '100.00' })).toEqual({ approvedLimitCents: 10_000n });
    expect(fieldsOf(() => parseApproval({ approvedLimit: 100 }))).toEqual(['approvedLimit']);
    expect(fieldsOf(() => parseApproval({ approvedLimit: '100.00', extra: 1 }))).toEqual([]);
    expect(fieldsOf(() => parseApproval(undefined))).toEqual(['approvedLimit']);
    expect(() => parseEmptyDecision(undefined)).not.toThrow();
    expect(() => parseEmptyDecision({})).not.toThrow();
    expect(fieldsOf(() => parseEmptyDecision({ reason: 'x' }))).toEqual([]);
  });
});

describe('expiração pela data simulada (D37, D42)', () => {
  const pending = { status: 'PENDING' as const, startDate: d('2027-01-10'), endDate: null };
  const active = { status: 'ACTIVE' as const, startDate: d('2027-01-10'), endDate: d('2027-06-30') };

  it('PENDING expira estritamente depois da data inicial', () => {
    expect(expiresOn(d('2027-01-10'), pending)).toBe(false);
    expect(expiresOn(d('2027-01-11'), pending)).toBe(true);
  });

  it('ACTIVE expira estritamente depois da data final; sem data final, nunca por data', () => {
    expect(expiresOn(d('2027-06-30'), active)).toBe(false);
    expect(expiresOn(d('2027-07-01'), active)).toBe(true);
    expect(expiresOn(d('2099-12-31'), { ...active, endDate: null })).toBe(false);
  });

  it('terminais não expiram', () => {
    for (const status of ['REJECTED', 'CANCELLED', 'EXPIRED'] as const) {
      expect(expiresOn(d('2099-12-31'), { ...pending, status })).toBe(false);
    }
  });
});

describe('lista', () => {
  it('padrões e filtros', () => {
    expect(parseListQuery({})).toEqual({ role: null, status: null, limit: 20, after: null });
    expect(parseListQuery({ role: 'PAYER', status: 'ACTIVE', limit: '100' })).toEqual({ role: 'PAYER', status: 'ACTIVE', limit: 100, after: null });
  });

  it('cursor ida e volta; inválidos e parâmetros desconhecidos são 400', () => {
    const position = { createdAt: new Date('2026-12-03T12:00:00.123Z'), authorizationId: '7b2f1c3e-4d5a-4b6c-8d7e-9f0a1b2c3d4e' };
    expect(parseListQuery({ cursor: encodeListCursor(position) }).after).toEqual(position);
    expect(fieldsOf(() => parseListQuery({ cursor: 'nada' }))).toEqual(['cursor']);
    expect(fieldsOf(() => parseListQuery({ role: 'OWNER', status: 'DONE', limit: '0' }))).toEqual(['limit', 'role', 'status']);
    expect(fieldsOf(() => parseListQuery({ limit: '101' }))).toEqual(['limit']);
    expect(fieldsOf(() => parseListQuery({ payerId: 'x' }))).toEqual([]);
  });
});
