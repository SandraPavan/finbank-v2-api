// Processamento do PIX Automático com porta falsa (DEV-056): ciclo por workspace, isolamento de falhas, parada,
// contagem dos resultados do executor (DEV-057), agrupamento dos pedidos da varredura e serviço do facilitador.
import { describe, expect, it } from 'vitest';
import type { WorkspaceAccess } from '../../../src/identity/domain/workspace-access.js';
import { PixAutomaticAuthorizationError } from '../../../src/pix-automatic/application/pix-automatic-authorization.service.js';
import type { SyncCounts } from '../../../src/pix-automatic/application/pix-automatic-occurrence.service.js';
import {
  type ClaimExecutor,
  type ClaimRequest,
  type ExecutionOutcome,
  type PauseResult,
  PixAutomaticProcessingService,
  type PixAutomaticProcessingStore,
  PixAutomaticSchedulerService,
  type ProcessingState,
  type WakeRequest,
} from '../../../src/pix-automatic/application/pix-automatic-processing.service.js';
import { type Claim, isWorkerId, pauseChange, type WorkspaceSkip } from '../../../src/pix-automatic/domain/processing.js';

const WS_A = '44444444-4444-4444-8444-444444444444';
const WS_B = '55555555-5555-4555-8555-555555555555';
const WS_C = '66666666-6666-4666-8666-666666666666';
const REQUEST: ClaimRequest = { workerId: 'w-0123456789abcdef', batch: 10, leaseSeconds: 60, windowSeconds: 86_400 };
const COUNTS: SyncCounts = { generated: 1, due: 2, scheduled: 0 };

const claimOf = (workspaceId: string, n: number): Claim => ({ occurrenceId: `occ-${workspaceId}-${String(n)}`, workspaceId, fencingToken: BigInt(n), clockRevision: 3 });

interface Fake {
  store: PixAutomaticProcessingStore;
  calls: string[];
  released: Claim[];
}

function fake(options: {
  active?: readonly string[];
  sync?: (ws: string) => SyncCounts | WorkspaceSkip;
  claim?: (ws: string) => readonly Claim[] | WorkspaceSkip;
  release?: (claim: Claim) => boolean;
  wake?: readonly WakeRequest[];
} = {}): Fake {
  const calls: string[] = [];
  const released: Claim[] = [];
  const store: PixAutomaticProcessingStore = {
    activeWorkspaces: () => Promise.resolve(options.active ?? [WS_A, WS_B]),
    syncWorkspace: (ws, correlationId) => {
      calls.push(`sync:${ws}:${correlationId}`);
      return Promise.resolve(options.sync?.(ws) ?? COUNTS);
    },
    claim: (ws, request, correlationId) => {
      calls.push(`claim:${ws}:${String(request.batch)}:${correlationId}`);
      return Promise.resolve(options.claim?.(ws) ?? [claimOf(ws, 1), claimOf(ws, 2)]);
    },
    release: (claim) => {
      released.push(claim);
      return Promise.resolve(options.release?.(claim) ?? true);
    },
    renew: () => Promise.resolve(true),
    consumeWakeRequests: () => Promise.resolve(options.wake ?? []),
  };
  return { store, calls, released };
}

/** Executor de teste que só libera: liberada conta como NOT_DUE, token não vigente como STALE. */
const releasing = (store: PixAutomaticProcessingStore, seen: string[] = []): ClaimExecutor => ({
  execute: async (claim, correlationId) => {
    seen.push(correlationId);
    return (await store.release(claim)) ? 'NOT_DUE' : 'STALE';
  },
});
const service = (f: Fake, executor: ClaimExecutor = releasing(f.store)) => new PixAutomaticProcessingService(f.store, executor, REQUEST, { isActive: () => Promise.resolve(false) });
const outcomes = (change: Partial<Record<ExecutionOutcome, number>> = {}) => ({ COMPLETED: 0, REJECTED: 0, HELD: 0, NOT_DUE: 0, STALE: 0, RETRY_SCHEDULED: 0, SUSPENDED: 0, ...change });

describe('domínio do processamento', () => {
  it('identidade do worker: 8 a 64 caracteres seguros', () => {
    expect(isWorkerId('w-0123456789abcdef')).toBe(true);
    expect(isWorkerId('curto')).toBe(false);
    expect(isWorkerId('w-'.padEnd(65, 'a'))).toBe(false);
    expect(isWorkerId('host.example/1234')).toBe(false);
    expect(isWorkerId(42)).toBe(false);
  });

  it('pausa e retomada: igual ao vigente é repetição', () => {
    expect(pauseChange(false, true)).toBe('APPLY');
    expect(pauseChange(true, false)).toBe('APPLY');
    expect(pauseChange(true, true)).toBe('REPLAY');
    expect(pauseChange(false, false)).toBe('REPLAY');
  });
});

