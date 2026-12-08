// Processamento do PIX Automático (DEV-056): ciclo do worker por workspace (gera e atualiza a elegibilidade como a
// varredura, reivindica as ocorrências DUE e entrega cada reivindicação ao executor, que paga pelo PaymentExecution
// desde a DEV-057) e, para o facilitador vinculado, estado, pausa e retomada da própria turma. A reivindicação não é
// compromisso financeiro; o compromisso é a transação do executor.
import type { DefectSwitch } from '../../education/application/defect-switch.js';
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import { type Claim, pauseChange, type WorkspaceSkip } from '../domain/processing.js';
import { occurrenceVariant } from './occurrence-planning.js';
import { PixAutomaticAuthorizationError } from './pix-automatic-authorization.service.js';
import type { SyncCounts } from './pix-automatic-occurrence.service.js';

const EXECUTION_VARIANT = 'd-f0c0324afc6aa62e';

/**
 * Consulta da variante educacional da execução pelo ciclo do worker (DEV-082): uma vez por turma por ciclo, antes das
 * execuções, com a turma do ciclo. O executor só recebe o sinal.
 */
function executionVariant(defects: DefectSwitch, workspaceId: string): Promise<boolean> {
  return defects.isActive({ workspaceId }, 'PIX_AUTOMATIC_OCCURRENCE_EXECUTE', EXECUTION_VARIANT);
}

/** Pedido de ciclo imediato registrado pela varredura do facilitador (D50). */
export interface WakeRequest {
  readonly workspaceId: string;
  readonly correlationId: string;
}

export interface ClaimRequest {
  readonly workerId: string;
  readonly batch: number;
  readonly leaseSeconds: number;
  /** Janela de recuperação (D57): série com a primeira falha mais antiga que isso é suspensa antes de reivindicar. */
  readonly windowSeconds: number;
}

/** Porta do worker. Cada método é uma transação própria, com o workspace reconferido nela. */
export interface PixAutomaticProcessingStore {
  /** Workspaces ACTIVE, não pausados, com autorização ACTIVE ou ocorrência aberta. */
  activeWorkspaces(): Promise<readonly string[]>;
  /** Gera e atualiza a elegibilidade pela data vigente (mesma função da varredura) e registra o último ciclo. */
  syncWorkspace(workspaceId: string, correlationId: string, variant: boolean): Promise<SyncCounts | WorkspaceSkip>;
  /**
   * Reivindica até `batch` ocorrências DUE livres, com lease pelo tempo real do banco; nada se pausado ou arquivado.
   * Desde a DEV-058, suspende antes as séries com a janela vencida e não reivindica suspensas nem as que aguardam a
   * próxima tentativa.
   */
  claim(workspaceId: string, request: ClaimRequest, correlationId: string): Promise<readonly Claim[] | WorkspaceSkip>;
  /** Liberação pela reivindicação vigente (mesmo token); false se o token não é mais o vigente ou já foi liberada. */
  release(claim: Claim): Promise<boolean>;
  /** Renovação do lease pela reivindicação vigente e ainda dentro do lease; false caso contrário. */
  renew(claim: Claim, leaseSeconds: number): Promise<boolean>;
  /** Marca como consumidos e devolve até `limit` pedidos de ciclo imediato pendentes. */
  consumeWakeRequests(limit: number): Promise<readonly WakeRequest[]>;
}

/**
 * Resultado de uma reivindicação entregue ao executor (DEV-057): paga, rejeitada (terminal), em espera pelo bloqueio de
 * integridade (continua DUE), não mais DUE (cancelada ou retrocesso) ou com a reivindicação já não vigente (fencing).
 * Desde a DEV-058, falha técnica registrada: nova tentativa agendada ou ocorrência suspensa até o facilitador (D56).
 */
export const EXECUTION_OUTCOMES = ['COMPLETED', 'REJECTED', 'HELD', 'NOT_DUE', 'STALE', 'RETRY_SCHEDULED', 'SUSPENDED'] as const;
export type ExecutionOutcome = (typeof EXECUTION_OUTCOMES)[number];

/**
 * Quem conclui uma reivindicação: a transação de compromisso, pelo PaymentExecution (D51). `variant` só muda o que o
 * executor anota na telemetria, nunca o compromisso (DEV-082).
 */
export interface ClaimExecutor {
  execute(claim: Claim, correlationId: string, variant?: boolean): Promise<ExecutionOutcome>;
}

export type OutcomeCounts = Readonly<Record<ExecutionOutcome, number>>;

export type WorkspaceCycleResult =
  | { readonly workspaceId: string; readonly result: 'DONE'; readonly counts: SyncCounts; readonly claimed: number; readonly outcomes: OutcomeCounts; readonly failed: number }
  | { readonly workspaceId: string; readonly result: WorkspaceSkip | 'FAILED' };

export interface CycleReport {
  readonly correlationId: string;
  readonly workspaces: readonly WorkspaceCycleResult[];
}

export class PixAutomaticProcessingService {
  constructor(
    private readonly store: PixAutomaticProcessingStore,
    private readonly executor: ClaimExecutor,
    private readonly claimRequest: ClaimRequest,
    private readonly defects: DefectSwitch,
  ) {}

