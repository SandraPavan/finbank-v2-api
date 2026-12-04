// Laço do worker de PIX Automático (DEV-056): ciclo completo a cada intervalo e, entre ciclos, sondagem curta dos
// pedidos de ciclo imediato da varredura (D50). Sem HTTP. O sinal de parada impede novos workspaces e novos ciclos; o
// que já foi reivindicado é concluído antes de sair. Desde a DEV-059, a cada volta também entrega um lote da outbox
// (notificações), inclusive com turmas pausadas. Desde a DEV-063, conta os ciclos e, se informado, atualiza os totais das
// filas depois de cada ciclo agendado (métricas). Tempo e espera injetáveis para os testes.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { EventLog } from '../../observability/log.js';
import { countWorkerCycle } from '../../observability/metrics.js';
import { type CycleReport, EXECUTION_OUTCOMES, type PixAutomaticProcessingService } from '../application/pix-automatic-processing.service.js';

/** Pedidos de ciclo imediato lidos por sondagem. */
const WAKE_BATCH = 100;

export interface WorkerLoopOptions {
  readonly cycleMs: number;
  readonly wakePollMs: number;
  readonly log: EventLog;
  /** Sinal de vida, chamado a cada volta do laço e antes de cada workspace. */
  readonly heartbeat?: () => void;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly newCorrelationId?: () => string;
  /** Entrega de um lote da outbox (DEV-059): contagens por resultado. Falha é registrada e o laço segue. */
  readonly deliver?: () => Promise<{ readonly outcomes: Readonly<Record<string, number>> }>;
  /** Atualização dos totais das filas (DEV-063), depois de cada ciclo agendado. Falha é ignorada: só observação. */
  readonly observeBacklog?: () => Promise<void>;
}

async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, { signal });
  } catch {
    // Interrompido pelo sinal de parada.
  }
}

function report(log: EventLog, cycle: CycleReport, kind: 'SCHEDULED' | 'WAKE'): void {
  for (const workspace of cycle.workspaces) {
    if (workspace.result === 'FAILED') {
      log.write('warn', 'worker.cycle_failed', { correlationId: cycle.correlationId, workspaceId: workspace.workspaceId, result: 'FAILED' });
    } else if (workspace.result === 'DONE' && workspace.claimed + workspace.counts.generated + workspace.counts.due + workspace.counts.scheduled > 0) {
      log.write('info', 'worker.cycle', { correlationId: cycle.correlationId, workspaceId: workspace.workspaceId, result: 'DONE', count: workspace.claimed });
      // Um evento por resultado presente (DEV-057): contagens, sem identificar ocorrência, conta ou cliente.
      for (const outcome of EXECUTION_OUTCOMES) {
        if (workspace.outcomes[outcome] > 0) {
          log.write('info', 'worker.execution', { correlationId: cycle.correlationId, workspaceId: workspace.workspaceId, result: outcome, count: workspace.outcomes[outcome] });
        }
      }
      if (workspace.failed > 0) {
        log.write('warn', 'worker.execution', { correlationId: cycle.correlationId, workspaceId: workspace.workspaceId, result: 'FAILED', count: workspace.failed });
      }
    } else {
      log.write('debug', 'worker.cycle', { correlationId: cycle.correlationId, workspaceId: workspace.workspaceId, result: workspace.result, count: 0 });
    }
  }
  log.write(kind === 'WAKE' ? 'info' : 'debug', 'worker.cycle', { correlationId: cycle.correlationId, context: kind, result: 'DONE', count: cycle.workspaces.length });
}

/** Executa até o sinal de parada. Falha de um ciclo é registrada e o laço segue; nunca lança exceção por um ciclo. */
export async function runWorker(service: PixAutomaticProcessingService, options: WorkerLoopOptions, signal: AbortSignal): Promise<void> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? abortableSleep;
  const newCorrelationId = options.newCorrelationId ?? randomUUID;
  const heartbeat = options.heartbeat ?? (() => undefined);
  const shouldStop = (): boolean => {
    heartbeat();
    return signal.aborted;
  };
  const cycle = async (workspaceIds: readonly string[] | null, correlationId: string, kind: 'SCHEDULED' | 'WAKE'): Promise<void> => {
    try {
      report(options.log, await service.runCycle(workspaceIds, correlationId, shouldStop), kind);
      countWorkerCycle('DONE');
    } catch (error) {
      countWorkerCycle('FAILED');
      options.log.write('error', 'worker.cycle_failed', { correlationId, context: kind, result: 'FAILED', errorType: error instanceof Error ? error.name : 'unknown' });
    }
  };

  options.log.write('info', 'worker.started', { message: 'worker iniciado' });
  let nextCycle = now();
  while (!shouldStop()) {
    if (now() >= nextCycle) {
      await cycle(null, newCorrelationId(), 'SCHEDULED');
      nextCycle = now() + options.cycleMs;
      await options.observeBacklog?.().catch(() => undefined);
    } else {
      try {
        for (const request of await service.consumeWakeRequests(WAKE_BATCH)) {
          if (shouldStop()) {
            break;
          }
          await cycle([request.workspaceId], request.correlationId, 'WAKE');
        }
      } catch (error) {
        countWorkerCycle('FAILED');
        options.log.write('error', 'worker.cycle_failed', { context: 'WAKE', result: 'FAILED', errorType: error instanceof Error ? error.name : 'unknown' });
      }
    }
    if (options.deliver !== undefined && !shouldStop()) {
      try {
        const delivered = await options.deliver();
        for (const [result, count] of Object.entries(delivered.outcomes)) {
          if (count > 0) {
            options.log.write(result === 'PROCESSED' ? 'info' : 'warn', 'worker.outbox', { result, count });
          }
        }
      } catch (error) {
        options.log.write('error', 'worker.outbox', { result: 'FAILED_BATCH', errorType: error instanceof Error ? error.name : 'unknown' });
      }
    }
    if (!signal.aborted) {
      await sleep(Math.max(0, Math.min(options.wakePollMs, nextCycle - now())), signal);
    }
  }
  options.log.write('info', 'worker.stopped', { message: 'worker encerrado' });
}