describe('PixAutomaticProcessingService.runCycle', () => {
  it('sincroniza, reivindica e libera cada reivindicação pelo executor, com a correlação do ciclo', async () => {
    const f = fake();
    const seen: string[] = [];
    const report = await service(f, releasing(f.store, seen)).runCycle(null, 'corr-cycle-1');
    expect(seen).toEqual(Array(4).fill('corr-cycle-1'));
    expect(report.correlationId).toBe('corr-cycle-1');
    expect(report.workspaces).toEqual([
      { workspaceId: WS_A, result: 'DONE', counts: COUNTS, claimed: 2, outcomes: outcomes({ NOT_DUE: 2, STALE: 0 }), failed: 0 },
      { workspaceId: WS_B, result: 'DONE', counts: COUNTS, claimed: 2, outcomes: outcomes({ NOT_DUE: 2, STALE: 0 }), failed: 0 },
    ]);
    expect(f.calls).toEqual([`sync:${WS_A}:corr-cycle-1`, `claim:${WS_A}:10:corr-cycle-1`, `sync:${WS_B}:corr-cycle-1`, `claim:${WS_B}:10:corr-cycle-1`]);
    expect(f.released.map((c) => c.occurrenceId)).toEqual([`occ-${WS_A}-1`, `occ-${WS_A}-2`, `occ-${WS_B}-1`, `occ-${WS_B}-2`]);
  });

  it('só os workspaces pedidos (varredura), sem repetir', async () => {
    const f = fake();
    const report = await service(f).runCycle([WS_C, WS_C], 'corr-wake-1');
    expect(report.workspaces.map((w) => w.workspaceId)).toEqual([WS_C]);
    expect(f.calls).toEqual([`sync:${WS_C}:corr-wake-1`, `claim:${WS_C}:10:corr-wake-1`]);
  });

  it('pausado ou arquivado: nada reivindicado; pausa percebida só na reivindicação também conta', async () => {
    const f = fake({ active: [WS_A, WS_B, WS_C], sync: (ws) => (ws === WS_A ? 'ARCHIVED' : COUNTS), claim: (ws) => (ws === WS_B ? 'PAUSED' : []) });
    const report = await service(f).runCycle(null, 'corr-cycle-2');
    expect(report.workspaces).toEqual([
      { workspaceId: WS_A, result: 'ARCHIVED' },
      { workspaceId: WS_B, result: 'PAUSED' },
      { workspaceId: WS_C, result: 'DONE', counts: COUNTS, claimed: 0, outcomes: outcomes({ NOT_DUE: 0, STALE: 0 }), failed: 0 },
    ]);
    expect(f.calls.filter((c) => c.startsWith(`claim:${WS_A}`))).toEqual([]);
    expect(f.released).toEqual([]);
  });

  it('falha de um workspace não impede os demais', async () => {
    const f = fake({ active: [WS_A, WS_B] });
    f.store.syncWorkspace = (ws) => (ws === WS_A ? Promise.reject(new Error('banco')) : Promise.resolve(COUNTS));
    const report = await service(f).runCycle(null, 'corr-cycle-3');
    expect(report.workspaces).toEqual([
      { workspaceId: WS_A, result: 'FAILED' },
      { workspaceId: WS_B, result: 'DONE', counts: COUNTS, claimed: 2, outcomes: outcomes({ NOT_DUE: 2, STALE: 0 }), failed: 0 },
    ]);
  });

  it('token não vigente na liberação conta como obsoleto, sem falhar o workspace', async () => {
    const f = fake({ active: [WS_A], release: (claim) => claim.fencingToken !== 2n });
    const report = await service(f).runCycle(null, 'corr-cycle-4');
    expect(report.workspaces).toEqual([{ workspaceId: WS_A, result: 'DONE', counts: COUNTS, claimed: 2, outcomes: outcomes({ NOT_DUE: 1, STALE: 1 }), failed: 0 }]);
  });

  it('conta cada resultado do executor por workspace', async () => {
    const f = fake({ active: [WS_A], claim: (ws) => [1, 2, 3, 4, 5, 6].map((n) => claimOf(ws, n)) });
    const results: ExecutionOutcome[] = ['COMPLETED', 'COMPLETED', 'REJECTED', 'HELD', 'NOT_DUE', 'STALE'];
    const report = await service(f, { execute: (claim) => Promise.resolve(results[Number(claim.fencingToken) - 1] ?? 'STALE') }).runCycle(null, 'corr-cycle-6');
    expect(report.workspaces).toEqual([{ workspaceId: WS_A, result: 'DONE', counts: COUNTS, claimed: 6, outcomes: outcomes({ COMPLETED: 2, REJECTED: 1, HELD: 1, NOT_DUE: 1, STALE: 1 }), failed: 0 }]);
  });

  it('falha técnica numa reivindicação conta como falha e não interrompe as demais nem o workspace', async () => {
    const f = fake({ active: [WS_A, WS_B] });
    const executor: ClaimExecutor = { execute: (claim) => (claim.occurrenceId === `occ-${WS_A}-1` ? Promise.reject(new Error('banco')) : Promise.resolve('COMPLETED')) };
    const report = await service(f, executor).runCycle(null, 'corr-cycle-7');
    expect(report.workspaces).toEqual([
      { workspaceId: WS_A, result: 'DONE', counts: COUNTS, claimed: 2, outcomes: outcomes({ COMPLETED: 1 }), failed: 1 },
      { workspaceId: WS_B, result: 'DONE', counts: COUNTS, claimed: 2, outcomes: outcomes({ COMPLETED: 2 }), failed: 0 },
    ]);
  });

  it('parada: não começa o próximo workspace, mas conclui as reivindicações já feitas', async () => {
    const f = fake({ active: [WS_A, WS_B] });
    let checks = 0;
    const report = await service(f).runCycle(null, 'corr-cycle-5', () => ++checks > 1);
    expect(report.workspaces.map((w) => w.workspaceId)).toEqual([WS_A]);
    expect(f.released).toHaveLength(2);
  });

  it('pedidos da varredura agrupados por workspace, com a correlação mais recente', async () => {
    const f = fake({ wake: [{ workspaceId: WS_A, correlationId: 'corr-old-1' }, { workspaceId: WS_B, correlationId: 'corr-b-001' }, { workspaceId: WS_A, correlationId: 'corr-new-1' }] });
    expect(await service(f).consumeWakeRequests(100)).toEqual([
      { workspaceId: WS_A, correlationId: 'corr-new-1' },
      { workspaceId: WS_B, correlationId: 'corr-b-001' },
    ]);
  });

  it('etapa de execução: uma consulta por turma com reivindicações, resposta repassada a cada execução da turma', async () => {
    const f = fake({ active: [WS_A, WS_B, WS_C], claim: (ws) => (ws === WS_C ? [] : [claimOf(ws, 1), claimOf(ws, 2)]) });
    const consults: [string, string][] = [];
    const defects = {
      isActive: (scope: { readonly workspaceId: string }, operation: string) => {
        consults.push([scope.workspaceId, operation]);
        return Promise.resolve(operation === 'PIX_AUTOMATIC_OCCURRENCE_EXECUTE' && scope.workspaceId === WS_B);
      },
    };
    const seen: [string, boolean | undefined][] = [];
    const executor: ClaimExecutor = { execute: (claim, _correlationId, variant) => (seen.push([claim.workspaceId, variant]), Promise.resolve('NOT_DUE')) };
    await new PixAutomaticProcessingService(f.store, executor, REQUEST, defects).runCycle(null, 'corr-cycle-7');
    expect(consults.filter(([, operation]) => operation === 'PIX_AUTOMATIC_OCCURRENCE_EXECUTE').map(([ws]) => ws)).toEqual([WS_A, WS_B]);
    expect(seen).toEqual([[WS_A, false], [WS_A, false], [WS_B, true], [WS_B, true]]);
  });
});