  /**
   * Um ciclo: os workspaces indicados (pedido da varredura) ou todos os elegíveis. A falha de um workspace não impede os
   * demais. `shouldStop` interrompe antes do próximo workspace; as reivindicações já feitas são concluídas.
   */
  async runCycle(workspaceIds: readonly string[] | null, correlationId: string, shouldStop: () => boolean = () => false): Promise<CycleReport> {
    const targets = workspaceIds ?? (await this.store.activeWorkspaces());
    const results: WorkspaceCycleResult[] = [];
    for (const workspaceId of [...new Set(targets)]) {
      if (shouldStop()) {
        break;
      }
      results.push(await this.runWorkspace(workspaceId, correlationId));
    }
    return Object.freeze({ correlationId, workspaces: Object.freeze(results) });
  }

  /** Pedidos pendentes da varredura agrupados por workspace, cada grupo com a correlação do pedido mais recente. */
  async consumeWakeRequests(limit: number): Promise<readonly WakeRequest[]> {
    const latest = new Map<string, string>();
    for (const request of await this.store.consumeWakeRequests(limit)) {
      latest.set(request.workspaceId, request.correlationId);
    }
    return [...latest].map(([workspaceId, correlationId]) => Object.freeze({ workspaceId, correlationId }));
  }

  private async runWorkspace(workspaceId: string, correlationId: string): Promise<WorkspaceCycleResult> {
    try {
      const counts = await this.store.syncWorkspace(workspaceId, correlationId, await occurrenceVariant(this.defects, workspaceId));
      if (typeof counts === 'string') {
        return { workspaceId, result: counts };
      }
      const claims = await this.store.claim(workspaceId, this.claimRequest, correlationId);
      if (typeof claims === 'string') {
        return { workspaceId, result: claims };
      }
      const outcomes: Record<ExecutionOutcome, number> = { COMPLETED: 0, REJECTED: 0, HELD: 0, NOT_DUE: 0, STALE: 0, RETRY_SCHEDULED: 0, SUSPENDED: 0 };
      let failed = 0;
      const variant = claims.length > 0 && (await executionVariant(this.defects, workspaceId));
      for (const claim of claims) {
        try {
          outcomes[await this.executor.execute(claim, correlationId, variant)] += 1;
        } catch {
          // Falha que nem o registro da falha técnica conseguiu gravar: a transação foi desfeita e ela continua DUE; o
          // lease vence e outra tentativa a pega. As demais seguem.
          failed += 1;
        }
      }
      return { workspaceId, result: 'DONE', counts, claimed: claims.length, outcomes: Object.freeze(outcomes), failed };
    } catch {
      // Isolada por workspace: o próximo ciclo tenta de novo; reivindicações sem liberação vencem pelo lease.
      return { workspaceId, result: 'FAILED' };
    }
  }
}

/** Estado do processamento da turma para o facilitador, sem dados pessoais. */
export interface ProcessingState {
  readonly paused: boolean;
  readonly changedAt: Date | null;
  readonly lastCycleAt: Date | null;
  readonly activeClaims: number;
}

export type StateResult = { readonly kind: 'OK'; readonly state: ProcessingState } | { readonly kind: 'DENIED' };
export type PauseResult =
  | { readonly kind: 'RECORDED'; readonly state: ProcessingState; readonly replayed: boolean }
  | { readonly kind: 'DENIED' | 'ARCHIVED' };

/** Porta do facilitador: vínculo reconferido na transação; a regra decide sobre o estado lido sob a trava da pausa. */
export interface PixAutomaticSchedulerStore {
  state(access: WorkspaceAccess): Promise<StateResult>;
  setPaused(access: WorkspaceAccess, rule: (current: boolean) => 'REPLAY' | 'APPLY', paused: boolean, correlationId: string): Promise<PauseResult>;
}

export interface ProcessingStateView {
  readonly paused: boolean;
  readonly changedAt: string | null;
  readonly lastCycleAt: string | null;
  readonly activeClaims: number;
}

function stateView(state: ProcessingState): ProcessingStateView {
  return Object.freeze({
    paused: state.paused,
    changedAt: state.changedAt === null ? null : state.changedAt.toISOString(),
    lastCycleAt: state.lastCycleAt === null ? null : state.lastCycleAt.toISOString(),
    activeClaims: state.activeClaims,
  });
}

export class PixAutomaticSchedulerService {
  constructor(private readonly store: PixAutomaticSchedulerStore) {}

  async state(access: WorkspaceAccess): Promise<ProcessingStateView> {
    const result = await this.store.state(access);
    if (result.kind === 'DENIED') {
      throw new PixAutomaticAuthorizationError('ACCESS_LOST');
    }
    return stateView(result.state);
  }

  async setPaused(access: WorkspaceAccess, paused: boolean, correlationId: string): Promise<{ state: ProcessingStateView; replayed: boolean }> {
    const result = await this.store.setPaused(access, (current) => pauseChange(current, paused), paused, correlationId);
    switch (result.kind) {
      case 'RECORDED':
        return { state: stateView(result.state), replayed: result.replayed };
      case 'DENIED':
        throw new PixAutomaticAuthorizationError('ACCESS_LOST');
      case 'ARCHIVED':
        throw new PixAutomaticAuthorizationError('WORKSPACE_ARCHIVED');
    }
  }
}
