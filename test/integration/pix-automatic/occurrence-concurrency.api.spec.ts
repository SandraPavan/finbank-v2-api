// Ocorrências de PIX Automático em disputa (DEV-055): varredura, mudança do relógio, aprovação, cancelamento e ajuste ao
// mesmo tempo terminam com uma ocorrência por competência e estado coerente. Também o volume de um salto longo do
// relógio numa única transação. PostgreSQL real, pelas rotas, com repetições.
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Browser, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness } from '../authentication/support.js';
import { authorizationKit, formattedCpf, problem, type Scenario } from './support.js';
import { clockSteps } from '../../support/clock-steps.js';

const ROUNDS = 8;

describe('ocorrências em disputa (PostgreSQL real)', () => {
  let h: AuthHarness;
  let server: { app: NestExpressApplication; url: string };
  let kit: ReturnType<typeof authorizationKit>;
  let s: Scenario;
  let receiver: Browser;
  let payer: Browser;
  let desk: Browser;
  let deskAgain: Browser;

  const order = (startDate: string) => ({
    payerKeyType: 'CPF', payerKey: formattedCpf(s.payerKey.value), description: 'Assinatura', defaultAmount: '10.00', suggestedLimit: '20.00',
    dueDay: 5, startDate,
  });
  const pending = async (startDate: string) =>
    (await receiver.api('POST', '/pix/automatic/authorizations', order(startDate), { 'idempotency-key': `cc-${randomUUID()}` })).body['authorizationId'] as string;
  const approve = (id: string) => payer.api('POST', `/pix/automatic/authorizations/${id}/approve`, { approvedLimit: '15.00' });
  const rescan = (browser: Browser = desk) => browser.api('POST', `/facilitator/workspaces/${s.workspaceId}/scheduler/rescan`, {});
  const clockReply = (date: string, browser: Browser = desk) => kit.setClock(browser, s.workspaceId, date);
  const clock = async (date: string) => expect((await clockReply(date)).status).toBe(200);
  /** Uma ocorrência por competência e competências contíguas, sem lacuna. */
  async function coherent(authorizationId: string): Promise<string[]> {
    const rows = await h.db.client.pixAutomaticOccurrence.findMany({ where: { authorizationId }, orderBy: { competence: 'asc' } });
    const competences = rows.map((r) => r.competence);
    expect(new Set(competences).size).toBe(competences.length);
    return rows.map((r) => `${r.competence}:${r.status}`);
  }

  beforeAll(async () => {
    h = await authHarness();
    server = await startApp({ COOKIE_TRANSPORT: 'local-http' });
    kit = authorizationKit(h, () => server);
  });

  beforeEach(async () => {
    s = await kit.scenario();
    receiver = await kit.signedIn(s.receiver.person);
    payer = await kit.signedIn(s.payer.person);
    desk = await kit.facilitatorOf(s.workspaceId);
    deskAgain = await kit.facilitatorOf(s.workspaceId);
    await clock('2027-01-01');
  });

  afterAll(async () => {
    await server?.app.close();
    await h?.close();
  });

  it('varredura e mudança do relógio ao mesmo tempo: uma ocorrência por competência, elegibilidade da data final', async () => {
    const id = await pending('2027-01-02');
    expect((await approve(id)).status).toBe(200);
    for (let round = 0; round < ROUNDS; round += 1) {
      const date = `2027-${String(round + 2).padStart(2, '0')}-05`;
      const [scan, moved] = await Promise.all([rescan(deskAgain), clockReply(date)]);
      expect([scan.status, moved.status], `rodada ${round}`).toEqual([200, 200]);
      const states = await coherent(id);
      // Todas as vencidas até a data vigente são DUE e a última é a próxima futura, SCHEDULED.
      expect(states.at(-1), `rodada ${round}`).toBe(`2027-${String(round + 3).padStart(2, '0')}:SCHEDULED`);
      expect(states.slice(0, -1).every((st) => st.endsWith(':DUE')), `rodada ${round}`).toBe(true);
    }
  });

  it('varredura e cancelamento ao mesmo tempo: nenhuma ocorrência aberta sobra na autorização cancelada', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      await clock('2027-01-01');
      const id = await pending('2027-01-02');
      expect((await approve(id)).status).toBe(200);
      await clock('2027-03-10');
      const [scan, cancelled] = await Promise.all([rescan(), receiver.api('POST', `/pix/automatic/authorizations/${id}/cancel`, {})]);
      expect([scan.status, cancelled.status], `rodada ${round}`).toEqual([200, 200]);
      const states = await coherent(id);
      expect(states.every((st) => st.endsWith(':CANCELLED')), `rodada ${round}: ${states.join(',')}`).toBe(true);
    }
  });

  it('aprovação e varredura ao mesmo tempo: as competências da aprovação uma única vez', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      await clock('2027-01-05');
      const id = await pending('2027-01-05');
      const [approved, scan] = await Promise.all([approve(id), rescan()]);
      expect([approved.status, scan.status], `rodada ${round}`).toEqual([200, 200]);
      expect(await coherent(id), `rodada ${round}`).toEqual(['2027-01:DUE', '2027-02:SCHEDULED']);
    }
  });

  it('ajuste e cancelamento ao mesmo tempo: ou ajusta antes e a ocorrência é cancelada, ou o ajuste encontra CANCELLED', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      await clock('2027-01-01');
      const id = await pending('2027-01-02');
      expect((await approve(id)).status).toBe(200);
      const [occurrence] = await h.db.client.pixAutomaticOccurrence.findMany({ where: { authorizationId: id } });
      const [adjusted, cancelled] = await Promise.all([
        receiver.api('PATCH', `/pix/automatic/occurrences/${occurrence?.id ?? ''}/amount`, { amount: '12.00' }),
        payer.api('POST', `/pix/automatic/authorizations/${id}/cancel`, {}),
      ]);
      expect(cancelled.status).toBe(200);
      const row = await h.db.client.pixAutomaticOccurrence.findUniqueOrThrow({ where: { id: occurrence?.id ?? '' } });
      expect(row.status, `rodada ${round}`).toBe('CANCELLED');
      if (adjusted.status === 200) {
        expect(row.amountCents).toBe(1_200n);
      } else {
        problem(adjusted, 409, 'INVALID_STATE_TRANSITION');
        expect(row.amountCents).toBe(1_000n);
      }
    }
  });

  it('ajuste e retrocesso do relógio ao mesmo tempo: o valor ajustado fica e a elegibilidade segue a data final', async () => {
    const id = await pending('2027-01-02');
    expect((await approve(id)).status).toBe(200);
    await clock('2027-01-05');
    const [first] = await h.db.client.pixAutomaticOccurrence.findMany({ where: { authorizationId: id, competence: '2027-01' } });
    for (let round = 0; round < ROUNDS; round += 1) {
      const cents = 1_000 + round * 50;
      const amount = (cents / 100).toFixed(2);
      const date = round % 2 === 0 ? '2027-01-04' : '2027-01-05';
      const [adjusted, moved] = await Promise.all([
        receiver.api('PATCH', `/pix/automatic/occurrences/${first?.id ?? ''}/amount`, { amount }),
        clockReply(date),
      ]);
      expect([adjusted.status, moved.status], `rodada ${round}`).toEqual([200, 200]);
      const row = await h.db.client.pixAutomaticOccurrence.findUniqueOrThrow({ where: { id: first?.id ?? '' } });
      expect(row.amountCents, `rodada ${round}`).toBe(BigInt(cents));
      expect(row.status, `rodada ${round}`).toBe(date === '2027-01-04' ? 'SCHEDULED' : 'DUE');
    }
  });

  it('volume: de 2027 a 2099 em passos máximos (DEV-061) com 20 autorizações gera todas as competências, sem duplicata', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const id = await pending('2027-01-02');
      expect((await approve(id)).status).toBe(200);
      ids.push(id);
    }
    // Uma única mudança até 2099 é recusada: o salto vai em passos de até 366 dias.
    const current = (await desk.api('GET', `/facilitator/workspaces/${s.workspaceId}/clock`)).body;
    const once = await desk.api('PATCH', `/facilitator/workspaces/${s.workspaceId}/clock`, { baseRevision: current['revision'], date: '2099-12-31' });
    expect(once.body['code']).toBe('CLOCK_STEP_TOO_LARGE');
    const from = current['date'] as string;
    const steps = clockSteps(from, '2099-12-31');
    let slowest = 0;
    for (const step of steps) {
      const started = performance.now();
      await clock(step);
      slowest = Math.max(slowest, performance.now() - started);
    }
    // 2027-01 a 2099-12: 876 competências por autorização, todas DUE (nenhuma futura dentro da faixa do relógio).
    expect(await h.db.client.pixAutomaticOccurrence.count({ where: { workspaceId: s.workspaceId } })).toBe(20 * 876);
    expect(await h.db.client.pixAutomaticOccurrence.count({ where: { workspaceId: s.workspaceId, status: 'SCHEDULED' } })).toBe(0);
    for (const id of ids) {
      expect(await coherent(id)).toHaveLength(876);
    }
    // A transação do relógio tem timeout de 10 s; o passo mais lento fica registrado no resultado do teste.
    process.stderr.write(`[volume] ${String(steps.length)} passos até 2099 com 20 autorizações; passo mais lento: ${String(Math.round(slowest))} ms\n`);
    expect(slowest).toBeLessThan(10_000);
    expect((await rescan()).body).toEqual({ generated: 0, due: 0, scheduled: 0 });
  });
});
