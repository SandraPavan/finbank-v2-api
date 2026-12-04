// Execução recorrente do PIX Automático (DEV-057): revalidação pura antes do compromisso e tradução das recusas do
// núcleo financeiro em resultado. O dinheiro se move só pelo PaymentExecution; aqui só se decide.
import { createHash } from 'node:crypto';
import type { BusinessDate } from '../../simulation-clock/domain/business-date.js';
import type { AuthorizationStatus } from './authorization.js';
import { eligibilityOn, type OccurrenceStatus } from './occurrence.js';

/** Motivos de rejeição de negócio: terminais, nunca tentados de novo (baseline 04 §22; D55). */
export const EXECUTION_REJECTIONS = ['INSUFFICIENT_FUNDS', 'PAYER_ACCOUNT_BLOCKED', 'RECEIVER_ACCOUNT_BLOCKED', 'PAYER_UNAVAILABLE', 'RECEIVER_UNAVAILABLE'] as const;
export type ExecutionRejection = (typeof EXECUTION_REJECTIONS)[number];

/** Estado lido na transação de compromisso, sob as travas. */
export interface ExecutionSnapshot {
  readonly status: OccurrenceStatus;
  readonly dueDate: BusinessDate;
  readonly today: BusinessDate;
  readonly authorizationStatus: AuthorizationStatus;
  readonly endDate: BusinessDate | null;
  readonly amountCents: bigint;
  readonly approvedLimitCents: bigint | null;
  readonly payerActive: boolean;
  readonly receiverActive: boolean;
}

export type ExecutionDecision =
  | { readonly kind: 'EXECUTE' }
  /** Não está mais DUE (cancelada, retrocesso do relógio): nada a gravar. */
  | { readonly kind: 'NOT_DUE' }
  | { readonly kind: 'REJECT'; readonly reason: ExecutionRejection };

/** Estado que o banco não deveria permitir: falha técnica, nunca resultado financeiro. */
export class InconsistentExecutionError extends Error {
  constructor() {
    super('Estado da ocorrência incoerente para execução.');
    this.name = 'InconsistentExecutionError';
  }
}

/**
 * Revalidação antes do compromisso (§19, §20): ocorrência DUE pela data vigente; autorização ACTIVE ou EXPIRED com o
 * vencimento até a data final (D46); valor positivo e até o limite; pagador e recebedor ativos (D55). A chave do
 * pagador não é revalidada (D54). Contas, saldo e integridade são conferidos pelo PaymentExecution.
 */
export function decideExecution(snapshot: ExecutionSnapshot): ExecutionDecision {
  if (snapshot.status !== 'DUE' || eligibilityOn(snapshot.dueDate, snapshot.today) !== 'DUE') {
    return { kind: 'NOT_DUE' };
  }
  const vigent =
    snapshot.authorizationStatus === 'ACTIVE' ||
    (snapshot.authorizationStatus === 'EXPIRED' && snapshot.endDate !== null && snapshot.dueDate <= snapshot.endDate);
  if (!vigent || snapshot.approvedLimitCents === null || snapshot.amountCents <= 0n || snapshot.amountCents > snapshot.approvedLimitCents) {
    throw new InconsistentExecutionError();
  }
  if (!snapshot.payerActive) {
    return { kind: 'REJECT', reason: 'PAYER_UNAVAILABLE' };
  }
  if (!snapshot.receiverActive) {
    return { kind: 'REJECT', reason: 'RECEIVER_UNAVAILABLE' };
  }
  return { kind: 'EXECUTE' };
}

/**
 * Recusa do núcleo: rejeição de negócio, espera pelo bloqueio de integridade (D52) ou falha técnica (null).
 * `side` é o lado informado pelo núcleo (`debit`, `credit`, `workspace`).
 */
export function refusalOutcome(code: string, side: string | undefined): { readonly kind: 'REJECT'; readonly reason: ExecutionRejection } | { readonly kind: 'HOLD' } | null {
  switch (code) {
    case 'INSUFFICIENT_FUNDS':
      return { kind: 'REJECT', reason: 'INSUFFICIENT_FUNDS' };
    case 'ACCOUNT_BLOCKED':
      return { kind: 'REJECT', reason: side === 'debit' ? 'PAYER_ACCOUNT_BLOCKED' : 'RECEIVER_ACCOUNT_BLOCKED' };
    case 'INTEGRITY_HOLD':
      return { kind: 'HOLD' };
    default:
      return null;
  }
}

/**
 * Chave da operação no núcleo, derivada da ocorrência: a repetição devolve a mesma operação, sem nova movimentação.
 * O gatilho da ocorrência confere a mesma derivação ao gravar COMPLETED (migração 20261218000000).
 */
export function executionOperationKey(occurrenceId: string): string {
  return createHash('sha256').update(`pix-automatic|${occurrenceId}`).digest('hex');
}
