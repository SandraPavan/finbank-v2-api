// Expiração da autorização de PIX Automático pela data simulada (DEV-054, D37 e D42), gravada na mesma transação em que o
// facilitador muda o relógio. PostgreSQL real, pelas rotas.
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Browser, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness } from '../authentication/support.js';
import { authorizationKit, formattedCpf, problem, type Scenario } from './support.js';

describe('expiração pela data simulada (PostgreSQL real)', () => {
  let h: AuthHarness;
  let server: { app: NestExpressApplication; url: string };
  let kit: ReturnType<typeof authorizationKit>;
  let s: Scenario;
  let receiver: Browser;
  let payer: Browser;
  let desk: Browser;

  const order = (scenario: Scenario, change: Record<string, unknown> = {}) => ({
    payerKeyType: 'CPF', payerKey: formattedCpf(scenario.payerKey.value), description: 'Assinatura', defaultAmount: '10.00', suggestedLimit: '20.00',
    dueDay: 10, startDate: '2027-01-10', ...change,
  });
  const create = (change: Record<string, unknown> = {}, browser: Browser = receiver, scenario: Scenario = s) =>
    browser.api('POST', '/pix/automatic/authorizations', order(scenario, change), { 'idempotency-key': `exp-${randomUUID()}` });
  const statusOf = async (id: string) => (await h.db.client.pixAutomaticAuthorization.findUniqueOrThrow({ where: { id } })).status;
  const clock = async (date: string) => expect((await kit.setClock(desk, s.workspaceId, date)).status).toBe(200);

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
    await clock('2027-01-01');
  });

  afterAll(async () => {
    await server?.app.close();
    await h?.close();
  });

  it('PENDING continua na data inicial e expira no dia seguinte, pelo sistema e com a correlação da mudança do relógio; depois não é aprovada', async () => {
    const id = (await create()).body['authorizationId'] as string;
    await clock('2027-01-10');
    expect(await statusOf(id)).toBe('PENDING');
    const advance = await kit.setClock(desk, s.workspaceId, '2027-01-11');
    expect(advance.status).toBe(200);
    const seen = await payer.api('GET', `/pix/automatic/authorizations/${id}`);
    expect(seen.body).toMatchObject({ status: 'EXPIRED', statusChangedBy: 'SYSTEM', approvedLimit: null });
    problem(await payer.api('POST', `/pix/automatic/authorizations/${id}/approve`, { approvedLimit: '15.00' }), 409, 'INVALID_STATE_TRANSITION');
    problem(await receiver.api('POST', `/pix/automatic/authorizations/${id}/cancel`, {}), 409, 'INVALID_STATE_TRANSITION');
    const [expired] = await kit.audits(s.workspaceId, 'PIX_AUTOMATIC_AUTHORIZATION_EXPIRE');
    const clockChanges = await h.db.client.auditRecord.findMany({ where: { workspaceId: s.workspaceId, operation: 'SIMULATION_CLOCK_CHANGE' }, orderBy: { occurredAt: 'asc' } });
    expect(expired).toMatchObject({ actorType: 'SYSTEM', actorIdentityId: null, resourceType: 'PIX_AUTOMATIC_AUTHORIZATION', resourceId: id, result: 'CHANGED' });
    expect(expired?.correlationId).toBe(clockChanges.at(-1)?.correlationId);
    expect(expired?.correlationId).toBe(advance.headers['x-correlation-id']);
  });

  it('ACTIVE expira depois da data final; sem data final não expira por data; terminais não mudam', async () => {
    const withEnd = (await create({ endDate: '2027-06-30' })).body['authorizationId'] as string;
    const withoutEnd = (await create()).body['authorizationId'] as string;
    const rejected = (await create()).body['authorizationId'] as string;
    for (const id of [withEnd, withoutEnd]) {
      expect((await payer.api('POST', `/pix/automatic/authorizations/${id}/approve`, { approvedLimit: '15.00' })).status).toBe(200);
    }
    await payer.api('POST', `/pix/automatic/authorizations/${rejected}/reject`, {});
    await clock('2027-06-30');
    expect(await statusOf(withEnd)).toBe('ACTIVE');
    await clock('2027-07-01');
    expect(await statusOf(withEnd)).toBe('EXPIRED');
    await clock('2099-12-31');
    expect(await statusOf(withoutEnd)).toBe('ACTIVE');
    expect(await statusOf(rejected)).toBe('REJECTED');
    const row = await h.db.client.pixAutomaticAuthorization.findUniqueOrThrow({ where: { id: withEnd } });
    expect(row).toMatchObject({ statusChangedBy: 'SYSTEM', approvedLimitCents: 1_500n });
    expect(await kit.audits(s.workspaceId, 'PIX_AUTOMATIC_AUTHORIZATION_EXPIRE')).toHaveLength(1);
  });

  it('retroceder o relógio não reativa nada e um novo avanço não grava expiração de novo', async () => {
    const id = (await create()).body['authorizationId'] as string;
    await clock('2027-02-01');
    expect(await statusOf(id)).toBe('EXPIRED');
    await clock('2026-12-01');
    expect((await payer.api('GET', `/pix/automatic/authorizations/${id}`)).body['status']).toBe('EXPIRED');
    problem(await payer.api('POST', `/pix/automatic/authorizations/${id}/approve`, { approvedLimit: '15.00' }), 409, 'INVALID_STATE_TRANSITION');
    await clock('2027-03-01');
    expect(await kit.audits(s.workspaceId, 'PIX_AUTOMATIC_AUTHORIZATION_EXPIRE')).toHaveLength(1);
    // Com o relógio de volta antes da data inicial, uma solicitação nova vale normalmente.
    await clock('2027-01-05');
    expect((await create()).status).toBe(201);
  });

  it('cada workspace usa o próprio relógio', async () => {
    const other = await kit.scenario();
    const otherReceiver = await kit.signedIn(other.receiver.person);
    const otherDesk = await kit.facilitatorOf(other.workspaceId);
    expect((await kit.setClock(otherDesk, other.workspaceId, '2027-01-01')).status).toBe(200);
    const mine = (await create()).body['authorizationId'] as string;
    const theirs = (await create({}, otherReceiver, other)).body['authorizationId'] as string;
    await clock('2027-02-01');
    expect([await statusOf(mine), await statusOf(theirs)]).toEqual(['EXPIRED', 'PENDING']);
  });

  it('solicitação disputando com a mudança do relógio: nunca fica PENDING com data inicial já passada (repetições)', async () => {
    for (let round = 0; round < 8; round += 1) {
      await clock('2027-01-10');
      const [created, moved] = await Promise.all([create({ startDate: '2027-01-10' }), kit.setClock(desk, s.workspaceId, '2027-01-11')]);
      expect(moved.status).toBe(200);
      if (created.status === 201) {
        expect(await statusOf(created.body['authorizationId'] as string), `rodada ${round}`).toBe('EXPIRED');
      } else {
        problem(created, 422, 'PIX_AUTOMATIC_TERMS_INVALID');
      }
    }
    const stale = await h.db.client.pixAutomaticAuthorization.count({ where: { workspaceId: s.workspaceId, status: 'PENDING', startDate: { lt: new Date('2027-01-11') } } });
    expect(stale).toBe(0);
  });

  it('aprovação disputando com a mudança do relógio: ou aprova antes (ACTIVE) ou encontra EXPIRED (repetições)', async () => {
    for (let round = 0; round < 8; round += 1) {
      await clock('2027-01-10');
      const id = (await create({ startDate: '2027-01-10' })).body['authorizationId'] as string;
      const [approved, moved] = await Promise.all([
        payer.api('POST', `/pix/automatic/authorizations/${id}/approve`, { approvedLimit: '15.00' }),
        kit.setClock(desk, s.workspaceId, '2027-01-11'),
      ]);
      expect(moved.status).toBe(200);
      const final = await statusOf(id);
      if (approved.status === 200) {
        expect(final, `rodada ${round}`).toBe('ACTIVE');
      } else {
        problem(approved, 409, 'INVALID_STATE_TRANSITION');
        expect(final, `rodada ${round}`).toBe('EXPIRED');
      }
    }
  });
});
