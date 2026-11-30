import { describe, expect, it } from 'vitest';
import {
  fromStoredDivergences,
  holdsFor,
  scopeConsistent,
  StoredDivergenceError,
  toStoredDivergences,
} from '../../../src/reconciliation/domain/integrity-hold.js';
import {
  formatSignedAmount,
  IntegrityError,
  InvalidIntegrityQueryError,
  parseAccountId,
  parseHoldListQuery,
  parseJustification,
  parseRunId,
  parseRunListQuery,
  toDivergenceView,
} from '../../../src/reconciliation/domain/integrity-view.js';
import { type Divergence, reconcile, type ReconciliationReport } from '../../../src/reconciliation/domain/reconciliation.js';

const WS = '00000000-0000-4000-8000-000000000001';
const A = '1a1a1a1a-1111-4111-8111-111111111111';
const B = '2b2b2b2b-2222-4222-8222-222222222222';
const C = '3c3c3c3c-3333-4333-8333-333333333333';
const OP = '4d4d4d4d-4444-4444-8444-444444444444';

const report = (divergences: Divergence[]): ReconciliationReport => ({ workspaceId: WS, accountCount: 3, operationCount: 1, consistent: divergences.length === 0, divergences });
const mismatch = (accountId: string): Divergence => ({ type: 'BALANCE_MISMATCH', accountId, recordedCents: 7n, ledgerCents: 0n });
const unbalanced = (...accountIds: string[]): Divergence => ({ type: 'UNBALANCED_OPERATION', operationId: OP, entryCount: 1, sumCents: -5n, accountIds });
const total: Divergence = { type: 'WORKSPACE_TOTAL_NONZERO', totalCents: 7n };

describe('alcance dos bloqueios (D18)', () => {
  it('consistente: nenhum bloqueio', () => {
    expect(holdsFor(report([]))).toEqual([]);
  });

  it('saldo diferente do ledger bloqueia aquela conta', () => {
    expect(holdsFor(report([mismatch(A), mismatch(B)]))).toEqual([
      { scope: 'ACCOUNT', accountId: A, reason: 'BALANCE_MISMATCH' },
      { scope: 'ACCOUNT', accountId: B, reason: 'BALANCE_MISMATCH' },
    ]);
  });

  it('operação desequilibrada bloqueia as contas da operação; conta repetida fica com o primeiro motivo', () => {
    expect(holdsFor(report([mismatch(A), unbalanced(A, B)]))).toEqual([
      { scope: 'ACCOUNT', accountId: A, reason: 'BALANCE_MISMATCH' },
      { scope: 'ACCOUNT', accountId: B, reason: 'UNBALANCED_OPERATION' },
    ]);
  });

  it('total diferente de zero congela a turma (opção A: mesmo quando um único saldo explica o total)', () => {
    const fromSnapshot = reconcile(WS, { accounts: [{ accountId: A, recordedCents: 7n, ledgerCents: 0n }], operationCount: 0, unbalancedOperations: [] });
    expect(holdsFor(fromSnapshot)).toEqual([
      { scope: 'ACCOUNT', accountId: A, reason: 'BALANCE_MISMATCH' },
      { scope: 'WORKSPACE', reason: 'WORKSPACE_TOTAL_NONZERO' },
    ]);
  });
});

describe('conferência do escopo antes da liberação (D17)', () => {
  it('a conta se libera quando nenhuma divergência a cita, mesmo com outras contas divergentes', () => {
    const r = report([mismatch(B), unbalanced(B, C), total]);
    expect(scopeConsistent(r, { scope: 'ACCOUNT', accountId: A })).toBe(true);
    expect(scopeConsistent(r, { scope: 'ACCOUNT', accountId: B })).toBe(false);
    expect(scopeConsistent(r, { scope: 'ACCOUNT', accountId: C })).toBe(false);
  });

  it('a turma só se libera com a reconciliação inteira consistente', () => {
    expect(scopeConsistent(report([mismatch(A)]), { scope: 'WORKSPACE' })).toBe(false);
    expect(scopeConsistent(report([]), { scope: 'WORKSPACE' })).toBe(true);
  });
});

