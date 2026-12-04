// Execução recorrente do PIX Automático (DEV-057): revalidação pura antes do compromisso, tradução das recusas do
// núcleo e chave de operação estável por ocorrência.
import { describe, expect, it } from 'vitest';
import {
  decideExecution,
  type ExecutionSnapshot,
  executionOperationKey,
  InconsistentExecutionError,
  refusalOutcome,
} from '../../../src/pix-automatic/domain/execution.js';
import { parseBusinessDate } from '../../../src/simulation-clock/domain/business-date.js';

const snapshot = (change: Partial<ExecutionSnapshot> = {}): ExecutionSnapshot => ({
  status: 'DUE',
  dueDate: parseBusinessDate('2027-02-05'),
  today: parseBusinessDate('2027-02-05'),
  authorizationStatus: 'ACTIVE',
  endDate: null,
  amountCents: 1_000n,
  approvedLimitCents: 1_500n,
  payerActive: true,
  receiverActive: true,
  ...change,
});

describe('decideExecution', () => {
  it('DUE pela data vigente, autorização ativa, valor no limite e partes ativas: executa', () => {
    expect(decideExecution(snapshot())).toEqual({ kind: 'EXECUTE' });
    expect(decideExecution(snapshot({ today: parseBusinessDate('2027-03-01') }))).toEqual({ kind: 'EXECUTE' });
    expect(decideExecution(snapshot({ amountCents: 1_500n }))).toEqual({ kind: 'EXECUTE' });
  });

  it('não mais DUE (cancelada, agendada) ou vencimento depois da data vigente (retrocesso): nada a fazer', () => {
    for (const status of ['SCHEDULED', 'CANCELLED', 'COMPLETED', 'REJECTED'] as const) {
      expect(decideExecution(snapshot({ status })), status).toEqual({ kind: 'NOT_DUE' });
    }
    expect(decideExecution(snapshot({ today: parseBusinessDate('2027-02-04') }))).toEqual({ kind: 'NOT_DUE' });
  });

  it('autorização expirada ainda paga o que vence até a data final (D46)', () => {
    expect(decideExecution(snapshot({ authorizationStatus: 'EXPIRED', endDate: parseBusinessDate('2027-02-05') }))).toEqual({ kind: 'EXECUTE' });
    expect(() => decideExecution(snapshot({ authorizationStatus: 'EXPIRED', endDate: parseBusinessDate('2027-02-04') }))).toThrow(InconsistentExecutionError);
    expect(() => decideExecution(snapshot({ authorizationStatus: 'EXPIRED', endDate: null }))).toThrow(InconsistentExecutionError);
  });

  it('estado que o banco impede é falha técnica, nunca rejeição: autorização não vigente, sem limite, valor fora do limite', () => {
    for (const authorizationStatus of ['PENDING', 'REJECTED', 'CANCELLED'] as const) {
      expect(() => decideExecution(snapshot({ authorizationStatus })), authorizationStatus).toThrow(InconsistentExecutionError);
    }
    expect(() => decideExecution(snapshot({ approvedLimitCents: null }))).toThrow(InconsistentExecutionError);
    expect(() => decideExecution(snapshot({ amountCents: 1_501n }))).toThrow(InconsistentExecutionError);
    expect(() => decideExecution(snapshot({ amountCents: 0n }))).toThrow(InconsistentExecutionError);
  });

  it('identidade desativada rejeita, pagador antes do recebedor (D55)', () => {
    expect(decideExecution(snapshot({ payerActive: false }))).toEqual({ kind: 'REJECT', reason: 'PAYER_UNAVAILABLE' });
    expect(decideExecution(snapshot({ receiverActive: false }))).toEqual({ kind: 'REJECT', reason: 'RECEIVER_UNAVAILABLE' });
    expect(decideExecution(snapshot({ payerActive: false, receiverActive: false }))).toEqual({ kind: 'REJECT', reason: 'PAYER_UNAVAILABLE' });
  });

  it('não DUE vence sobre identidade desativada: nada é gravado numa ocorrência que não está vencida', () => {
    expect(decideExecution(snapshot({ status: 'CANCELLED', payerActive: false }))).toEqual({ kind: 'NOT_DUE' });
  });
});

describe('refusalOutcome', () => {
  it('saldo insuficiente e conta bloqueada são rejeições terminais, pelo lado informado', () => {
    expect(refusalOutcome('INSUFFICIENT_FUNDS', 'debit')).toEqual({ kind: 'REJECT', reason: 'INSUFFICIENT_FUNDS' });
    expect(refusalOutcome('ACCOUNT_BLOCKED', 'debit')).toEqual({ kind: 'REJECT', reason: 'PAYER_ACCOUNT_BLOCKED' });
    expect(refusalOutcome('ACCOUNT_BLOCKED', 'credit')).toEqual({ kind: 'REJECT', reason: 'RECEIVER_ACCOUNT_BLOCKED' });
  });

  it('bloqueio de integridade é espera, não rejeição (D52)', () => {
    expect(refusalOutcome('INTEGRITY_HOLD', 'debit')).toEqual({ kind: 'HOLD' });
    expect(refusalOutcome('INTEGRITY_HOLD', undefined)).toEqual({ kind: 'HOLD' });
  });

  it('demais recusas são falha técnica', () => {
    for (const code of ['IDEMPOTENCY_CONFLICT', 'WORKSPACE_ARCHIVED', 'ACCOUNT_NOT_FOUND', 'INVALID_AMOUNT', 'unknown']) {
      expect(refusalOutcome(code, 'debit'), code).toBeNull();
    }
  });
});

describe('executionOperationKey', () => {
  it('estável por ocorrência, distinta entre ocorrências, sem revelar o identificador', () => {
    const a = '11111111-1111-4111-8111-111111111111';
    const b = '22222222-2222-4222-8222-222222222222';
    expect(executionOperationKey(a)).toBe(executionOperationKey(a));
    expect(executionOperationKey(a)).not.toBe(executionOperationKey(b));
    expect(executionOperationKey(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(executionOperationKey(a)).not.toContain('1111');
  });
});
