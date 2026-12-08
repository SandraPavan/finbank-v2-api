// Processamento do PIX Automático pelo worker (DEV-056), em PostgreSQL real e pelo usuário de execução: ciclo com a
// mesma sincronização da varredura, reivindicação atômica entre dois workers, lease pelo tempo real e fencing token,
// revisão do relógio, executor de teste que só libera (o pagamento é da DEV-057, em execution.spec), pausa por workspace, varredura que acorda o worker,
// arquivamento, isolamento e restrições do banco. Os ciclos são dirigidos sob demanda, sem esperar o intervalo.
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { IdentityError } from '../../../src/identity/domain/errors.js';
import { PrismaService } from '../../../src/persistence/prisma.service.js';
import { PrismaPixAutomaticProcessingStore } from '../../../src/pix-automatic/adapters/prisma-pix-automatic-processing.store.js';
import {
  type ClaimExecutor,
  type ClaimRequest,
  type ExecutionOutcome,
  PixAutomaticProcessingService,
} from '../../../src/pix-automatic/application/pix-automatic-processing.service.js';
import type { Claim } from '../../../src/pix-automatic/domain/processing.js';
import { runWorker } from '../../../src/pix-automatic/worker/run-worker.js';
import type { EventLog, LogEvent, LogFields } from '../../../src/observability/log.js';
import { type Browser, call, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness } from '../authentication/support.js';
import { authorizationKit, formattedCpf, problem, type Scenario } from './support.js';

const request = (workerId: string, change: Partial<ClaimRequest> = {}): ClaimRequest => ({ workerId, batch: 50, leaseSeconds: 60, windowSeconds: 86_400, ...change });
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Executor que segura a reivindicação (sem liberar), para provar exclusividade e lease. */
class Holding implements ClaimExecutor {
  readonly claims: Claim[] = [];
  execute(claim: Claim): Promise<ExecutionOutcome> {
    this.claims.push(claim);
    return Promise.resolve('STALE');
  }
}

/** Executor que só libera a reivindicação vigente, para isolar ciclo, reivindicação e lease do pagamento. */
class Releasing implements ClaimExecutor {
  constructor(private readonly store: PrismaPixAutomaticProcessingStore) {}
  async execute(claim: Claim): Promise<ExecutionOutcome> {
    return (await this.store.release(claim)) ? 'NOT_DUE' : 'STALE';
  }
}