describe('evidência gravada', () => {
  it('ida e volta sem perder precisão acima do inteiro seguro', () => {
    const big = 2n ** 70n;
    const divergences: Divergence[] = [
      { type: 'BALANCE_MISMATCH', accountId: A, recordedCents: big + 1n, ledgerCents: -big },
      unbalanced(A, B),
      { type: 'WORKSPACE_TOTAL_NONZERO', totalCents: -3n },
    ];
    const stored = JSON.parse(JSON.stringify(toStoredDivergences(divergences))) as unknown;
    expect(stored).toEqual([
      { type: 'BALANCE_MISMATCH', accountId: A, recordedCents: (big + 1n).toString(), ledgerCents: (-big).toString() },
      { type: 'UNBALANCED_OPERATION', operationId: OP, entryCount: 1, sumCents: '-5', accountIds: [A, B] },
      { type: 'WORKSPACE_TOTAL_NONZERO', totalCents: '-3' },
    ]);
    expect(fromStoredDivergences(stored)).toEqual(divergences);
  });

  it.each([
    [{}], [[{ type: 'OUTRO' }]], [[{ type: 'WORKSPACE_TOTAL_NONZERO', totalCents: 3 }]], [[{ type: 'WORKSPACE_TOTAL_NONZERO', totalCents: '1.5' }]],
    [[{ type: 'BALANCE_MISMATCH', accountId: 'x', recordedCents: '1', ledgerCents: '0' }]],
    [[{ type: 'UNBALANCED_OPERATION', operationId: OP, entryCount: -1, sumCents: '0', accountIds: [] }]],
    [[{ type: 'UNBALANCED_OPERATION', operationId: OP, entryCount: 0, sumCents: '0', accountIds: 'x' }]],
  ])('formato inesperado é erro, nunca apresentado (%j)', (raw) => {
    expect(() => fromStoredDivergences(raw)).toThrow(StoredDivergenceError);
  });
});

describe('apresentação', () => {
  it.each([[0n, '0.00'], [7n, '0.07'], [-7n, '-0.07'], [10_007n, '100.07'], [-123_456n, '-1234.56']])('%s centavos = %s', (cents, text) => {
    expect(formatSignedAmount(cents)).toBe(text);
  });

  it('divergência com cliente da conta, diferença e contas técnicas sem cliente', () => {
    const customers = new Map([[A, C]]);
    expect(toDivergenceView({ type: 'BALANCE_MISMATCH', accountId: A, recordedCents: 10_007n, ledgerCents: 10_000n }, customers)).toEqual({
      type: 'BALANCE_MISMATCH', accountId: A, customerId: C, recorded: '100.07', ledger: '100.00', difference: '0.07',
    });
    expect(toDivergenceView(unbalanced(A, B), customers)).toEqual({
      type: 'UNBALANCED_OPERATION', operationId: OP, entryCount: 1, sum: '-0.05', accounts: [{ accountId: A, customerId: C }, { accountId: B, customerId: null }],
    });
  });
});

describe('consultas e entradas', () => {
  it('lista: padrão, limite, cursor e status estritos', () => {
    expect(parseRunListQuery({})).toEqual({ limit: 20, after: null });
    expect(parseRunListQuery({ limit: '50', cursor: `i1.1000.${A}` })).toEqual({ limit: 50, after: { createdAt: new Date(1000), id: A } });
    expect(parseHoldListQuery({ status: 'RELEASED' })).toMatchObject({ status: 'RELEASED' });
    for (const query of [{ limit: '0' }, { limit: '51' }, { limit: '01' }, { limit: ['1'] }, { cursor: 's1.1.x' }, { cursor: `i1.99999999999999999.${A}` }, { status: 'ACTIVE' }, { outro: '1' }]) {
      expect(() => parseRunListQuery(query)).toThrow(InvalidIntegrityQueryError);
    }
    expect(() => parseHoldListQuery({ status: 'OPEN' })).toThrow(InvalidIntegrityQueryError);
  });

  it('identificadores: execução malformada é NOT_FOUND; conta malformada é INVALID_INPUT', () => {
    expect(parseRunId(A)).toBe(A);
    expect(() => parseRunId('x')).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    expect(() => parseAccountId(A.toUpperCase())).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('justificativa: 10 a 200 caracteres sem controle, aparada; mensagem sem o texto recebido', () => {
    expect(parseJustification('  Conferido depois da investigação  ')).toBe('Conferido depois da investigação');
    for (const raw of ['curta', 'x'.repeat(201), 'linha\nquebrada longa', 42, null, `${'a'.repeat(9)}\u0000`]) {
      const attempt = () => parseJustification(raw);
      expect(attempt).toThrow(IntegrityError);
      expect(attempt).toThrow(expect.objectContaining({ code: 'INVALID_JUSTIFICATION' }));
    }
    try {
      parseJustification('segredo');
    } catch (error) {
      expect((error as Error).message).not.toContain('segredo');
    }
  });
});
