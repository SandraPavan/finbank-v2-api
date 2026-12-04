// Recuperação do PIX Automático (DEV-058): classe neutra da falha técnica e próximo passo da série de tentativas.
// Falha técnica nunca é resultado financeiro: ou a ocorrência é tentada de novo depois do intervalo, ou fica suspensa até
// o facilitador (D56). Tempos sempre pelo relógio real, lidos do banco pelo adaptador.

/** Classes da falha técnica; as três primeiras são transitórias. */
export const FAILURE_CLASSES = ['DATABASE_UNAVAILABLE', 'CONTENTION', 'TIMEOUT', 'INCONSISTENT_STATE', 'CONSTRAINT_VIOLATION', 'UNKNOWN'] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

/** Motivos da suspensão: tentativas esgotadas, falha permanente ou janela de recuperação vencida (D57). */
export const SUSPENSION_REASONS = ['EXHAUSTED', 'PERMANENT', 'WINDOW'] as const;
export type SuspensionReason = (typeof SUSPENSION_REASONS)[number];

/** Marca do adaptador para estado que o banco deveria impedir (inclui operação já existente para ocorrência DUE). */
export const INCONSISTENT_STATE_CODE = 'INCONSISTENT_STATE';

const TRANSIENT: ReadonlySet<FailureClass> = new Set(['DATABASE_UNAVAILABLE', 'CONTENTION', 'TIMEOUT']);

const UNAVAILABLE_CODES = new Set(['57P01', '57P02', '57P03', '53300', 'P1001', 'P1002', 'P1017', 'DatabaseNotReachable', 'ConnectionClosed', 'TooManyConnections']);
const CONTENTION_CODES = new Set(['40001', '40P01', '55P03', 'P2034', 'TransactionWriteConflict']);
const TIMEOUT_CODES = new Set(['57014', 'P2024', 'P2028', 'SocketTimeout']);

export function isTransient(failure: FailureClass): boolean {
  return TRANSIENT.has(failure);
}

/**
 * Classe pela marca técnica (SQLSTATE do PostgreSQL, código do Prisma ou do driver), sem a mensagem. Desconhecido é
 * permanente: na dúvida, não repetir sozinho e deixar a decisão ao facilitador.
 */
export function classifyFailure(code: string | undefined): FailureClass {
  if (code === undefined) {
    return 'UNKNOWN';
  }
  if (code === INCONSISTENT_STATE_CODE) {
    return 'INCONSISTENT_STATE';
  }
  if (code.startsWith('08') || UNAVAILABLE_CODES.has(code)) {
    return 'DATABASE_UNAVAILABLE';
  }
  if (CONTENTION_CODES.has(code)) {
    return 'CONTENTION';
  }
  if (TIMEOUT_CODES.has(code)) {
    return 'TIMEOUT';
  }
  if (code.startsWith('23')) {
    return 'CONSTRAINT_VIOLATION';
  }
  return 'UNKNOWN';
}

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
