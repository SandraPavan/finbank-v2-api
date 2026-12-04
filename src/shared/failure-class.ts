// Classe neutra de uma falha técnica pela marca do banco ou do driver (SQLSTATE, código do Prisma), sem a mensagem.
// Compartilhada pela recuperação do PIX Automático (DEV-058) e pela entrega da outbox (DEV-059). Sem dependências.

/** Classes da falha técnica; as três primeiras são transitórias. */
export const FAILURE_CLASSES = ['DATABASE_UNAVAILABLE', 'CONTENTION', 'TIMEOUT', 'INCONSISTENT_STATE', 'CONSTRAINT_VIOLATION', 'UNKNOWN'] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

/** Marca do adaptador para estado que o banco deveria impedir. */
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
