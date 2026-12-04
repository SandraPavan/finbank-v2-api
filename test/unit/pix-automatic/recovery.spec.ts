// Recuperação do PIX Automático (DEV-058): classe neutra da falha pela marca técnica e próximo passo da série (D56, D57).
import { describe, expect, it } from 'vitest';
import { classifyFailure, isTransient, nextStep, type RecoveryPolicy } from '../../../src/pix-automatic/domain/recovery.js';

const POLICY: RecoveryPolicy = { attempts: 3, firstDelaySeconds: 60, nextDelaySeconds: 300, windowSeconds: 86_400 };

describe('classifyFailure', () => {
  it.each([
    ['08006', 'DATABASE_UNAVAILABLE'], ['08000', 'DATABASE_UNAVAILABLE'], ['57P01', 'DATABASE_UNAVAILABLE'], ['53300', 'DATABASE_UNAVAILABLE'],
    ['P1001', 'DATABASE_UNAVAILABLE'], ['P1017', 'DATABASE_UNAVAILABLE'], ['ConnectionClosed', 'DATABASE_UNAVAILABLE'],
    ['40001', 'CONTENTION'], ['40P01', 'CONTENTION'], ['55P03', 'CONTENTION'], ['P2034', 'CONTENTION'], ['TransactionWriteConflict', 'CONTENTION'],
    ['57014', 'TIMEOUT'], ['P2024', 'TIMEOUT'], ['P2028', 'TIMEOUT'], ['SocketTimeout', 'TIMEOUT'],
    ['INCONSISTENT_STATE', 'INCONSISTENT_STATE'],
    ['23505', 'CONSTRAINT_VIOLATION'], ['23514', 'CONSTRAINT_VIOLATION'], ['23P01', 'CONSTRAINT_VIOLATION'],
    ['42P01', 'UNKNOWN'], ['P2002', 'UNKNOWN'], ['XX000', 'UNKNOWN'], [undefined, 'UNKNOWN'],
  ] as const)('%s → %s', (code, expected) => {
    expect(classifyFailure(code)).toBe(expected);
  });

  it('só indisponibilidade, contenção e tempo esgotado são transitórios; desconhecido é permanente', () => {
    expect(['DATABASE_UNAVAILABLE', 'CONTENTION', 'TIMEOUT'].every((c) => isTransient(c as never))).toBe(true);
    expect(['INCONSISTENT_STATE', 'CONSTRAINT_VIOLATION', 'UNKNOWN'].some((c) => isTransient(c as never))).toBe(false);
  });
});

describe('nextStep', () => {
  it('primeira falha transitória: nova tentativa depois do primeiro intervalo; as seguintes, do intervalo seguinte', () => {
    expect(nextStep(POLICY, { failedAttempts: 0, secondsSinceFirstFailure: 0 }, 'CONTENTION')).toEqual({ kind: 'RETRY', delaySeconds: 60 });
    expect(nextStep(POLICY, { failedAttempts: 1, secondsSinceFirstFailure: 61 }, 'TIMEOUT')).toEqual({ kind: 'RETRY', delaySeconds: 300 });
  });

  it('última tentativa esgotada suspende (EXHAUSTED), nunca rejeita', () => {
    expect(nextStep(POLICY, { failedAttempts: 2, secondsSinceFirstFailure: 400 }, 'DATABASE_UNAVAILABLE')).toEqual({ kind: 'SUSPEND', reason: 'EXHAUSTED' });
    expect(nextStep({ ...POLICY, attempts: 1 }, { failedAttempts: 0, secondsSinceFirstFailure: 0 }, 'CONTENTION')).toEqual({ kind: 'SUSPEND', reason: 'EXHAUSTED' });
  });

  it('falha permanente suspende na primeira vez (PERMANENT)', () => {
    for (const failure of ['INCONSISTENT_STATE', 'CONSTRAINT_VIOLATION', 'UNKNOWN'] as const) {
      expect(nextStep(POLICY, { failedAttempts: 0, secondsSinceFirstFailure: 0 }, failure)).toEqual({ kind: 'SUSPEND', reason: 'PERMANENT' });
    }
  });

  it('janela contada da primeira falha (D57): vencida suspende (WINDOW); limite exato já vence', () => {
    const policy = { ...POLICY, attempts: 10 };
    expect(nextStep(policy, { failedAttempts: 1, secondsSinceFirstFailure: 86_399 }, 'CONTENTION')).toEqual({ kind: 'RETRY', delaySeconds: 300 });
    expect(nextStep(policy, { failedAttempts: 1, secondsSinceFirstFailure: 86_400 }, 'CONTENTION')).toEqual({ kind: 'SUSPEND', reason: 'WINDOW' });
    // Sem falha anterior não há janela: nunca tentada é sempre processada.
    expect(nextStep(policy, { failedAttempts: 0, secondsSinceFirstFailure: 999_999 }, 'CONTENTION')).toEqual({ kind: 'RETRY', delaySeconds: 60 });
  });
});
