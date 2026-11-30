// Bloqueio de integridade (DEV-044): alcance de cada divergência (D18), conferência do escopo antes da liberação (D17)
// e formato da evidência gravada. Puro: sem relógio, banco ou logs. Nenhuma correção de saldo ou lançamento.
import type { Divergence, ReconciliationReport } from './reconciliation.js';

export type HoldScope = 'ACCOUNT' | 'WORKSPACE';
export type DivergenceType = Divergence['type'];

/** Bloqueio a criar: conta (saldo diferente do ledger ou operação desequilibrada) ou workspace (total diferente de zero). */
export type HoldDraft =
  | { readonly scope: 'ACCOUNT'; readonly accountId: string; readonly reason: 'BALANCE_MISMATCH' | 'UNBALANCED_OPERATION' }
  | { readonly scope: 'WORKSPACE'; readonly reason: 'WORKSPACE_TOTAL_NONZERO' };

/** O que o operador libera. */
export type ReleaseTarget = { readonly scope: 'ACCOUNT'; readonly accountId: string } | { readonly scope: 'WORKSPACE' };

/**
 * D18: saldo diferente do ledger bloqueia aquela conta; operação desequilibrada, as contas da operação; total do workspace
 * diferente de zero congela o workspace inteiro. Uma conta aparece uma vez, com o primeiro motivo encontrado.
 */
export function holdsFor(report: ReconciliationReport): readonly HoldDraft[] {
  const accounts = new Map<string, HoldDraft & { scope: 'ACCOUNT' }>();
  const drafts: HoldDraft[] = [];
  const hold = (accountId: string, reason: 'BALANCE_MISMATCH' | 'UNBALANCED_OPERATION'): void => {
    if (!accounts.has(accountId)) {
      const draft = Object.freeze({ scope: 'ACCOUNT' as const, accountId, reason });
      accounts.set(accountId, draft);
      drafts.push(draft);
    }
  };
  let workspace = false;
  for (const divergence of report.divergences) {
    switch (divergence.type) {
      case 'BALANCE_MISMATCH':
        hold(divergence.accountId, 'BALANCE_MISMATCH');
        break;
      case 'UNBALANCED_OPERATION':
        for (const accountId of divergence.accountIds) {
          hold(accountId, 'UNBALANCED_OPERATION');
        }
        break;
      case 'WORKSPACE_TOTAL_NONZERO':
        workspace = true;
        break;
    }
  }
  if (workspace) {
    drafts.push(Object.freeze({ scope: 'WORKSPACE', reason: 'WORKSPACE_TOTAL_NONZERO' }));
  }
  return Object.freeze(drafts);
}

/** D17: o workspace só se libera com a reconciliação inteira consistente; a conta, sem divergência que a cite. */
export function scopeConsistent(report: ReconciliationReport, target: ReleaseTarget): boolean {
  if (target.scope === 'WORKSPACE') {
    return report.consistent;
  }
  return !report.divergences.some((divergence) => divergenceCites(divergence, target.accountId));
}

function divergenceCites(divergence: Divergence, accountId: string): boolean {
  switch (divergence.type) {
    case 'BALANCE_MISMATCH':
      return divergence.accountId === accountId;
    case 'UNBALANCED_OPERATION':
      return divergence.accountIds.includes(accountId);
    case 'WORKSPACE_TOTAL_NONZERO':
      return false;
  }
}

/** Divergência como fica gravada na evidência: centavos em texto decimal, para não perder precisão. */
export type StoredDivergence =
  | { readonly type: 'BALANCE_MISMATCH'; readonly accountId: string; readonly recordedCents: string; readonly ledgerCents: string }
  | {
      readonly type: 'UNBALANCED_OPERATION';
      readonly operationId: string;
      readonly entryCount: number;
      readonly sumCents: string;
      readonly accountIds: readonly string[];
    }
  | { readonly type: 'WORKSPACE_TOTAL_NONZERO'; readonly totalCents: string };

export function toStoredDivergences(divergences: readonly Divergence[]): StoredDivergence[] {
  return divergences.map((divergence): StoredDivergence => {
    switch (divergence.type) {
      case 'BALANCE_MISMATCH':
        return {
          type: divergence.type,
          accountId: divergence.accountId,
          recordedCents: divergence.recordedCents.toString(10),
          ledgerCents: divergence.ledgerCents.toString(10),
        };
      case 'UNBALANCED_OPERATION':
        return {
          type: divergence.type,
          operationId: divergence.operationId,
          entryCount: divergence.entryCount,
          sumCents: divergence.sumCents.toString(10),
          accountIds: [...divergence.accountIds],
        };
      case 'WORKSPACE_TOTAL_NONZERO':
        return { type: divergence.type, totalCents: divergence.totalCents.toString(10) };
    }
  });
}

/** Erro de dado gravado fora do formato: nunca apresentado. */
export class StoredDivergenceError extends Error {
  constructor() {
    super('Evidência de reconciliação fora do formato esperado.');
    this.name = 'StoredDivergenceError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CENTS = /^-?(0|[1-9][0-9]{0,30})$/;

function cents(raw: unknown): bigint {
  if (typeof raw !== 'string' || !CENTS.test(raw)) {
    throw new StoredDivergenceError();
  }
  return BigInt(raw);
}

function uuid(raw: unknown): string {
  if (typeof raw !== 'string' || !UUID.test(raw)) {
    throw new StoredDivergenceError();
  }
  return raw;
}

/** Lê a evidência gravada de volta, conferindo o formato. */
export function fromStoredDivergences(raw: unknown): Divergence[] {
  if (!Array.isArray(raw)) {
    throw new StoredDivergenceError();
  }
  return raw.map((item: unknown): Divergence => {
    if (typeof item !== 'object' || item === null) {
      throw new StoredDivergenceError();
    }
    const record = item as Record<string, unknown>;
    switch (record['type']) {
      case 'BALANCE_MISMATCH':
        return { type: 'BALANCE_MISMATCH', accountId: uuid(record['accountId']), recordedCents: cents(record['recordedCents']), ledgerCents: cents(record['ledgerCents']) };
      case 'UNBALANCED_OPERATION': {
        const entryCount = record['entryCount'];
        const accountIds = record['accountIds'];
        if (typeof entryCount !== 'number' || !Number.isSafeInteger(entryCount) || entryCount < 0 || !Array.isArray(accountIds)) {
          throw new StoredDivergenceError();
        }
        return { type: 'UNBALANCED_OPERATION', operationId: uuid(record['operationId']), entryCount, sumCents: cents(record['sumCents']), accountIds: accountIds.map(uuid) };
      }
      case 'WORKSPACE_TOTAL_NONZERO':
        return { type: 'WORKSPACE_TOTAL_NONZERO', totalCents: cents(record['totalCents']) };
      default:
        throw new StoredDivergenceError();
    }
  });
}
