// Reconciliação que bloqueia (DEV-044): o facilitador vinculado ou o operador reconciliam; divergências criam bloqueios
// de integridade (D18); só o operador libera, depois de uma reconciliação nova consistente para o escopo (D17).
// Nenhum saldo ou lançamento é corrigido: o reparo é futuro.
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import { parseWorkspaceAlias } from '../../identity/domain/workspace-alias.js';
import { holdsFor, type ReleaseTarget } from '../domain/integrity-hold.js';
import {
  encodeListCursor,
  type HoldView,
  IntegrityError,
  parseHoldListQuery,
  parseJustification,
  parseRunId,
  parseRunListQuery,
  type RunView,
  toDivergenceView,
} from '../domain/integrity-view.js';
import { reconcile, type ReconciliationReport } from '../domain/reconciliation.js';
import type { IntegrityStore, RunActor, StoredHold, StoredRun } from './integrity.store.js';
import type { ReconciliationReader } from './reconciliation.reader.js';

export interface ReconciliationOutcome {
  readonly run: RunView;
  /** Bloqueios criados por esta execução; os já ativos não se repetem. */
  readonly createdHolds: readonly HoldView[];
}

export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

export interface ReleaseOutcome {
  readonly hold: HoldView;
  readonly run: RunView;
}

/** Listagem do operador: os mais recentes primeiro. */
export const OPERATOR_HOLD_LIST_LIMIT = 50;

export class IntegrityService {
  constructor(
    private readonly reader: ReconciliationReader,
    private readonly store: IntegrityStore,
  ) {}

  /** Facilitador vinculado: o workspace é o confirmado pela guarda e reconferido na transação de escrita. */
  reconcileAsFacilitator(access: WorkspaceAccess, correlationId: string): Promise<ReconciliationOutcome> {
    return this.check(access.workspaceId, { type: 'FACILITATOR', access }, correlationId);
  }

  async reconcileAsOperator(rawAlias: unknown, correlationId: string): Promise<ReconciliationOutcome> {
    return this.check(await this.workspaceOf(rawAlias), { type: 'OPERATOR' }, correlationId);
  }

  async listRuns(access: WorkspaceAccess, query: Readonly<Record<string, unknown>>): Promise<Page<RunView>> {
    const { limit, after } = parseRunListQuery(query);
    const rows = await this.store.listRuns(access.workspaceId, { limit: limit + 1, after });
    const page = rows.slice(0, limit);
    const customers = await this.customers(access.workspaceId, page);
    const last = page.at(-1);
    return Object.freeze({
      items: Object.freeze(page.map((run) => runView(run, customers))),
      nextCursor: rows.length > limit && last !== undefined ? encodeListCursor({ createdAt: last.createdAt, id: last.id }) : null,
    });
  }

  async run(access: WorkspaceAccess, rawRunId: unknown): Promise<RunView> {
    const run = await this.store.findRun(access.workspaceId, parseRunId(rawRunId));
    if (run === null) {
      throw new IntegrityError('NOT_FOUND');
    }
    return runView(run, await this.customers(access.workspaceId, [run]));
  }

  async listHolds(access: WorkspaceAccess, query: Readonly<Record<string, unknown>>): Promise<Page<HoldView>> {
    const { limit, after, status } = parseHoldListQuery(query);
    const rows = await this.store.listHolds(access.workspaceId, { limit: limit + 1, after, status });
    const page = rows.slice(0, limit);
    const customers = await this.store.customersOf(access.workspaceId, accountsOfHolds(page));
    const last = page.at(-1);
    return Object.freeze({
      items: Object.freeze(page.map((hold) => holdView(hold, customers))),
      nextCursor: rows.length > limit && last !== undefined ? encodeListCursor({ createdAt: last.createdAt, id: last.id }) : null,
    });
  }

  /** Operador: bloqueios ativos e encerrados mais recentes da turma. */
  async holdsAsOperator(rawAlias: unknown): Promise<readonly HoldView[]> {
    const workspaceId = await this.workspaceOf(rawAlias);
    const rows = await this.store.listHolds(workspaceId, { limit: OPERATOR_HOLD_LIST_LIMIT, after: null, status: null });
    const customers = await this.store.customersOf(workspaceId, accountsOfHolds(rows));
    return Object.freeze(rows.map((hold) => holdView(hold, customers)));
  }