describe('processamento do PIX Automático pelo worker (PostgreSQL real)', () => {
  let h: AuthHarness;
  let other: PrismaService;
  let server: { app: NestExpressApplication; url: string };
  let kit: ReturnType<typeof authorizationKit>;
  let storeA: PrismaPixAutomaticProcessingStore;
  let storeB: PrismaPixAutomaticProcessingStore;
  let s: Scenario;
  let receiver: Browser;
  let payer: Browser;
  let desk: Browser;

  const order = (scenario: Scenario, change: Record<string, unknown> = {}) => ({
    payerKeyType: 'CPF', payerKey: formattedCpf(scenario.payerKey.value), description: 'Assinatura', defaultAmount: '10.00', suggestedLimit: '20.00',
    dueDay: 5, startDate: '2027-01-10', ...change,
  });
  async function approved(scenario: Scenario = s, as: { receiver: Browser; payer: Browser } = { receiver, payer }): Promise<string> {
    const created = await as.receiver.api('POST', '/pix/automatic/authorizations', order(scenario), { 'idempotency-key': `proc-${randomUUID()}` });
    expect(created.status).toBe(201);
    const id = created.body['authorizationId'] as string;
    expect((await as.payer.api('POST', `/pix/automatic/authorizations/${id}/approve`, { approvedLimit: '15.00' })).status).toBe(200);
    return id;
  }
  const clock = async (date: string, workspaceId = s.workspaceId, browser = desk) => expect((await kit.setClock(browser, workspaceId, date)).status).toBe(200);
  const occurrences = (workspaceId = s.workspaceId) =>
    h.db.client.pixAutomaticOccurrence.findMany({ where: { workspaceId }, orderBy: [{ dueDate: 'asc' }, { id: 'asc' }] });
  const due = async (workspaceId = s.workspaceId) => (await occurrences(workspaceId)).filter((o) => o.status === 'DUE').map((o) => o.id);
  const claims = (workspaceId = s.workspaceId) => h.db.client.pixAutomaticClaim.findMany({ where: { workspaceId }, orderBy: { occurrenceId: 'asc' } });
  const releaseAll = async (store = storeA, workspaceId = s.workspaceId) => {
    for (const row of await claims(workspaceId)) {
      if (row.releasedAt === null) {
        await store.release({ occurrenceId: row.occurrenceId, workspaceId, fencingToken: row.fencingToken, clockRevision: row.clockRevision });
      }
    }
  };
  const pause = (browser = desk, workspaceId = s.workspaceId) => browser.api('POST', `/facilitator/workspaces/${workspaceId}/scheduler/pause`, {});
  const resume = (browser = desk, workspaceId = s.workspaceId) => browser.api('POST', `/facilitator/workspaces/${workspaceId}/scheduler/resume`, {});
  const service = (store = storeA, executor: ClaimExecutor = new Releasing(store), workerId = 'worker-a-0001') =>
    new PixAutomaticProcessingService(store, executor, request(workerId), { isActive: () => Promise.resolve(false) });

  beforeAll(async () => {
    h = await authHarness();
    // Segundo worker: outra conexão do usuário de execução, como um segundo processo.
    other = new PrismaService({ databaseUrl: inject('appDatabaseUrl') });
    await other.onModuleInit();
    server = await startApp({ COOKIE_TRANSPORT: 'local-http' });
    kit = authorizationKit(h, () => server);
    storeA = new PrismaPixAutomaticProcessingStore(h.app.client);
    storeB = new PrismaPixAutomaticProcessingStore(other.client);
  });

  beforeEach(async () => {
    s = await kit.scenario();
    receiver = await kit.signedIn(s.receiver.person);
    payer = await kit.signedIn(s.payer.person);
    desk = await kit.facilitatorOf(s.workspaceId);
    await clock('2027-01-01');
  });

  afterAll(async () => {
    await server?.app.close();
    await other?.onModuleDestroy();
    await h?.close();
  });

  describe('ciclo (AC-02, AC-05, AC-06)', () => {
    it('gera e atualiza como a varredura, reivindica as DUE com a revisão do relógio e libera sem mudar ocorrência nem dinheiro', async () => {
      await approved();
      // A mudança do relógio já gera e atualiza (DEV-055); o ciclo confirma e reivindica as DUE.
      await clock('2027-03-06');
      const before = await kit.money(s.workspaceId);
      const { revision } = (await desk.api('GET', `/facilitator/workspaces/${s.workspaceId}/clock`)).body as { revision: number };
      const report = await service().runCycle([s.workspaceId], 'corr-ciclo-0001');
      const [result] = report.workspaces;
      expect(result).toMatchObject({ workspaceId: s.workspaceId, result: 'DONE', claimed: 2, outcomes: { COMPLETED: 0, REJECTED: 0, HELD: 0, NOT_DUE: 2, STALE: 0, RETRY_SCHEDULED: 0, SUSPENDED: 0 }, failed: 0 });
      const rows = await occurrences();
      expect(rows.map((o) => `${o.competence}:${o.status}:${o.amountCents.toString()}`)).toEqual(['2027-02:DUE:1000', '2027-03:DUE:1000', '2027-04:SCHEDULED:1000']);
      const attempts = await claims();
      expect(attempts.map((c) => ({ token: c.fencingToken, worker: c.workerId, revision: c.clockRevision, released: c.releasedAt !== null }))).toEqual([
        { token: 1n, worker: 'worker-a-0001', revision, released: true },
        { token: 1n, worker: 'worker-a-0001', revision, released: true },
      ]);
      expect(await kit.money(s.workspaceId)).toEqual(before);
      const cycle = await h.db.client.pixAutomaticWorkspaceCycle.findUnique({ where: { workspaceId: s.workspaceId } });
      expect(cycle?.lastCorrelationId).toBe('corr-ciclo-0001');
      // Mesmo resultado da varredura: depois do ciclo, ela não tem nada a fazer.
      const rescan = await desk.api('POST', `/facilitator/workspaces/${s.workspaceId}/scheduler/rescan`, {});
      expect(rescan.body).toEqual({ generated: 0, due: 0, scheduled: 0 });
      // Repetir não duplica ocorrência nem tentativa; a nova reivindicação da mesma ocorrência recebe token maior.
      await service().runCycle([s.workspaceId], 'corr-ciclo-0002');
      expect((await occurrences()).length).toBe(3);
      expect((await claims()).map((c) => c.fencingToken)).toEqual([2n, 2n]);
      expect(await kit.audits(s.workspaceId, 'PIX_AUTOMATIC_OCCURRENCE_GENERATE')).toHaveLength(2);
    });

    it('mudar o relógio não reativa nem duplica tentativas; cada nova reivindicação grava a revisão vigente', async () => {
      await approved();
      await clock('2027-02-05');
      const holding = new Holding();
      await service(storeA, holding).runCycle([s.workspaceId], 'corr-relogio-01');
      const [held] = holding.claims;
      expect(held).toBeDefined();
      const first = held?.clockRevision ?? -1;
      // Avança com a reivindicação vigente: nada é reivindicado de novo, sem linha nova.
      await clock('2027-03-05');
      const again = new Holding();
      await service(storeB, again, 'worker-b-0001').runCycle([s.workspaceId], 'corr-relogio-02');
      expect(again.claims.map((c) => c.occurrenceId)).not.toContain(held?.occurrenceId);
      expect((await claims()).filter((c) => c.occurrenceId === held?.occurrenceId)).toHaveLength(1);
      expect(again.claims.every((c) => c.clockRevision > first)).toBe(true);
      // Retrocesso: as DUE voltam a SCHEDULED e não são reivindicadas; a tentativa vigente segue a mesma.
      await releaseAll();
      await clock('2027-01-20');
      expect(await due()).toEqual([]);
      expect(await storeA.claim(s.workspaceId, request('worker-a-0001'), 'corr-relogio-03')).toEqual([]);
    });
  });

  describe('reivindicação atômica (AC-03)', () => {
    it('dois workers simultâneos nunca reivindicam a mesma ocorrência (8 repetições)', async () => {
      await approved();
      await clock('2027-06-10');
      await service(storeA, new Holding()).runCycle([s.workspaceId], 'corr-preparo-01');
      await releaseAll();
      const open = await due();
      expect(open.length).toBe(5);
      for (let round = 1; round <= 8; round += 1) {
        const [a, b] = await Promise.all([
          storeA.claim(s.workspaceId, request('worker-a-0001', { batch: 3 }), `corr-disputa-${String(round)}`),
          storeB.claim(s.workspaceId, request('worker-b-0001', { batch: 3 }), `corr-disputa-${String(round)}`),
        ]);
        if (typeof a === 'string' || typeof b === 'string') {
          throw new Error('workspace deveria estar processável');
        }
        const taken = [...a, ...b].map((c) => c.occurrenceId);
        expect(new Set(taken).size, `rodada ${String(round)}`).toBe(taken.length);
        expect(taken.length).toBeLessThanOrEqual(open.length);
        const rows = await claims();
        expect(rows.filter((c) => c.releasedAt === null).map((c) => c.occurrenceId).sort()).toEqual([...taken].sort());
        // Um terceiro pedido não pega nenhuma das vigentes.
        const third = await storeA.claim(s.workspaceId, request('worker-c-0001'), 'corr-terceiro-1');
        expect(typeof third === 'string' ? [] : third.map((c) => c.occurrenceId).filter((x) => taken.includes(x))).toEqual([]);
        await releaseAll();
      }
      // Cada ocorrência teve tokens só crescentes, um por reivindicação.
      expect((await claims()).every((c) => c.fencingToken >= 2n)).toBe(true);
    });

    it('dois ciclos completos simultâneos: cada ocorrência reivindicada uma vez', async () => {
      await approved();
      await clock('2027-06-10');
      const [x, y] = [new Holding(), new Holding()];
      await Promise.all([
        service(storeA, x).runCycle([s.workspaceId], 'corr-dois-ciclo1'),
        service(storeB, y, 'worker-b-0001').runCycle([s.workspaceId], 'corr-dois-ciclo2'),
      ]);
      const taken = [...x.claims, ...y.claims].map((c) => c.occurrenceId);
      expect(new Set(taken).size).toBe(taken.length);
      expect(taken.sort()).toEqual((await due()).sort());
    });
  });

  describe('lease e fencing (AC-04)', () => {
    it('lease pelo tempo real: vencido, nova reivindicação com token maior; liberação e renovação com o token antigo recusadas', async () => {
      await approved();
      await clock('2027-02-05');
      const first = await storeA.claim(s.workspaceId, request('worker-a-0001', { leaseSeconds: 1 }), 'corr-lease-0001');
      if (typeof first === 'string') {
        throw new Error('processável');
      }
      const [old] = first;
      expect(old?.fencingToken).toBe(1n);
      expect(await storeB.claim(s.workspaceId, request('worker-b-0001'), 'corr-lease-0002')).toEqual([]);
      expect(await storeA.renew(old as Claim, 1)).toBe(true);
      await sleep(1_200);
      const second = await storeB.claim(s.workspaceId, request('worker-b-0001'), 'corr-lease-0003');
      expect(typeof second === 'string' ? null : second.map((c) => [c.occurrenceId, c.fencingToken])).toEqual([[old?.occurrenceId, 2n]]);
      const snapshot = await claims();
      expect(await storeA.release(old as Claim)).toBe(false);
      expect(await storeA.renew(old as Claim, 60)).toBe(false);
      expect(await claims()).toEqual(snapshot);
      const current = (second as Claim[])[0] as Claim;
      expect(await storeB.renew(current, 120)).toBe(true);
      expect(await storeB.release(current)).toBe(true);
      expect(await storeB.release(current)).toBe(false);
    });

    it('o lease não depende do relógio simulado: avançar a data não libera a reivindicação vigente', async () => {
      await approved();
      await clock('2027-02-05');
      const held = new Holding();
      await service(storeA, held).runCycle([s.workspaceId], 'corr-tempo-0001');
      expect(held.claims).toHaveLength(1);
      await clock('2028-02-05');
      const later = await storeB.claim(s.workspaceId, request('worker-b-0001', { batch: 500 }), 'corr-tempo-0002');
      expect(typeof later === 'string' ? null : later.map((c) => c.occurrenceId)).not.toContain(held.claims[0]?.occurrenceId);
    });
  });

  describe('pausa e retomada (AC-07, AC-10)', () => {
    it('pausa a turma: nada reivindicado nela, outras seguem; a tentativa em curso termina; retomar volta a reivindicar', async () => {
      await approved();
      await clock('2027-02-05');
      const t = await kit.scenario();
      const tDesk = await kit.facilitatorOf(t.workspaceId);
      await kit.setClock(tDesk, t.workspaceId, '2027-01-01');
      await approved(t, { receiver: await kit.signedIn(t.receiver.person), payer: await kit.signedIn(t.payer.person) });
      await kit.setClock(tDesk, t.workspaceId, '2027-02-05');

      const inFlight = new Holding();
      await service(storeA, inFlight).runCycle([s.workspaceId], 'corr-pausa-0001');
      expect(inFlight.claims).toHaveLength(1);
      const paused = await pause();
      expect(paused.status).toBe(200);
      expect(paused.body).toMatchObject({ paused: true, activeClaims: 1 });
      expect(typeof paused.body['changedAt']).toBe('string');
      // A tentativa reivindicada antes da pausa termina normalmente.
      expect(await storeA.release(inFlight.claims[0] as Claim)).toBe(true);

      const report = await service().runCycle([s.workspaceId, t.workspaceId], 'corr-pausa-0002');
      expect(report.workspaces.map((w) => [w.workspaceId, w.result])).toEqual([[s.workspaceId, 'PAUSED'], [t.workspaceId, 'DONE']]);
      expect((await claims()).map((c) => c.fencingToken)).toEqual([1n]);
      expect(await storeA.activeWorkspaces()).not.toContain(s.workspaceId);
      expect(await storeA.activeWorkspaces()).toContain(t.workspaceId);

      // Repetida: idempotente, sem nova revisão nem auditoria.
      expect((await pause()).body).toMatchObject({ paused: true });
      const resumed = await resume();
      expect(resumed.body).toMatchObject({ paused: false, activeClaims: 0 });
      expect((await resume()).body).toMatchObject({ paused: false });
      expect(await h.db.client.pixAutomaticProcessingRevision.count({ where: { workspaceId: s.workspaceId } })).toBe(2);
      const audits = (await kit.audits(s.workspaceId)).filter((a) => a.operation.startsWith('PIX_AUTOMATIC_SCHEDULER_'));
      expect(audits.map((a) => [a.operation, a.resourceType, a.resourceId, a.result])).toEqual([
        ['PIX_AUTOMATIC_SCHEDULER_PAUSE', 'WORKSPACE', s.workspaceId, 'CHANGED'],
        ['PIX_AUTOMATIC_SCHEDULER_RESUME', 'WORKSPACE', s.workspaceId, 'CHANGED'],
      ]);
      expect(audits[0]?.correlationId).toBe(paused.headers['x-correlation-id']);

      const back = await service().runCycle([s.workspaceId], 'corr-pausa-0003');
      expect(back.workspaces[0]).toMatchObject({ result: 'DONE', claimed: 1, outcomes: { NOT_DUE: 1 } });
      const state = await desk.api('GET', `/facilitator/workspaces/${s.workspaceId}/scheduler`);
      expect(state.status).toBe(200);
      expect(Object.keys(state.body).sort()).toEqual(['activeClaims', 'changedAt', 'lastCycleAt', 'paused']);
      expect(state.body).toMatchObject({ paused: false, activeClaims: 0 });
      expect(typeof state.body['lastCycleAt']).toBe('string');
    });

    it('a pausa espera a reivindicação em curso: depois da resposta, nenhuma reivindicação nova acontece', async () => {
      await approved();
      await clock('2027-06-10');
      // Várias rodadas de reivindicação concorrendo com a pausa; depois dela, zero reivindicações novas.
      const racing = Promise.all([1, 2, 3, 4].map((n) => storeA.claim(s.workspaceId, request('worker-a-0001', { batch: 1 }), `corr-corrida-${String(n)}`)));
      expect((await pause()).status).toBe(200);
      await racing;
      const after = (await claims()).length;
      expect(await storeB.claim(s.workspaceId, request('worker-b-0001'), 'corr-corrida-9')).toBe('PAUSED');
      expect((await claims()).length).toBe(after);
    });

    it('acesso: cliente 403, facilitador sem vínculo 404, sem sessão 401; corpo e consulta inesperados recusados', async () => {
      problem(await pause(receiver), 403, 'ACCESS_DENIED');
      const stranger = await kit.signedIn(await h.facilitator());
      expect((await pause(stranger)).status).toBe(404);
      expect((await stranger.api('GET', `/facilitator/workspaces/${s.workspaceId}/scheduler`)).status).toBe(404);
      const anonymous = await call(server.url, 'GET', `/api/v1/facilitator/workspaces/${s.workspaceId}/scheduler`);
      expect(anonymous.status).toBe(401);
      expect((await desk.api('POST', `/facilitator/workspaces/${s.workspaceId}/scheduler/pause`, { paused: true })).status).toBe(400);
      expect((await desk.api('GET', `/facilitator/workspaces/${s.workspaceId}/scheduler?x=1`)).status).toBe(400);
      expect(await h.db.client.pixAutomaticProcessingRevision.count({ where: { workspaceId: s.workspaceId } })).toBe(0);
    });
  });

  describe('varredura acorda o worker (AC-08, AC-11)', () => {
    it('a varredura registra o pedido com a correlação; o laço processa a turma sem esperar o intervalo', async () => {
      await approved();
      await clock('2027-02-05');
      const lines: { event: LogEvent; fields: LogFields }[] = [];
      const log: EventLog = { write: (_level, event, fields = {}) => void lines.push({ event, fields }) };
      const stop = new AbortController();
      // Ciclo periódico de 1 h: só o pedido da varredura explica um ciclo novo da turma.
      const loop = runWorker(service(), { cycleMs: 3_600_000, wakePollMs: 100, log }, stop.signal);
      try {
        await sleep(300);
        const reply = await desk.api('POST', `/facilitator/workspaces/${s.workspaceId}/scheduler/rescan`, {});
        expect(reply.status).toBe(200);
        const correlation = reply.headers['x-correlation-id'] as string;
        const deadline = Date.now() + 10_000;
        while ((await h.db.client.pixAutomaticWorkspaceCycle.findUnique({ where: { workspaceId: s.workspaceId } }))?.lastCorrelationId !== correlation) {
          expect(Date.now()).toBeLessThan(deadline);
          await sleep(100);
        }
        const pending = await h.db.client.pixAutomaticCycleRequest.findMany({ where: { workspaceId: s.workspaceId } });
        expect(pending.map((r) => [r.correlationId, r.consumedAt !== null])).toEqual([[correlation, true]]);
        // O ciclo da partida reivindicou e liberou (token 1); o do pedido reivindica de novo (token 2).
        const deadlineClaim = Date.now() + 5_000;
        while (!(await claims()).some((c) => c.fencingToken >= 2n && c.releasedAt !== null)) {
          expect(Date.now()).toBeLessThan(deadlineClaim);
          await sleep(50);
        }
        expect(lines.some((l) => l.event === 'worker.cycle' && l.fields.correlationId === correlation && l.fields.workspaceId === s.workspaceId)).toBe(true);
      } finally {
        stop.abort();
        await loop;
      }
      // Logs só com campos permitidos e sem dados pessoais.
      const text = JSON.stringify(lines);
      expect(text).not.toContain(s.receiver.person.email);
      expect(text).not.toContain(s.payerKey.value);
      expect(lines.at(-1)?.event).toBe('worker.stopped');
    });

    it('com a turma pausada, a varredura gera, o pedido é consumido e nada é reivindicado', async () => {
      await approved();
      await clock('2027-02-05');
      expect((await pause()).status).toBe(200);
      const reply = await desk.api('POST', `/facilitator/workspaces/${s.workspaceId}/scheduler/rescan`, {});
      expect(reply.status).toBe(200);
      const processing = service();
      const wake = await processing.consumeWakeRequests(100);
      expect(wake).toContainEqual({ workspaceId: s.workspaceId, correlationId: reply.headers['x-correlation-id'] });
      const report = await processing.runCycle([s.workspaceId], reply.headers['x-correlation-id'] as string);
      expect(report.workspaces[0]?.result).toBe('PAUSED');
      expect(await claims()).toEqual([]);
      expect(await processing.consumeWakeRequests(100)).not.toContainEqual(expect.objectContaining({ workspaceId: s.workspaceId }));
    });
  });

  describe('isolamento, arquivamento e cancelamento (AC-09)', () => {
    it('workspace arquivado não é processado e as rotas de pausa recusam com 409; o estado continua legível', async () => {
      await approved();
      await clock('2027-02-05');
      await h.db.client.workspace.update({ where: { id: s.workspaceId }, data: { status: 'ARCHIVED' } });
      expect(await storeA.activeWorkspaces()).not.toContain(s.workspaceId);
      const report = await service().runCycle([s.workspaceId], 'corr-arquivo-01');
      expect(report.workspaces[0]?.result).toBe('ARCHIVED');
      expect(await claims()).toEqual([]);
      problem(await pause(), 409, 'WORKSPACE_ARCHIVED');
      problem(await resume(), 409, 'WORKSPACE_ARCHIVED');
      expect((await desk.api('GET', `/facilitator/workspaces/${s.workspaceId}/scheduler`)).status).toBe(200);
    });

    it('cada reivindicação é só do próprio workspace', async () => {
      await approved();
      await clock('2027-03-05');
      const t = await kit.scenario();
      const tDesk = await kit.facilitatorOf(t.workspaceId);
      await kit.setClock(tDesk, t.workspaceId, '2027-01-01');
      await approved(t, { receiver: await kit.signedIn(t.receiver.person), payer: await kit.signedIn(t.payer.person) });
      await kit.setClock(tDesk, t.workspaceId, '2027-03-05');
      const held = new Holding();
      await service(storeA, held).runCycle([s.workspaceId], 'corr-isolado-01');
      const mine = new Set(await due(s.workspaceId));
      expect(held.claims.length).toBe(mine.size);
      expect(held.claims.every((c) => c.workspaceId === s.workspaceId && mine.has(c.occurrenceId))).toBe(true);
      expect(await claims(t.workspaceId)).toEqual([]);
    });

    it('cancelar a autorização com reivindicação vigente: ocorrências canceladas, a liberação termina e nada é reivindicado de novo', async () => {
      const id = await approved();
      await clock('2027-02-05');
      const held = new Holding();
      await service(storeA, held).runCycle([s.workspaceId], 'corr-cancela-01');
      expect(held.claims).toHaveLength(1);
      expect((await receiver.api('POST', `/pix/automatic/authorizations/${id}/cancel`, {})).status).toBe(200);
      expect((await occurrences()).every((o) => o.status === 'CANCELLED')).toBe(true);
      expect(await storeA.release(held.claims[0] as Claim)).toBe(true);
      expect(await storeB.claim(s.workspaceId, request('worker-b-0001'), 'corr-cancela-02')).toEqual([]);
    });
  });

  describe('restrições no banco (usuário de execução)', () => {
    const fails = async (work: Promise<unknown>, pattern: RegExp = /reivindica|libera|renova|token|DUE|histórico|permission|denied|foreign key|violates|check/i) => {
      let message = '';
      try {
        await work;
      } catch (error) {
        message = String((error as { message?: unknown }).message ?? error);
      }
      expect(message).toMatch(pattern);
    };

    it('reivindicação: token 1 só de DUE, nova só com lease vencido, liberação uma vez, sem remoção nem workspace trocado', async () => {
      await approved();
      await clock('2027-02-05');
      const [occurrence] = await due();
      const app = h.app.client;
      const insert = (token: number, ws = s.workspaceId) => app.$executeRaw`
        INSERT INTO "pix_automatic_claim" ("occurrence_id", "workspace_id", "fencing_token", "worker_id", "clock_revision", "lease_expires_at")
        VALUES (${occurrence}::uuid, ${ws}::uuid, ${token}, 'worker-x-0001', 0, clock_timestamp() + interval '1 minute')`;
      await fails(insert(2));
      const t = await kit.scenario();
      await fails(insert(1, t.workspaceId));
      expect(await insert(1)).toBe(1);
      await fails(app.$executeRaw`UPDATE "pix_automatic_claim" SET "fencing_token" = 2 WHERE "occurrence_id" = ${occurrence}::uuid`);
      await fails(app.$executeRaw`UPDATE "pix_automatic_claim" SET "worker_id" = 'worker-y-0001' WHERE "occurrence_id" = ${occurrence}::uuid`);
      await fails(app.$executeRaw`UPDATE "pix_automatic_claim" SET "lease_expires_at" = clock_timestamp() - interval '1 minute' WHERE "occurrence_id" = ${occurrence}::uuid`);
      expect(await app.$executeRaw`UPDATE "pix_automatic_claim" SET "released_at" = clock_timestamp() WHERE "occurrence_id" = ${occurrence}::uuid`).toBe(1);
      await fails(app.$executeRaw`UPDATE "pix_automatic_claim" SET "released_at" = clock_timestamp() WHERE "occurrence_id" = ${occurrence}::uuid`);
      await fails(app.$executeRaw`UPDATE "pix_automatic_claim" SET "fencing_token" = 1 WHERE "occurrence_id" = ${occurrence}::uuid`);
      await fails(app.$executeRaw`DELETE FROM "pix_automatic_claim" WHERE "occurrence_id" = ${occurrence}::uuid`);
      await fails(h.db.client.$executeRaw`DELETE FROM "pix_automatic_claim" WHERE "occurrence_id" = ${occurrence}::uuid`);
      await fails(h.db.client.$executeRaw`TRUNCATE "pix_automatic_claim" CASCADE`, /não é removido|truncate|restrict/i);
      await fails(app.$executeRaw`UPDATE "pix_automatic_claim" SET "workspace_id" = ${t.workspaceId}::uuid WHERE "occurrence_id" = ${occurrence}::uuid`);
      // Ocorrência que não está DUE não é reivindicada.
      await clock('2027-01-20');
      await fails(app.$executeRaw`
        UPDATE "pix_automatic_claim" SET "fencing_token" = 2, "released_at" = NULL, "claimed_at" = clock_timestamp(),
               "lease_expires_at" = clock_timestamp() + interval '1 minute' WHERE "occurrence_id" = ${occurrence}::uuid`);
    });

    it('revisões da pausa e pedidos de ciclo: só inserção; o pedido é consumido uma vez; correlação no formato', async () => {
      expect((await pause()).status).toBe(200);
      const app = h.app.client;
      await fails(app.$executeRaw`UPDATE "pix_automatic_processing_revision" SET "paused" = false WHERE "workspace_id" = ${s.workspaceId}::uuid`);
      await fails(h.db.client.$executeRaw`DELETE FROM "pix_automatic_processing_revision" WHERE "workspace_id" = ${s.workspaceId}::uuid`);
      await fails(app.$executeRaw`INSERT INTO "pix_automatic_cycle_request" ("workspace_id", "correlation_id") VALUES (${s.workspaceId}::uuid, 'x y')`);
      await app.$executeRaw`INSERT INTO "pix_automatic_cycle_request" ("workspace_id", "correlation_id") VALUES (${s.workspaceId}::uuid, 'corr-banco-0001')`;
      expect(await app.$executeRaw`UPDATE "pix_automatic_cycle_request" SET "consumed_at" = clock_timestamp() WHERE "correlation_id" = 'corr-banco-0001'`).toBe(1);
      await fails(app.$executeRaw`UPDATE "pix_automatic_cycle_request" SET "consumed_at" = clock_timestamp() WHERE "correlation_id" = 'corr-banco-0001'`);
      await fails(app.$executeRaw`UPDATE "pix_automatic_cycle_request" SET "correlation_id" = 'corr-banco-0002' WHERE "correlation_id" = 'corr-banco-0001'`);
      await fails(app.$executeRaw`DELETE FROM "pix_automatic_cycle_request" WHERE "correlation_id" = 'corr-banco-0001'`);
      // O usuário de execução não escolhe identificador nem instantes da revisão ou do pedido.
      await fails(app.$executeRaw`
        INSERT INTO "pix_automatic_processing_revision" ("id", "workspace_id", "revision", "paused", "created_by")
        VALUES (gen_random_uuid(), ${s.workspaceId}::uuid, 9, true, ${s.receiver.person.id}::uuid)`, /permission|denied/i);
      await fails(app.$executeRaw`
        INSERT INTO "pix_automatic_cycle_request" ("workspace_id", "correlation_id", "requested_at") VALUES (${s.workspaceId}::uuid, 'corr-banco-0003', now())`, /permission|denied/i);
    });

    it('falha de banco no adaptador vira erro tipado, sem detalhes', async () => {
      await expect(storeA.claim('nao-e-uuid', request('worker-a-0001'), 'corr-erro-0001')).rejects.toBeInstanceOf(IdentityError);
    });
  });

  describe('volume', () => {
    it('200 ocorrências DUE: reivindicadas uma única vez entre dois workers, em lotes', async () => {
      const ids: string[] = [];
      for (let n = 0; n < 10; n += 1) {
        ids.push(await approved());
      }
      // 20 competências vencidas por autorização (fev/2027 a set/2028).
      await clock('2028-09-05');
      await service(storeA, new Holding()).runCycle([s.workspaceId], 'corr-volume-0001');
      await releaseAll();
      expect((await due()).length).toBe(200);
      const started = performance.now();
      const taken: string[] = [];
      for (;;) {
        const [a, b] = await Promise.all([
          storeA.claim(s.workspaceId, request('worker-a-0001', { batch: 50 }), 'corr-volume-0002'),
          storeB.claim(s.workspaceId, request('worker-b-0001', { batch: 50 }), 'corr-volume-0002'),
        ]);
        const batch = [...(a as Claim[]), ...(b as Claim[])];
        if (batch.length === 0) {
          break;
        }
        taken.push(...batch.map((c) => c.occurrenceId));
      }
      const elapsed = performance.now() - started;
      process.stderr.write(`[DEV-056] volume: ${String(taken.length)} reivindicações em ${elapsed.toFixed(0)} ms\n`);
      expect(taken.length).toBe(200);
      expect(new Set(taken).size).toBe(200);
    });
  });
});
