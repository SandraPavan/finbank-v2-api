// Recuperação do PIX Automático (DEV-058): classe neutra da falha técnica e próximo passo da série de tentativas.
// Falha técnica nunca é resultado financeiro: ou a ocorrência é tentada de novo depois do intervalo, ou fica suspensa até
// o facilitador (D56). Tempos sempre pelo relógio real, lidos do banco pelo adaptador.

import { type FailureClass, isTransient } from '../../shared/failure-class.js';

export { classifyFailure, FAILURE_CLASSES, type FailureClass, INCONSISTENT_STATE_CODE, isTransient } from '../../shared/failure-class.js';

/** Motivos da suspensão: tentativas esgotadas, falha permanente ou janela de recuperação vencida (D57). */
export const SUSPENSION_REASONS = ['EXHAUSTED', 'PERMANENT', 'WINDOW'] as const;
export type SuspensionReason = (typeof SUSPENSION_REASONS)[number];

/** Parâmetros por ambiente (D58); valores iniciais do v0.9.3 §22.2. */
export interface RecoveryPolicy {
  readonly attempts: number;
  readonly firstDelaySeconds: number;
  /** Intervalo depois da segunda falha e das seguintes. */
  readonly nextDelaySeconds: number;
  readonly windowSeconds: number;
}

/** Série antes desta falha: tentativas já falhadas e segundos desde a primeira falha da série (0 se não houve). */
export interface SeriesState {
  readonly failedAttempts: number;
  readonly secondsSinceFirstFailure: number;
}

export type RecoveryStep = { readonly kind: 'RETRY'; readonly delaySeconds: number } | { readonly kind: 'SUSPEND'; readonly reason: SuspensionReason };

/**
 * Próximo passo depois de uma falha: permanente suspende; transitória na última tentativa suspende por esgotamento;
 * transitória fora da janela (contada da primeira falha, D57) suspende pela janela; senão, nova tentativa depois do
 * intervalo (o primeiro depois da primeira falha, o seguinte depois das demais).
 */
export function nextStep(policy: RecoveryPolicy, series: SeriesState, failure: FailureClass): RecoveryStep {
  if (!isTransient(failure)) {
    return { kind: 'SUSPEND', reason: 'PERMANENT' };
  }
  const attempt = series.failedAttempts + 1;
  if (attempt >= policy.attempts) {
    return { kind: 'SUSPEND', reason: 'EXHAUSTED' };
  }
  if (series.failedAttempts > 0 && series.secondsSinceFirstFailure >= policy.windowSeconds) {
    return { kind: 'SUSPEND', reason: 'WINDOW' };
  }
  return { kind: 'RETRY', delaySeconds: attempt === 1 ? policy.firstDelaySeconds : policy.nextDelaySeconds };
}
