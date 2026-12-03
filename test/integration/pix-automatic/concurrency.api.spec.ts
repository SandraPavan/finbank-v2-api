// Decisões concorrentes sobre a mesma autorização de PIX Automático (DEV-054): um único estado válido e uma auditoria por
// transição efetiva. PostgreSQL real, pelas rotas, com repetições.
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Browser, type Reply, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness } from '../authentication/support.js';
import { authorizationKit, formattedCpf, type Scenario } from './support.js';

const ROUNDS = 8;

describe('decisões concorrentes (PostgreSQL real)', () => {
  let h: AuthHarness;
  let server: { app: NestExpressApplication; url: string };
  let kit: ReturnType<typeof authorizationKit>;
  let s: Scenario;
  let receiver: Browser;
  let payer: Browser;
  let payerAgain: Browser;

  const order = () => ({
    payerKeyType: 'CPF', payerKey: formattedCpf(s.payerKey.value), description: 'Assinatura', defaultAmount: '10.00', suggestedLimit: '20.00',
    dueDay: 5, startDate: '2090-01-05',
  });
  const create = (key = `conc-${randomUUID()}`) => receiver.api('POST', '/pix/automatic/authorizations', order(), { 'idempotency-key': key });
  const act = (browser: Browser, id: string, action: 'approve' | 'reject' | 'cancel', limit = '15.00') =>
    browser.api('POST', `/pix/automatic/authorizations/${id}/${action}`, action === 'approve' ? { approvedLimit: limit } : {});
  const transitions = async (id: string) =>
    (await h.db.client.auditRecord.findMany({
      where: { resourceId: id, operation: { startsWith: 'PIX_AUTOMATIC_AUTHORIZATION_', not: 'PIX_AUTOMATIC_AUTHORIZATION_REQUEST' } },
    })).length;
  const ok = (replies: Reply[]) => replies.filter((r) => r.status === 200).length;

  beforeAll(async () => {
    h = await authHarness();
    server = await startApp({ COOKIE_TRANSPORT: 'local-http' });
    kit = authorizationKit(h, () => server);
  });

  beforeEach(async () => {
    s = await kit.scenario();
    receiver = await kit.signedIn(s.receiver.person);
    payer = await kit.signedIn(s.payer.person);
    payerAgain = await kit.signedIn(s.payer.person);
  });

  afterAll(async () => {
    await server?.app.close();
    await h?.close();
  });

  it('aprovar e rejeitar ao mesmo tempo: só uma vence, a outra recebe 409, uma transição auditada', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const id = (await create()).body['authorizationId'] as string;
      const replies = await Promise.all([act(payer, id, 'approve'), act(payerAgain, id, 'reject')]);
      expect(replies.map((r) => r.status).sort(), `rodada ${round}`).toEqual([200, 409]);
      const winner = replies.find((r) => r.status === 200);
      const row = await h.db.client.pixAutomaticAuthorization.findUniqueOrThrow({ where: { id } });
      expect(row.status).toBe(winner?.body['status']);
      expect(await transitions(id)).toBe(1);
    }
  });

  it('cancelar (recebedor) e aprovar (pagador) ao mesmo tempo: estado final coerente e uma auditoria por resposta 200', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const id = (await create()).body['authorizationId'] as string;
      const replies = await Promise.all([act(receiver, id, 'cancel'), act(payer, id, 'approve')]);
      const row = await h.db.client.pixAutomaticAuthorization.findUniqueOrThrow({ where: { id } });
      // Cancelar primeiro barra a aprovação; aprovar primeiro permite cancelar a ACTIVE depois.
      expect(row.status, `rodada ${round}`).toBe('CANCELLED');
      expect(row.statusChangedBy).toBe('RECEIVER');
      expect(await transitions(id)).toBe(ok(replies));
      expect(row.approvedLimitCents === null).toBe(replies[1]?.status !== 200);
    }
  });

  it('a mesma aprovação duas vezes ao mesmo tempo: ambas 200 com o mesmo resultado, uma única transição', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const id = (await create()).body['authorizationId'] as string;
      const replies = await Promise.all([act(payer, id, 'approve'), act(payerAgain, id, 'approve')]);
      expect(replies.map((r) => r.status), `rodada ${round}`).toEqual([200, 200]);
      expect(replies[0]?.body).toEqual(replies[1]?.body);
      expect(await transitions(id)).toBe(1);
    }
  });

  it('a mesma solicitação (mesma chave) ao mesmo tempo: 201 e 200, uma única autorização', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const key = `conc-mesma-${round}-${randomUUID()}`;
      const replies = await Promise.all([create(key), create(key)]);
      expect(replies.map((r) => r.status).sort(), `rodada ${round}`).toEqual([200, 201]);
      expect(replies[0]?.body['authorizationId']).toBe(replies[1]?.body['authorizationId']);
    }
    expect(await h.db.client.pixAutomaticAuthorization.count({ where: { workspaceId: s.workspaceId } })).toBe(ROUNDS);
  });
});
