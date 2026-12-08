// Geração das competências (DEV-081): o planejamento padrão é a regra do domínio, e os quatro casos de uso que disparam a
// geração consultam a configuração educacional da própria turma antes da transação.
import { describe, expect, it, vi } from 'vitest';
import type { DefectSwitch } from '../../../src/education/application/defect-switch.js';
import type { WorkspaceAccess } from '../../../src/identity/domain/workspace-access.js';
import { planOccurrences } from '../../../src/pix-automatic/application/occurrence-planning.js';
import { PixAutomaticAuthorizationService, type PixAutomaticAuthorizationStore } from '../../../src/pix-automatic/application/pix-automatic-authorization.service.js';
import { PixAutomaticOccurrenceService, type PixAutomaticOccurrenceStore } from '../../../src/pix-automatic/application/pix-automatic-occurrence.service.js';
import { type ClaimExecutor, PixAutomaticProcessingService, type PixAutomaticProcessingStore } from '../../../src/pix-automatic/application/pix-automatic-processing.service.js';
import { competencesToGenerate, type Schedule } from '../../../src/pix-automatic/domain/occurrence.js';
import { SimulationClockService, type SimulationClockStore } from '../../../src/simulation-clock/application/simulation-clock.service.js';
import { type BusinessDate, parseBusinessDate } from '../../../src/simulation-clock/domain/business-date.js';

const OPERATION = 'PIX_AUTOMATIC_OCCURRENCE_SYNC';
const WS = '44444444-4444-4444-8444-444444444444';
const OTHER_WS = '55555555-5555-4555-8555-555555555555';
const ID = '33333333-3333-4333-8333-333333333333';
const date = (raw: string): BusinessDate => parseBusinessDate(raw);
const schedule = (dueDay: number, start: string, end: string | null = null): Schedule => ({ dueDay, startDate: date(start), endDate: end === null ? null : date(end) });

/** Porta de teste: devolve `answer` e registra cada consulta. */
const switchAnswering = (answer: boolean) => ({ isActive: vi.fn<DefectSwitch['isActive']>().mockResolvedValue(answer) });

describe('planejamento das competências, sem a variante educacional', () => {
  const cases: [Schedule, string, string | null][] = [
    [schedule(31, '2027-01-10'), '2027-05-15', null],
    [schedule(31, '2027-01-10'), '2027-03-02', '2027-01'],
    [schedule(30, '2027-01-10'), '2027-03-31', null],
    [schedule(29, '2028-01-05'), '2028-04-01', null],
    [schedule(29, '2027-01-05'), '2027-04-01', null],
    [schedule(31, '2027-02-01', '2027-06-30'), '2027-12-31', null],
    [schedule(5, '2027-01-10'), '2027-01-11', null],
    [schedule(31, '2027-01-10'), '2027-01-20', '2027-01'],
  ];

  it('é exatamente a regra do domínio', () => {
    for (const [s, today, last] of cases) {
      expect(planOccurrences(s, date(today), last, false), `${String(s.dueDay)} ${today} ${String(last)}`).toEqual(competencesToGenerate(s, date(today), last));
    }
  });

  it('dia 31 vence no último dia de fevereiro e dos meses de 30 dias; dia 29 segue o ano bissexto', () => {
    const plan = planOccurrences(schedule(31, '2027-01-10'), date('2027-05-15'), null, false);
    expect(plan.map((o) => [o.competence, o.dueDate, o.status])).toEqual([
      ['2027-01', '2027-01-31', 'DUE'],
      ['2027-02', '2027-02-28', 'DUE'],
      ['2027-03', '2027-03-31', 'DUE'],
      ['2027-04', '2027-04-30', 'DUE'],
      ['2027-05', '2027-05-31', 'SCHEDULED'],
    ]);
    expect(planOccurrences(schedule(29, '2028-01-05'), date('2028-03-01'), null, false).map((o) => o.dueDate)).toEqual(['2028-01-29', '2028-02-29', '2028-03-29']);
    expect(planOccurrences(schedule(29, '2027-01-05'), date('2027-03-01'), null, false).map((o) => o.dueDate)).toEqual(['2027-01-29', '2027-02-28', '2027-03-29']);
  });
});

