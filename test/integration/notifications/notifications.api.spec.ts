// Notificações do cliente por HTTP (DEV-059), em PostgreSQL real e pelo contrato publicado: lista do próprio cliente com
// filtro de não lidas e cursor, contagem, leitura idempotente, leitura de todas, isolamento entre clientes e turmas,
// facilitador fora das rotas de cliente, sessão exigida e validação das entradas.
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaOutboxDeliveryStore } from '../../../src/notifications/adapters/prisma-outbox-delivery.store.js';
import { OutboxDeliveryService } from '../../../src/notifications/application/outbox-delivery.service.js';
import { type Browser, call, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness } from '../authentication/support.js';
import { authorizationKit, formattedCpf, problem, type Scenario } from '../pix-automatic/support.js';

describe('notificações do cliente por HTTP (PostgreSQL real)', () => {
  let h: AuthHarness;
  let server: { app: NestExpressApplication; url: string };
  let kit: ReturnType<typeof authorizationKit>;
  let s: Scenario;
  let receiver: Browser;
  let payer: Browser;
  let desk: Browser;

  const order = (startDate = '2027-01-10') => ({
    payerKeyType: 'CPF', payerKey: formattedCpf(s.payerKey.value), description: 'Assinatura', defaultAmount: '10.00', suggestedLimit: '20.00',
    dueDay: 5, startDate,
  });
  const requested = async (startDate?: string): Promise<string> => {
    const created = await receiver.api('POST', '/pix/automatic/authorizations', order(startDate), { 'idempotency-key': `nap-${randomUUID()}` });
    expect(created.status).toBe(201);
    return created.body['authorizationId'] as string;
  };
  /**
   * Entrega até não restar evento disponível da turma. A outbox é compartilhada com as outras suítes e entregue do mais
   * antigo para o mais novo: drena o acúmulo enquanto houver progresso, sem um número fixo de rodadas.
   */
  async function deliverAll(): Promise<void> {
    const service = new OutboxDeliveryService(new PrismaOutboxDeliveryStore(h.app.client), { batch: 500, policy: { attempts: 5, retrySeconds: 1 } });
    let idle = 0;
    for (;;) {
      if ((await h.db.client.outboxEvent.count({ where: { workspaceId: s.workspaceId, status: { in: ['PENDING', 'RETRY_WAIT'] }, availableAt: { lte: new Date() } } })) === 0) {
        return;
      }
      const { outcomes } = await service.deliver();
      // Sem progresso: os eventos podem estar com outro worker; desiste só depois de várias voltas vazias seguidas.
      idle = outcomes.PROCESSED + outcomes.RETRY_WAIT + outcomes.FAILED === 0 ? idle + 1 : 0;
      if (idle > 50) {
        throw new Error('entrega sem progresso');
      }
      if (idle > 0) {
        await new Promise((done) => setTimeout(done, 20));
      }
    }
  }
  const list = (browser: Browser, query = '') => browser.api('GET', `/notifications${query}`);
  const items = (reply: { body: Record<string, unknown> }) => reply.body['items'] as Record<string, unknown>[];
  const unread = async (browser: Browser) => {
    const reply = await browser.api('GET', '/notifications/unread-count');
    expect(reply.status).toBe(200);
    return reply.body['unread'];
  };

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
    expect((await kit.setClock(desk, s.workspaceId, '2027-01-01')).status).toBe(200);
  });

  afterAll(async () => {
    await server?.app.close();
    await h?.close();
  });

  it('lista do próprio cliente, mais recentes primeiro, com cursor e filtro; valor formatado a partir de centavos', async () => {
    const ids = [await requested(), await requested(), await requested()];
    // Uma ocorrência com valor: aprovação e aviso prévio na véspera.
    expect((await payer.api('POST', `/pix/automatic/authorizations/${ids[0] ?? ''}/approve`, { approvedLimit: '15.00' })).status).toBe(200);
    expect((await kit.setClock(desk, s.workspaceId, '2027-02-04')).status).toBe(200);
    expect(await unread(payer)).toBe(0);
    await deliverAll();

    expect(await unread(payer)).toBe(4);
    // Recebedor: a aprovação e as duas pendentes expiradas pelo salto do relógio.
    expect(await unread(receiver)).toBe(3);
    const all = await list(payer);
    expect(all.status).toBe(200);
    expect(items(all).map((n) => n['type'])).toEqual(['OCCURRENCE_UPCOMING', 'AUTHORIZATION_REQUESTED', 'AUTHORIZATION_REQUESTED', 'AUTHORIZATION_REQUESTED']);
    expect(all.body['nextCursor']).toBeNull();
    const [upcoming] = items(all);
    expect(upcoming).toMatchObject({ authorizationId: ids[0], competence: '2027-02', dueDate: '2027-02-05', amount: '10.00', currency: 'BRL', readAt: null, rejectionReason: null });
    expect(items(all)[1]).toMatchObject({ occurrenceId: null, competence: null, dueDate: null, amount: null, currency: null });
    expect(Object.keys(upcoming ?? {}).sort()).toEqual(['amount', 'authorizationId', 'competence', 'createdAt', 'currency', 'dueDate', 'notificationId', 'occurrenceId', 'readAt', 'rejectionReason', 'type']);
    // Nenhum dado pessoal na notificação.
    for (const secret of [s.payer.person.email, s.receiver.person.email, s.payerKey.value]) {
      expect(all.text).not.toContain(secret);
    }

    // Paginação: duas páginas de dois, sem repetição nem lacuna.
    const first = await list(payer, '?limit=2');
    expect(items(first)).toHaveLength(2);
    expect(typeof first.body['nextCursor']).toBe('string');
    const second = await list(payer, `?limit=2&cursor=${String(first.body['nextCursor'])}`);
    expect(second.body['nextCursor']).toBeNull();
    expect([...items(first), ...items(second)].map((n) => n['notificationId'])).toEqual(items(all).map((n) => n['notificationId']));

    // Leitura: idempotente, mesmo readAt; o filtro de não lidas deixa de trazê-la.
    const id = String(upcoming?.['notificationId']);
    const read = await payer.api('POST', `/notifications/${id}/read`);
    expect(read.status).toBe(200);
    expect(read.body['readAt']).toEqual(expect.any(String));
    const again = await payer.api('POST', `/notifications/${id}/read`, {});
    expect(again.status).toBe(200);
    expect(again.body['readAt']).toBe(read.body['readAt']);
    expect(await unread(payer)).toBe(3);
    expect(items(await list(payer, '?unread=true')).map((n) => n['notificationId'])).not.toContain(id);
    expect(items(await list(payer, '?unread=true'))).toHaveLength(3);

    // Ler todas: as três restantes, depois nenhuma; o recebedor não é afetado.
    expect((await payer.api('POST', '/notifications/read-all')).body).toEqual({ updated: 3 });
    expect((await payer.api('POST', '/notifications/read-all')).body).toEqual({ updated: 0 });
    expect(await unread(payer)).toBe(0);
    expect(await unread(receiver)).toBe(3);
    // A leitura não muda nada além do readAt.
    const after = await list(payer);
    expect(items(after).map((n) => ({ ...n, readAt: null }))).toEqual(items(all));
  });

  it('isolamento: outro cliente da turma e cliente de outra turma não leem nem marcam; facilitador 403; sem sessão 401', async () => {
    await requested();
    await deliverAll();
    const [mine] = items(await list(payer));
    const id = String(mine?.['notificationId']);

    const third = await kit.signedIn((await kit.customerBeside(s.receiver.person)).person);
    expect(items(await list(third))).toEqual([]);
    expect(await unread(third)).toBe(0);
    problem(await third.api('POST', `/notifications/${id}/read`), 404, 'RESOURCE_NOT_FOUND');
    expect((await third.api('POST', '/notifications/read-all')).body).toEqual({ updated: 0 });

    const elsewhere = await kit.scenario();
    const outsider = await kit.signedIn(elsewhere.payer.person);
    expect(items(await list(outsider))).toEqual([]);
    problem(await outsider.api('POST', `/notifications/${id}/read`), 404, 'RESOURCE_NOT_FOUND');

    problem(await desk.api('GET', '/notifications'), 403, 'ACCESS_DENIED');
    problem(await desk.api('GET', '/notifications/unread-count'), 403, 'ACCESS_DENIED');
    problem(await desk.api('POST', `/notifications/${id}/read`), 403, 'ACCESS_DENIED');
    problem(await desk.api('POST', '/notifications/read-all'), 403, 'ACCESS_DENIED');
    problem(await call(server.url, 'GET', '/api/v1/notifications'), 401, 'AUTH_SESSION_REQUIRED');
    problem(await call(server.url, 'GET', '/api/v1/notifications/unread-count'), 401, 'AUTH_SESSION_REQUIRED');

    // Nada mudou para o dono.
    expect((await h.db.client.notification.findUniqueOrThrow({ where: { id } })).readAt).toBeNull();
    expect(await unread(payer)).toBe(1);
  });

  it('validação: filtro, limite, cursor, parâmetros desconhecidos, corpo e identificador', async () => {
    await requested();
    await deliverAll();
    for (const query of ['?unread=false', '?unread=1', '?limit=0', '?limit=101', '?limit=abc', '?limit=1.5', '?cursor=xyz', '?status=READ', `?cursor=${'a'.repeat(201)}`]) {
      problem(await list(payer, query), 400, 'VALIDATION_ERROR');
    }
    problem(await payer.api('GET', '/notifications/unread-count?unread=true'), 400, 'VALIDATION_ERROR');
    const [mine] = items(await list(payer));
    const id = String(mine?.['notificationId']);
    problem(await payer.api('POST', `/notifications/${id}/read`, { readAt: '2027-01-01' }), 400, 'VALIDATION_ERROR');
    problem(await payer.api('POST', '/notifications/read-all', { all: true }), 400, 'VALIDATION_ERROR');
    problem(await payer.api('POST', '/notifications/read-all?x=1'), 400, 'VALIDATION_ERROR');
    problem(await payer.api('POST', '/notifications/nao-e-uuid/read'), 404, 'RESOURCE_NOT_FOUND');
    problem(await payer.api('POST', `/notifications/${randomUUID()}/read`), 404, 'RESOURCE_NOT_FOUND');
    // Nenhuma recusa marcou a leitura.
    expect(await unread(payer)).toBe(1);
  });
});
