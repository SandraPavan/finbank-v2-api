// Processamento do PIX Automático pelo worker (DEV-056): regras puras da reivindicação e da pausa por workspace.
// A reivindicação nunca é compromisso financeiro (§20); nesta versão, nada a partir dela movimenta saldo.

/** Identidade do worker gravada na reivindicação: só letras, dígitos, `_` e `-`, de 8 a 64 caracteres. */
export const WORKER_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export function isWorkerId(value: unknown): value is string {
  return typeof value === 'string' && WORKER_ID_PATTERN.test(value);
}

/** Reivindicação vigente de uma ocorrência `DUE`; o token cresce a cada nova reivindicação da mesma ocorrência. */
export interface Claim {
  readonly occurrenceId: string;
  readonly workspaceId: string;
  readonly fencingToken: bigint;
  readonly clockRevision: number;
}

/** Pedido de pausa ou retomada sobre o estado vigente: igual ao vigente é repetição, sem nova revisão. */
export function pauseChange(current: boolean, desired: boolean): 'REPLAY' | 'APPLY' {
  return current === desired ? 'REPLAY' : 'APPLY';
}

/** Lote do ciclo: o próprio processamento do workspace ou o motivo de não processar. */
export type WorkspaceSkip = 'PAUSED' | 'ARCHIVED';
