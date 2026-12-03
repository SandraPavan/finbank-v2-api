// Processamento do PIX Automático com porta falsa (DEV-056): ciclo por workspace, isolamento de falhas, parada,
// executor provisório, agrupamento dos pedidos da varredura e serviço do facilitador.
import { describe, expect, it } from 'vitest';
import type { WorkspaceAccess } from '../../../src/identity/domain/workspace-access.js';
import { PixAutomaticAuthorizationError } from '../../../src/pix-automatic/application/pix-automatic-authorization.service.js';
import type { SyncCounts } from '../../../src/pix-automatic/application/pix-automatic-occurrence.service.js';
import {
  type ClaimRequest,
  type PauseResult,
  PixAutomaticProcessingService,
  type PixAutomaticProcessingStore,
  PixAutomaticSchedulerService,
  type ProcessingState,
  ProvisionalClaimExecutor,
  type WakeRequest,
} from '../../../src/pix-automatic/application/pix-automatic-processing.service.js';
import { type Claim, isWorkerId, pauseChange, type WorkspaceSkip } from '../../../src/pix-automatic/domain/processing.js';

const WS_A = '44444444-4444-4444-8444-444444444444';
const WS_B = '55555555-5555-4555-8555-555555555555';
const WS_C = '66666666-6666-4666-8666-666666666666';
const REQUEST: ClaimRequest = { workerId: 'w-0123456789abcdef', batch: 10, leaseSeconds: 60 };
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

const service = (f: Fake) => new PixAutomaticProcessingService(f.store, new ProvisionalClaimExecutor(f.store), REQUEST);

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
  it('sincroniza, reivindica e libera cada reivindicação pelo executor provisório, com a correlação do ciclo', async () => {
    const f = fake();
    const report = await service(f).runCycle(null, 'corr-cycle-1');
    expect(report.correlationId).toBe('corr-cycle-1');
    expect(report.workspaces).toEqual([
      { workspaceId: WS_A, result: 'DONE', counts: COUNTS, claimed: 2, released: 2, stale: 0 },
      { workspaceId: WS_B, result: 'DONE', counts: COUNTS, claimed: 2, released: 2, stale: 0 },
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
      { workspaceId: WS_C, result: 'DONE', counts: COUNTS, claimed: 0, released: 0, stale: 0 },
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
      { workspaceId: WS_B, result: 'DONE', counts: COUNTS, claimed: 2, released: 2, stale: 0 },
    ]);
  });

  it('token não vigente na liberação conta como obsoleto, sem falhar o workspace', async () => {
    const f = fake({ active: [WS_A], release: (claim) => claim.fencingToken !== 2n });
    const report = await service(f).runCycle(null, 'corr-cycle-4');
    expect(report.workspaces).toEqual([{ workspaceId: WS_A, result: 'DONE', counts: COUNTS, claimed: 2, released: 1, stale: 1 }]);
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