describe('configuração educacional: consulta da etapa de geração pelos casos de uso', () => {
  const customer: WorkspaceAccess = { identityId: '22222222-2222-4222-8222-222222222222', workspaceId: WS, role: 'CUSTOMER' };
  const facilitator: WorkspaceAccess = { identityId: '11111111-1111-4111-8111-111111111111', workspaceId: WS, role: 'FACILITATOR' };

  it('aprovação: consulta a turma do acesso e entrega a resposta à transação; rejeição e cancelamento não consultam', async () => {
    for (const answer of [false, true]) {
      const defects = switchAnswering(answer);
      const decide = vi.fn<PixAutomaticAuthorizationStore['decide']>().mockResolvedValue({ kind: 'NOT_FOUND' });
      const store = { create: vi.fn(), decide, find: vi.fn(), list: vi.fn() } as unknown as PixAutomaticAuthorizationStore;
      const service = new PixAutomaticAuthorizationService(store, defects);
      await service.approve(customer, ID, { approvedLimit: '100.00' }, 'corr-a').catch(() => undefined);
      expect(defects.isActive).toHaveBeenCalledTimes(1);
      expect(defects.isActive.mock.calls[0]?.[0]).toEqual({ workspaceId: WS });
      expect(defects.isActive.mock.calls[0]?.[1]).toBe(OPERATION);
      expect(decide.mock.calls[0]?.[5]).toBe(answer);
      await service.reject(customer, ID, {}, 'corr-r').catch(() => undefined);
      await service.cancel(customer, ID, {}, 'corr-c').catch(() => undefined);
      expect(defects.isActive).toHaveBeenCalledTimes(1);
      expect(decide.mock.calls.slice(1).map((call) => call[5])).toEqual([false, false]);
    }
  });

  it('aprovação com id malformado não consulta nem chega à persistência', async () => {
    const defects = switchAnswering(false);
    const decide = vi.fn<PixAutomaticAuthorizationStore['decide']>();
    const service = new PixAutomaticAuthorizationService({ decide } as unknown as PixAutomaticAuthorizationStore, defects);
    await expect(service.approve(customer, 'nao-e-uuid', { approvedLimit: '100.00' }, 'c')).rejects.toThrow();
    expect(defects.isActive).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
  });

  it('varredura: consulta a turma do acesso e entrega a resposta à transação', async () => {
    for (const answer of [false, true]) {
      const defects = switchAnswering(answer);
      const rescan = vi.fn<PixAutomaticOccurrenceStore['rescan']>().mockResolvedValue({ kind: 'DONE', counts: { generated: 0, due: 0, scheduled: 0 } });
      await new PixAutomaticOccurrenceService({ rescan } as unknown as PixAutomaticOccurrenceStore, defects).rescan(facilitator, 'corr-s');
      expect(defects.isActive.mock.calls).toEqual([[{ workspaceId: WS }, OPERATION, expect.stringMatching(/^d-[0-9a-f]{16}$/)]]);
      expect(rescan).toHaveBeenCalledWith(facilitator, 'corr-s', answer);
    }
  });

  it('relógio: consulta a turma só quando a data muda e entrega a resposta à transação', async () => {
    for (const answer of [false, true]) {
      const variant = vi.fn<(workspaceId: string) => Promise<boolean>>().mockResolvedValue(answer);
      const store = {
        current: vi.fn<SimulationClockStore['current']>().mockResolvedValue({ date: date('2027-01-31'), revision: 2 }),
        publish: vi.fn<SimulationClockStore['publish']>().mockResolvedValue('PUBLISHED'),
      };
      const service = new SimulationClockService(store, variant);
      await service.change(facilitator, 2, '2027-01-31', 'corr-igual');
      expect(variant).not.toHaveBeenCalled();
      await service.change(facilitator, 2, '2027-03-01', 'corr-muda');
      expect(variant.mock.calls).toEqual([[WS]]);
      expect(store.publish).toHaveBeenCalledWith(facilitator, 3, '2027-03-01', 'corr-muda', answer);
    }
  });

  it('ciclo do worker: uma consulta por turma e por ciclo, cada turma com a própria resposta', async () => {
    const defects = { isActive: vi.fn<DefectSwitch['isActive']>().mockImplementation((scope) => Promise.resolve(scope.workspaceId === OTHER_WS)) };
    const syncWorkspace = vi.fn<PixAutomaticProcessingStore['syncWorkspace']>().mockResolvedValue({ generated: 0, due: 0, scheduled: 0 });
    const store = {
      activeWorkspaces: () => Promise.resolve([WS, OTHER_WS]),
      syncWorkspace,
      claim: () => Promise.resolve([]),
      release: () => Promise.resolve(true),
      renew: () => Promise.resolve(true),
      consumeWakeRequests: () => Promise.resolve([]),
    } satisfies PixAutomaticProcessingStore;
    const executor: ClaimExecutor = { execute: () => Promise.resolve('NOT_DUE') };
    const service = new PixAutomaticProcessingService(store, executor, { workerId: 'w-0123456789abcdef', batch: 10, leaseSeconds: 60, windowSeconds: 86_400 }, defects);
    await service.runCycle(null, 'corr-ciclo');
    expect(defects.isActive.mock.calls.map((call) => [call[0].workspaceId, call[1]])).toEqual([[WS, OPERATION], [OTHER_WS, OPERATION]]);
    expect(syncWorkspace.mock.calls).toEqual([[WS, 'corr-ciclo', false], [OTHER_WS, 'corr-ciclo', true]]);
  });
});
