// Laço do worker (DEV-056) com tempo e espera falsos: ciclo completo no intervalo, pedidos da varredura entre ciclos,
// falha de ciclo registrada sem derrubar o laço, parada ordenada, batimento e logs sem dados pessoais.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { EventLog, LogEvent, LogFields, Severity } from '../../../src/observability/log.js';
import type { CycleReport, PixAutomaticProcessingService, WakeRequest } from '../../../src/pix-automatic/application/pix-automatic-processing.service.js';
import { heartbeatAlive, heartbeatWriter } from '../../../src/pix-automatic/worker/heartbeat.js';
import { runWorker } from '../../../src/pix-automatic/worker/run-worker.js';

const WS = '44444444-4444-4444-8444-444444444444';

class Collect implements EventLog {
  readonly entries: { level: Severity; event: LogEvent; fields: LogFields }[] = [];
  write(level: Severity, event: LogEvent, fields: LogFields = {}): void {
    this.entries.push({ level, event, fields });
  }
}

function harness(options: { wake?: WakeRequest[][]; failCycle?: number; stopAfterSleeps: number }) {
  let time = 0;
  let sleeps = 0;
  const controller = new AbortController();
  const cycles: { workspaceIds: readonly string[] | null; correlationId: string }[] = [];
  const wake = [...(options.wake ?? [])];
  const service = {
    runCycle: (workspaceIds: readonly string[] | null, correlationId: string, shouldStop: () => boolean): Promise<CycleReport> => {
      cycles.push({ workspaceIds, correlationId });
      shouldStop();
      if (options.failCycle === cycles.length) {
        return Promise.reject(new TypeError('falha'));
      }
      return Promise.resolve({
        correlationId,
        workspaces: [{ workspaceId: workspaceIds?.[0] ?? WS, result: 'DONE', counts: { generated: 1, due: 0, scheduled: 0 }, claimed: 2, outcomes: { COMPLETED: 1, REJECTED: 1, HELD: 0, NOT_DUE: 0, STALE: 0, RETRY_SCHEDULED: 0, SUSPENDED: 0 }, failed: 0 }],
      });
    },
    consumeWakeRequests: (): Promise<readonly WakeRequest[]> => Promise.resolve(wake.shift() ?? []),
  } as unknown as PixAutomaticProcessingService;
  const log = new Collect();
  let beats = 0;
  let ids = 0;
  const run = runWorker(
    service,
    {
      cycleMs: 30_000,
      wakePollMs: 1_000,
      log,
      heartbeat: () => void (beats += 1),
      now: () => time,
      newCorrelationId: () => `corr-cycle-${String(++ids)}`,
      sleep: (ms) => {
        time += ms;
        sleeps += 1;
        if (sleeps >= options.stopAfterSleeps) {
          controller.abort();
        }
        return Promise.resolve();
      },
    },
    controller.signal,
  );
  return { run, cycles, log, beats: () => beats, time: () => time };
}

