import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import type { DivergenceType, HoldDraft, HoldScope, ReleaseTarget } from '../domain/integrity-hold.js';
import type { HoldListQuery, ListQuery, RunPurpose } from '../domain/integrity-view.js';
import type { Divergence, ReconciliationReport } from '../domain/reconciliation.js';

/** Quem disparou: o facilitador vinculado (reconferido na transação) ou o operador, sem identidade. */
export type RunActor = { readonly type: 'OPERATOR' } | { readonly type: 'FACILITATOR'; readonly access: WorkspaceAccess };

export interface StoredRun {
  readonly id: string;
  readonly workspaceId: string;
  readonly purpose: RunPurpose;
  readonly actorType: 'OPERATOR' | 'IDENTITY';
  readonly consistent: boolean;
  readonly accountCount: number;
  readonly operationCount: number;
  readonly divergences: readonly Divergence[];
  readonly createdAt: Date;
}

export interface StoredHold {
  readonly id: string;
  readonly scope: HoldScope;
  readonly accountId: string | null;
  readonly reason: DivergenceType;
  readonly originRunId: string;
  readonly createdAt: Date;
  readonly releasedAt: Date | null;
  readonly releaseRunId: string | null;
  readonly releaseJustification: string | null;
}

export interface RecordCheckInput {
  readonly workspaceId: string;
  readonly actor: RunActor;
  readonly report: ReconciliationReport;
  readonly holds: readonly HoldDraft[];
  readonly correlationId: string;
}

export type RecordCheckResult =
  | { readonly kind: 'RECORDED'; readonly run: StoredRun; readonly createdHolds: readonly StoredHold[] }
  | { readonly kind: 'DENIED' }
  /** Turma arquivada (DEV-075): só consulta, nenhuma evidência nova. */
  | { readonly kind: 'ARCHIVED' };

export interface ReleaseInput {
  readonly workspaceId: string;
  readonly target: ReleaseTarget;
  /** Reconciliação nova, lida num snapshot antes da transação de liberação. */
  readonly report: ReconciliationReport;
  readonly justification: string;
  readonly correlationId: string;
}

export type ReleaseResult =
  | { readonly kind: 'RELEASED'; readonly hold: StoredHold; readonly run: StoredRun }
  | { readonly kind: 'DIVERGENT'; readonly run: StoredRun }
  | { readonly kind: 'NO_HOLD' };

/** Porta de persistência da reconciliação que bloqueia. Nunca escreve saldo, lançamento ou operação. */
export interface IntegrityStore {
  /** Workspace pelo código da turma (operador); null se não existe. */
  workspaceByAlias(alias: string): Promise<string | null>;
  /**
   * Numa transação de escrita, depois do snapshot: reconfere o facilitador, trava como as movimentações (congelamento:
   * trava exclusiva do workspace; contas: as linhas, em ordem de id), grava a evidência, cria os bloqueios que ainda não
   * estão ativos e audita.
   */
  recordCheck(input: RecordCheckInput): Promise<RecordCheckResult>;
  /**
   * Liberação pelo operador: trava o escopo, grava a evidência da reconciliação nova, confere de novo o escopo sob a trava
   * e só então marca o bloqueio como liberado. Divergência mantém o bloqueio (evidência e auditoria ficam).
   */
  release(input: ReleaseInput): Promise<ReleaseResult>;
  listRuns(workspaceId: string, query: ListQuery): Promise<readonly StoredRun[]>;
  findRun(workspaceId: string, runId: string): Promise<StoredRun | null>;
  listHolds(workspaceId: string, query: HoldListQuery): Promise<readonly StoredHold[]>;
  /** Cliente de cada conta do workspace informada que tem cliente. */
  customersOf(workspaceId: string, accountIds: readonly string[]): Promise<ReadonlyMap<string, string>>;
}