describe('PixAutomaticSchedulerService', () => {
  const access: WorkspaceAccess = { identityId: '11111111-1111-4111-8111-111111111111', workspaceId: WS_A, role: 'FACILITATOR' };
  const state: ProcessingState = { paused: true, changedAt: new Date('2026-12-03T10:00:00.000Z'), lastCycleAt: null, activeClaims: 2 };

  const scheduler = (result: PauseResult, seen: boolean[] = []) =>
    new PixAutomaticSchedulerService({
      state: () => Promise.resolve(result.kind === 'DENIED' ? { kind: 'DENIED' } : { kind: 'OK', state }),
      setPaused: (_a, rule, paused) => {
        seen.push(rule(!paused) === 'APPLY', rule(paused) === 'REPLAY');
        return Promise.resolve(result);
      },
    });

  it('apresenta o estado sem dados pessoais e passa a regra de repetição', async () => {
    const seen: boolean[] = [];
    const result = await scheduler({ kind: 'RECORDED', state, replayed: false }, seen).setPaused(access, true, 'corr-pause-1');
    expect(result).toEqual({ state: { paused: true, changedAt: '2026-12-03T10:00:00.000Z', lastCycleAt: null, activeClaims: 2 }, replayed: false });
    expect(seen).toEqual([true, true]);
    expect(await scheduler({ kind: 'RECORDED', state, replayed: true }).state(access)).toEqual(result.state);
  });

  const refusals: readonly (readonly [PauseResult, 'ACCESS_LOST' | 'WORKSPACE_ARCHIVED'])[] = [
    [{ kind: 'DENIED' }, 'ACCESS_LOST'],
    [{ kind: 'ARCHIVED' }, 'WORKSPACE_ARCHIVED'],
  ];
  it.each(refusals)('%j vira %s', async (result, code) => {
    await expect(scheduler(result).setPaused(access, false, 'corr-pause-2')).rejects.toEqual(new PixAutomaticAuthorizationError(code));
  });

  it('estado sem vínculo vira ACCESS_LOST', async () => {
    await expect(scheduler({ kind: 'DENIED' }).state(access)).rejects.toBeInstanceOf(PixAutomaticAuthorizationError);
  });
});