describe('runWorker', () => {
  it('primeiro ciclo na partida, pedidos da varredura entre ciclos e o próximo ciclo depois do intervalo', async () => {
    const h = harness({ wake: [[], [{ workspaceId: WS, correlationId: 'corr-rescan-1' }]], stopAfterSleeps: 32 });
    await h.run;
    expect(h.cycles).toEqual([
      { workspaceIds: null, correlationId: 'corr-cycle-1' },
      { workspaceIds: [WS], correlationId: 'corr-rescan-1' },
      { workspaceIds: null, correlationId: 'corr-cycle-2' },
    ]);
    expect(h.time()).toBeGreaterThanOrEqual(30_000);
    expect(h.beats()).toBeGreaterThan(30);
    const events = h.log.entries.map((e) => e.event);
    expect(events[0]).toBe('worker.started');
    expect(events.at(-1)).toBe('worker.stopped');
    const wakeLog = h.log.entries.find((e) => e.event === 'worker.cycle' && e.fields.correlationId === 'corr-rescan-1' && e.fields.workspaceId === WS);
    expect(wakeLog).toMatchObject({ level: 'info', fields: { result: 'DONE', count: 2 } });
    // Resultados da execução: um evento por resultado presente, só contagens.
    const executions = h.log.entries.filter((e) => e.event === 'worker.execution' && e.fields.correlationId === 'corr-rescan-1');
    expect(executions).toEqual([
      { level: 'info', event: 'worker.execution', fields: { correlationId: 'corr-rescan-1', workspaceId: WS, result: 'COMPLETED', count: 1 } },
      { level: 'info', event: 'worker.execution', fields: { correlationId: 'corr-rescan-1', workspaceId: WS, result: 'REJECTED', count: 1 } },
    ]);
  });

  it('falha de um ciclo é registrada sem dados e o laço segue', async () => {
    const h = harness({ failCycle: 1, stopAfterSleeps: 31 });
    await h.run;
    expect(h.cycles.length).toBe(2);
    const failed = h.log.entries.find((e) => e.event === 'worker.cycle_failed');
    expect(failed).toEqual({ level: 'error', event: 'worker.cycle_failed', fields: { correlationId: 'corr-cycle-1', context: 'SCHEDULED', result: 'FAILED', errorType: 'TypeError' } });
  });

  it('entrega da outbox (DEV-059) a cada volta: contagens presentes no log; falha do lote registrada sem derrubar o laço', async () => {
    const controller = new AbortController();
    const log = new Collect();
    let calls = 0;
    const service = { runCycle: () => Promise.resolve({ correlationId: 'corr-cycle-x', workspaces: [] }), consumeWakeRequests: () => Promise.resolve([]) } as unknown as PixAutomaticProcessingService;
    const deliver = () => {
      calls += 1;
      return calls === 2 ? Promise.reject(new TypeError('falha')) : Promise.resolve({ outcomes: { PROCESSED: calls === 1 ? 4 : 0, RETRY_WAIT: calls === 1 ? 1 : 0, FAILED: 0 } });
    };
    let sleeps = 0;
    await runWorker(service, { cycleMs: 60_000, wakePollMs: 10, log, deliver, sleep: () => Promise.resolve(void (++sleeps >= 3 && controller.abort())) }, controller.signal);
    expect(calls).toBe(3);
    expect(log.entries.filter((e) => e.event === 'worker.outbox')).toEqual([
      { level: 'info', event: 'worker.outbox', fields: { result: 'PROCESSED', count: 4 } },
      { level: 'warn', event: 'worker.outbox', fields: { result: 'RETRY_WAIT', count: 1 } },
      { level: 'error', event: 'worker.outbox', fields: { result: 'FAILED_BATCH', errorType: 'TypeError' } },
    ]);
  });

  it('sinal de parada antes da partida: nenhum ciclo', async () => {
    const controller = new AbortController();
    controller.abort();
    const log = new Collect();
    let cycles = 0;
    const service = { runCycle: () => Promise.resolve(void (cycles += 1)), consumeWakeRequests: () => Promise.resolve([]) } as unknown as PixAutomaticProcessingService;
    await runWorker(service, { cycleMs: 1_000, wakePollMs: 100, log }, controller.signal);
    expect(cycles).toBe(0);
    expect(log.entries.map((e) => e.event)).toEqual(['worker.started', 'worker.stopped']);
  });

  it('espera real interrompida pelo sinal', async () => {
    const controller = new AbortController();
    const service = { runCycle: () => Promise.resolve({ correlationId: 'corr-cycle-x', workspaces: [] }), consumeWakeRequests: () => Promise.resolve([]) } as unknown as PixAutomaticProcessingService;
    const started = performance.now();
    const run = runWorker(service, { cycleMs: 60_000, wakePollMs: 10_000, log: new Collect() }, controller.signal);
    setTimeout(() => controller.abort(), 50);
    await run;
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe('batimento do worker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'finbank-heartbeat-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('grava no máximo uma vez por segundo e o healthcheck aceita só batimento recente', () => {
    const file = join(dir, 'beat');
    let now = 1_000_000;
    const beat = heartbeatWriter(file, () => now);
    expect(heartbeatAlive(file, now)).toBe(false);
    beat();
    expect(heartbeatAlive(file, now)).toBe(true);
    now += 500;
    beat();
    expect(heartbeatAlive(file, 1_000_000 + 60_000)).toBe(true);
    expect(heartbeatAlive(file, 1_000_000 + 60_001)).toBe(false);
    now += 600;
    beat();
    expect(heartbeatAlive(file, 1_001_100 + 60_000)).toBe(true);
  });

  it('conteúdo inválido ou do futuro não conta como vivo', () => {
    const file = join(dir, 'bad');
    writeFileSync(file, 'abc');
    expect(heartbeatAlive(file, 1_000)).toBe(false);
    writeFileSync(file, '999999');
    expect(heartbeatAlive(file, 1_000)).toBe(false);
  });
});