  /** D17: reconciliação nova; libera só se o escopo estiver consistente, com justificativa; senão mantém o bloqueio. */
  async releaseAsOperator(rawAlias: unknown, target: ReleaseTarget, rawJustification: unknown, correlationId: string): Promise<ReleaseOutcome> {
    const justification = parseJustification(rawJustification);
    const workspaceId = await this.workspaceOf(rawAlias);
    const report = await this.snapshot(workspaceId);
    const result = await this.store.release({ workspaceId, target, report, justification, correlationId });
    switch (result.kind) {
      case 'RELEASED': {
        const customers = await this.store.customersOf(workspaceId, accountsOfHolds([result.hold]));
        return Object.freeze({ hold: holdView(result.hold, customers), run: runView(result.run, customers) });
      }
      case 'DIVERGENT':
        throw new IntegrityError('SCOPE_DIVERGENT');
      case 'NO_HOLD':
        throw new IntegrityError('HOLD_NOT_FOUND');
    }
  }

  private async check(workspaceId: string, actor: RunActor, correlationId: string): Promise<ReconciliationOutcome> {
    const report = await this.snapshot(workspaceId);
    const result = await this.store.recordCheck({ workspaceId, actor, report, holds: holdsFor(report), correlationId });
    if (result.kind === 'DENIED') {
      throw new IntegrityError('ACCESS_LOST');
    }
    if (result.kind === 'ARCHIVED') {
      throw new IntegrityError('WORKSPACE_ARCHIVED');
    }
    const customers = await this.store.customersOf(workspaceId, [...accountsOfRuns([result.run]), ...accountsOfHolds(result.createdHolds)]);
    return Object.freeze({
      run: runView(result.run, customers),
      createdHolds: Object.freeze(result.createdHolds.map((hold) => holdView(hold, customers))),
    });
  }

  private async snapshot(workspaceId: string): Promise<ReconciliationReport> {
    const snapshot = await this.reader.readSnapshot(workspaceId);
    if (snapshot === null) {
      throw new IntegrityError('WORKSPACE_NOT_FOUND');
    }
    return reconcile(workspaceId, snapshot);
  }

  private async workspaceOf(rawAlias: unknown): Promise<string> {
    const workspaceId = await this.store.workspaceByAlias(parseWorkspaceAlias(rawAlias));
    if (workspaceId === null) {
      throw new IntegrityError('WORKSPACE_NOT_FOUND');
    }
    return workspaceId;
  }

  private customers(workspaceId: string, runs: readonly StoredRun[]): Promise<ReadonlyMap<string, string>> {
    return this.store.customersOf(workspaceId, accountsOfRuns(runs));
  }
}

function accountsOfRuns(runs: readonly StoredRun[]): string[] {
  const ids = new Set<string>();
  for (const run of runs) {
    for (const divergence of run.divergences) {
      if (divergence.type === 'BALANCE_MISMATCH') {
        ids.add(divergence.accountId);
      } else if (divergence.type === 'UNBALANCED_OPERATION') {
        divergence.accountIds.forEach((id) => ids.add(id));
      }
    }
  }
  return [...ids];
}

function accountsOfHolds(holds: readonly StoredHold[]): string[] {
  return [...new Set(holds.flatMap((hold) => (hold.accountId === null ? [] : [hold.accountId])))];
}

function runView(run: StoredRun, customers: ReadonlyMap<string, string>): RunView {
  return Object.freeze({
    runId: run.id,
    workspaceId: run.workspaceId,
    purpose: run.purpose,
    triggeredBy: run.actorType === 'OPERATOR' ? 'OPERATOR' : 'FACILITATOR',
    consistent: run.consistent,
    accountCount: run.accountCount,
    operationCount: run.operationCount,
    divergences: Object.freeze(run.divergences.map((divergence) => toDivergenceView(divergence, customers))),
    createdAt: run.createdAt.toISOString(),
  });
}

function holdView(hold: StoredHold, customers: ReadonlyMap<string, string>): HoldView {
  return Object.freeze({
    holdId: hold.id,
    scope: hold.scope,
    accountId: hold.accountId,
    customerId: hold.accountId === null ? null : (customers.get(hold.accountId) ?? null),
    reason: hold.reason,
    originRunId: hold.originRunId,
    createdAt: hold.createdAt.toISOString(),
    status: hold.releasedAt === null ? 'ACTIVE' : 'RELEASED',
    releasedAt: hold.releasedAt === null ? null : hold.releasedAt.toISOString(),
    releaseRunId: hold.releaseRunId,
    releaseJustification: hold.releaseJustification,
  });
}
