// Outbox transacional e notificações (DEV-059), em PostgreSQL real e pelo usuário de execução: evento gravado na
// transação do fato (desfeita, sem evento), envelope mínimo, destinatários pela parte afetada, aviso prévio único pela
// data simulada, falha técnica sem evento, entrega idempotente entre dois workers, retentativa e falha final rastreáveis,
// nenhum efeito financeiro e restrições do banco.
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { PrismaOutboxDeliveryStore } from '../../../src/notifications/adapters/prisma-outbox-delivery.store.js';
import { OutboxDeliveryService } from '../../../src/notifications/application/outbox-delivery.service.js';
import type { DeliveryPolicy } from '../../../src/notifications/domain/delivery.js';
import { PrismaService } from '../../../src/persistence/prisma.service.js';
import { expireAuthorizationsWithin } from '../../../src/pix-automatic/adapters/prisma-pix-automatic-authorization.store.js';
import { PrismaPixAutomaticExecutor } from '../../../src/pix-automatic/adapters/prisma-pix-automatic-execution.store.js';
import { syncOccurrencesWithin } from '../../../src/pix-automatic/adapters/prisma-pix-automatic-occurrence.store.js';
import { PrismaPixAutomaticProcessingStore } from '../../../src/pix-automatic/adapters/prisma-pix-automatic-processing.store.js';
import { PixAutomaticProcessingService } from '../../../src/pix-automatic/application/pix-automatic-processing.service.js';
import type { RecoveryPolicy } from '../../../src/pix-automatic/domain/recovery.js';
import { parseBusinessDate } from '../../../src/simulation-clock/domain/business-date.js';
import { type Browser, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness } from '../authentication/support.js';
import { authorizationKit, formattedCpf, type Scenario } from '../pix-automatic/support.js';

const POLICY: DeliveryPolicy = { attempts: 5, retrySeconds: 1 };
const RECOVERY: RecoveryPolicy = { attempts: 3, firstDelaySeconds: 1, nextDelaySeconds: 1, windowSeconds: 86_400 };
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe('outbox e notificações do PIX Automático (PostgreSQL real)', () => {
  let h: AuthHarness;
  let other: PrismaService;
  let server: { app: NestExpressApplication; url: string };
  let kit: ReturnType<typeof authorizationKit>;
  let s: Scenario;
  let receiver: Browser;
  let payer: Browser;
  let desk: Browser;

  const order = (change: Record<string, unknown> = {}) => ({
    payerKeyType: 'CPF', payerKey: formattedCpf(s.payerKey.value), description: 'Assinatura', defaultAmount: '10.00', suggestedLimit: '20.00',
    dueDay: 5, startDate: '2027-01-10', ...change,
  });
  async function requested(change: Record<string, unknown> = {}, key = `ntf-${randomUUID()}`): Promise<string> {
    const created = await receiver.api('POST', '/pix/automatic/authorizations', order(change), { 'idempotency-key': key });
    expect([200, 201], JSON.stringify(created.body)).toContain(created.status);
    return created.body['authorizationId'] as string;
  }
  async function approved(change: Record<string, unknown> = {}): Promise<string> {
    const id = await requested(change);
    expect((await payer.api('POST', `/pix/automatic/authorizations/${id}/approve`, { approvedLimit: '15.00' })).status).toBe(200);
    return id;
  }
  const clock = async (date: string) => expect((await kit.setClock(desk, s.workspaceId, date)).status).toBe(200);
  const events = () => h.db.client.outboxEvent.findMany({ where: { workspaceId: s.workspaceId }, orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }] });
  const typesOf = async (aggregateId?: string) => (await events()).filter((e) => aggregateId === undefined || e.aggregateId === aggregateId).map((e) => e.eventType);
  const notifications = (identityId: string) => h.db.client.notification.findMany({ where: { workspaceId: s.workspaceId, identityId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  const typesFor = async (identityId: string) => (await notifications(identityId)).map((n) => n.type).sort();
  const occurrences = () => h.db.client.pixAutomaticOccurrence.findMany({ where: { workspaceId: s.workspaceId }, orderBy: [{ dueDate: 'asc' }, { id: 'asc' }] });
  const delivery = (client = h.app.client, policy = POLICY, lockTimeoutMs = 200) => new OutboxDeliveryService(new PrismaOutboxDeliveryStore(client, { lockTimeoutMs }), { batch: 500, policy });
  /**
   * Entrega até não restar evento disponível da turma. A outbox é compartilhada com as outras suítes e entregue do mais
   * antigo para o mais novo: drena o acúmulo enquanto houver progresso, sem um número fixo de rodadas.
   */
  async function deliverAll(service = delivery()): Promise<void> {
    let idle = 0;
    for (;;) {
      const pending = await h.db.client.outboxEvent.count({ where: { workspaceId: s.workspaceId, status: { in: ['PENDING', 'RETRY_WAIT'] }, availableAt: { lte: new Date() } } });
      if (pending === 0) {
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
  const cycle = (policy = RECOVERY, correlationId = `corr-ntf-${randomUUID().slice(0, 8)}`) =>
    new PixAutomaticProcessingService(new PrismaPixAutomaticProcessingStore(h.app.client), new PrismaPixAutomaticExecutor(h.app.client, policy, { lockTimeoutMs: 200 }), {
      workerId: 'worker-n-0001', batch: 50, leaseSeconds: 60, windowSeconds: 86_400,
    }, { isActive: () => Promise.resolve(false) }).runCycle([s.workspaceId], correlationId);
  /** Trava uma linha em outra transação enquanto `work` roda (falha transitória real por lock_timeout). */
  async function holding<T>(sql: (tx: { $queryRaw: PrismaService['client']['$queryRaw'] }) => Promise<unknown>, work: () => Promise<T>): Promise<T> {
    let release = (): void => undefined;
    const gate = new Promise<void>((done) => (release = done));
    let locked = (): void => undefined;
    const ready = new Promise<void>((done) => (locked = done));
    const holder = h.db.client.$transaction(async (tx) => {
      await sql(tx);
      locked();
      await gate;
    }, { maxWait: 5_000, timeout: 30_000 });
    await ready;
    try {
      return await work();
    } finally {
      release();
      await holder;
    }
  }
  const fails = async (work: Promise<unknown>, pattern: RegExp) => {
    let message = '';
    try {
      await work;
    } catch (error) {
      message = String((error as { message?: unknown }).message ?? error);
    }
    expect(message).toMatch(pattern);
  };

  beforeAll(async () => {
    h = await authHarness();
    other = new PrismaService({ databaseUrl: inject('appDatabaseUrl') });
    await other.onModuleInit();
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
    await other?.onModuleDestroy();
    await h?.close();
  });

  describe('gravação na transação do fato (AC-01, AC-02, AC-05)', () => {
    it('solicitação, aprovação, rejeição, cancelamento por cada parte e expiração: evento mínimo e a parte afetada notificada', async () => {
      const key = `ntf-${randomUUID()}`;
      const a1 = await requested({}, key);
      // Repetição idempotente: nenhum segundo evento.
      expect(await requested({}, key)).toBe(a1);
      expect((await payer.api('POST', `/pix/automatic/authorizations/${a1}/approve`, { approvedLimit: '15.00' })).status).toBe(200);
      const a2 = await requested();
      expect((await payer.api('POST', `/pix/automatic/authorizations/${a2}/reject`, {})).status).toBe(200);
      const a3 = await requested();
      expect((await receiver.api('POST', `/pix/automatic/authorizations/${a3}/cancel`, {})).status).toBe(200);
      const a4 = await approved();
      expect((await payer.api('POST', `/pix/automatic/authorizations/${a4}/cancel`, {})).status).toBe(200);
      const a5 = await requested({ startDate: '2027-01-05' });
      // Recusa não grava evento: aprovar uma rejeitada.
      expect((await payer.api('POST', `/pix/automatic/authorizations/${a2}/approve`, { approvedLimit: '15.00' })).status).toBe(409);
      await clock('2027-01-06');

      expect(await typesOf(a1)).toEqual(['pix.authorization.requested', 'pix.authorization.approved']);
      expect(await typesOf(a2)).toEqual(['pix.authorization.requested', 'pix.authorization.rejected']);
      expect(await typesOf(a3)).toEqual(['pix.authorization.requested', 'pix.authorization.cancelled']);
      expect(await typesOf(a4)).toEqual(['pix.authorization.requested', 'pix.authorization.approved', 'pix.authorization.cancelled']);
      expect(await typesOf(a5)).toEqual(['pix.authorization.requested', 'pix.authorization.expired']);

      // Envelope (§17): versão, agregado, correlação no formato da auditoria e dados só com identificadores.
      const all = await events();
      for (const event of all) {
        expect(event).toMatchObject({ eventVersion: 1, status: 'PENDING', attempts: 0, causationId: null });
        expect(event.correlationId).toMatch(/^[A-Za-z0-9._-]{8,64}$/);
        const data = event.data as Record<string, unknown>;
        expect(Object.keys(data).sort()).toEqual(
          event.eventType.endsWith('cancelled') ? ['actor', 'authorizationId', 'payerIdentityId', 'receiverIdentityId'] : ['authorizationId', 'payerIdentityId', 'receiverIdentityId'],
        );
        expect(data).toMatchObject({ authorizationId: event.aggregateId, payerIdentityId: s.payer.person.id, receiverIdentityId: s.receiver.person.id });
      }
      expect((await events()).find((e) => e.aggregateId === a3 && e.eventType.endsWith('cancelled'))?.data).toMatchObject({ actor: 'RECEIVER' });
      const serialized = JSON.stringify(all);
      for (const secret of [s.payer.person.email, s.receiver.person.email, s.payerKey.value, s.payer.cpf, s.receiver.cpf]) {
        expect(serialized).not.toContain(secret);
      }

      await deliverAll();
      // D62: solicitação ao pagador; aprovação, rejeição e expiração ao recebedor; cancelamento à outra parte.
      expect(await typesFor(s.payer.person.id)).toEqual(['AUTHORIZATION_CANCELLED', ...Array<string>(5).fill('AUTHORIZATION_REQUESTED')]);
      expect(await typesFor(s.receiver.person.id)).toEqual(['AUTHORIZATION_APPROVED', 'AUTHORIZATION_APPROVED', 'AUTHORIZATION_CANCELLED', 'AUTHORIZATION_EXPIRED', 'AUTHORIZATION_REJECTED']);
      expect((await notifications(s.payer.person.id)).find((n) => n.type === 'AUTHORIZATION_CANCELLED')?.authorizationId).toBe(a3);
      expect((await notifications(s.receiver.person.id)).find((n) => n.type === 'AUTHORIZATION_CANCELLED')?.authorizationId).toBe(a4);
      expect((await events()).every((e) => e.status === 'PROCESSED' && e.processedAt !== null)).toBe(true);
    });

    it('transação desfeita não deixa evento (expiração e aviso prévio dentro de uma transação abortada)', async () => {
      const id = await requested({ startDate: '2027-01-05' });
      const approvedId = await approved({ startDate: '2027-01-02' });
      const before = await events();
      await fails(h.app.client.$transaction(async (tx) => {
        expect(await expireAuthorizationsWithin(tx, s.workspaceId, parseBusinessDate('2027-01-06'), 'corr-ntf-abort1')).toBe(1);
        await syncOccurrencesWithin(tx, s.workspaceId, { date: parseBusinessDate('2027-02-04'), revision: 99 }, 'corr-ntf-abort1');
        // Expiração da pendente e avisos de janeiro e fevereiro da aprovada (a geração chega a fevereiro).
        expect(await tx.outboxEvent.count({ where: { workspaceId: s.workspaceId, eventType: { in: ['pix.authorization.expired', 'pix.occurrence.upcoming'] } } })).toBe(3);
        throw new Error('desfaz');
      }), /desfaz/);
      expect(await events()).toEqual(before);
      expect((await h.db.client.pixAutomaticAuthorization.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');
      expect(approvedId).toEqual(expect.any(String));
    });
  });

  describe('resultado do pagamento (AC-01, AC-05, AC-07, AC-10)', () => {
    it('conclusão e rejeição gravadas no compromisso; falha técnica e suspensão sem evento; depois, uma única conclusão', async () => {
      await kit.credit(desk, s.workspaceId, s.payer, '15.00');
      const id = await approved();
      await clock('2027-02-05');
      // Falha técnica real (trava na conta do pagador) até a suspensão: nenhum evento de ocorrência novo.
      const suspendAfterOne: RecoveryPolicy = { ...RECOVERY, attempts: 1 };
      await holding((tx) => tx.$queryRaw`SELECT 1 FROM "account" WHERE "id" = ${s.payer.accountId}::uuid FOR UPDATE`, () => cycle(suspendAfterOne));
      const [feb] = await occurrences();
      expect(await h.db.client.pixAutomaticRetry.findUnique({ where: { occurrenceId: feb?.id ?? '' } })).toMatchObject({ suspensionReason: 'EXHAUSTED' });
      expect(await typesOf(feb?.id)).toEqual(['pix.occurrence.upcoming']);
      // Nova série pelo facilitador e pagamento: uma conclusão.
      expect((await desk.api('POST', `/facilitator/workspaces/${s.workspaceId}/pix/automatic/occurrences/${feb?.id ?? ''}/retry`, {})).status).toBe(200);
      expect((await cycle()).workspaces[0]).toMatchObject({ outcomes: { COMPLETED: 1 } });
      expect(await typesOf(feb?.id)).toEqual(['pix.occurrence.upcoming', 'pix.occurrence.completed']);
      const completed = (await events()).find((e) => e.eventType === 'pix.occurrence.completed');
      expect(completed?.data).toEqual({
        authorizationId: id, payerIdentityId: s.payer.person.id, receiverIdentityId: s.receiver.person.id,
        occurrenceId: feb?.id, competence: '2027-02', dueDate: '2027-02-05', amountCents: '1000',
      });
      // Saldo insuficiente na competência seguinte: rejeição com motivo.
      await clock('2027-03-05');
      expect((await cycle()).workspaces[0]).toMatchObject({ outcomes: { REJECTED: 1 } });
      const mar = (await occurrences())[1];
      expect(await typesOf(mar?.id)).toEqual(['pix.occurrence.upcoming', 'pix.occurrence.rejected']);
      const money = await kit.money(s.workspaceId);

      await deliverAll();
      const payerTypes = await typesFor(s.payer.person.id);
      const receiverTypes = await typesFor(s.receiver.person.id);
      expect(payerTypes.filter((t) => t.startsWith('OCCURRENCE_'))).toEqual(['OCCURRENCE_COMPLETED', 'OCCURRENCE_REJECTED', 'OCCURRENCE_UPCOMING', 'OCCURRENCE_UPCOMING']);
      expect(receiverTypes.filter((t) => t.startsWith('OCCURRENCE_'))).toEqual(['OCCURRENCE_COMPLETED', 'OCCURRENCE_REJECTED']);
      const rejected = (await notifications(s.receiver.person.id)).find((n) => n.type === 'OCCURRENCE_REJECTED');
      expect(rejected).toMatchObject({ occurrenceId: mar?.id, competence: '2027-03', amountCents: 1000n, rejectionReason: 'INSUFFICIENT_FUNDS' });
      // A entrega não move dinheiro nem muda ocorrências.
      expect(await kit.money(s.workspaceId)).toEqual(money);
      expect((await occurrences()).map((o) => o.status)).toEqual(['COMPLETED', 'REJECTED', 'SCHEDULED']);
    });
  });

  describe('aviso prévio (AC-06, D61)', () => {
    it('um aviso na véspera; nenhum antes, nenhum segundo depois de retrocesso; salto do relógio avisa as que faltam; terminal não recebe', async () => {
      await approved();
      const cancelled = await approved();
      expect((await receiver.api('POST', `/pix/automatic/authorizations/${cancelled}/cancel`, {})).status).toBe(200);
      const upcoming = async () => (await events()).filter((e) => e.eventType === 'pix.occurrence.upcoming');
      await clock('2027-02-03');
      expect(await upcoming()).toEqual([]);
      await clock('2027-02-04');
      expect((await upcoming()).map((e) => (e.data as Record<string, string>)['competence'])).toEqual(['2027-02']);
      await clock('2027-02-01');
      await clock('2027-02-04');
      expect((await desk.api('POST', `/facilitator/workspaces/${s.workspaceId}/scheduler/rescan`, {})).status).toBe(200);
      expect((await upcoming()).length).toBe(1);
      await clock('2027-04-10');
      // Os avisos de um mesmo salto nascem na mesma transação: a ordem entre eles não importa.
      const competences = (await upcoming()).map((e) => (e.data as Record<string, string>)['competence']).sort();
      expect(competences).toEqual(['2027-02', '2027-03', '2027-04']);
      // Nenhum aviso para as ocorrências da autorização cancelada.
      expect((await upcoming()).every((e) => (e.data as Record<string, string>)['authorizationId'] !== cancelled)).toBe(true);
      await deliverAll();
      expect((await typesFor(s.payer.person.id)).filter((t) => t === 'OCCURRENCE_UPCOMING').length).toBe(3);
      expect((await typesFor(s.receiver.person.id)).filter((t) => t === 'OCCURRENCE_UPCOMING')).toEqual([]);
    });

    it('aprovada na véspera do primeiro vencimento: aviso na própria aprovação', async () => {
      await clock('2027-02-04');
      const id = await approved({ startDate: '2027-02-04' });
      const [first] = await occurrences();
      expect(first?.dueDate.toISOString().slice(0, 10)).toBe('2027-02-05');
      expect((await events()).filter((e) => e.eventType === 'pix.occurrence.upcoming').map((e) => e.aggregateId)).toEqual([first?.id]);
      expect(id).toEqual(expect.any(String));
    });
  });

  describe('entrega (AC-03, AC-04, AC-10)', () => {
    it('dois workers ao mesmo tempo e repetição: uma notificação por evento e destinatário; travados por outro não se perdem', async () => {
      for (let i = 0; i < 3; i += 1) {
        await approved();
      }
      const expected = (await events()).length;
      // Um worker "parado no meio": trava os eventos e não confirma; o outro os pula sem perder nada.
      await holding((tx) => tx.$queryRaw`SELECT 1 FROM "outbox_event" WHERE "workspace_id" = ${s.workspaceId}::uuid FOR UPDATE`, async () => {
        await delivery().deliver();
        expect(await h.db.client.notification.count({ where: { workspaceId: s.workspaceId } })).toBe(0);
      });
      await Promise.all([deliverAll(delivery(h.app.client)), deliverAll(delivery(other.client)), deliverAll(delivery(h.app.client))]);
      await deliverAll();
      expect(await h.db.client.notification.count({ where: { workspaceId: s.workspaceId } })).toBe(expected);
      const rows = await h.db.client.notification.findMany({ where: { workspaceId: s.workspaceId }, select: { eventId: true, identityId: true } });
      expect(new Set(rows.map((r) => `${r.eventId}|${r.identityId}`)).size).toBe(expected);
      await delivery().deliver();
      expect(await h.db.client.notification.count({ where: { workspaceId: s.workspaceId } })).toBe(expected);
      expect((await events()).every((e) => e.status === 'PROCESSED' && e.attempts === 0)).toBe(true);
    });

    it('falha transitória real: RETRY_WAIT com espera, não entregue antes do prazo, depois PROCESSED; sem efeito financeiro', async () => {
      await approved();
      const money = await kit.money(s.workspaceId);
      await holding((tx) => tx.$queryRaw`SELECT 1 FROM "user_identity" WHERE "id" IN (${s.payer.person.id}::uuid, ${s.receiver.person.id}::uuid) FOR UPDATE`, () => delivery().deliver());
      const waiting = await events();
      expect(waiting.map((e) => [e.status, e.attempts, e.lastFailureClass])).toEqual([['RETRY_WAIT', 1, 'CONTENTION'], ['RETRY_WAIT', 1, 'CONTENTION']]);
      for (const event of waiting) {
        const wait = event.availableAt.getTime() - event.occurredAt.getTime();
        expect(wait).toBeGreaterThan(900);
      }
      await delivery().deliver();
      expect(await h.db.client.notification.count({ where: { workspaceId: s.workspaceId } })).toBe(0);
      await sleep(1_200);
      await deliverAll();
      expect((await events()).map((e) => [e.status, e.attempts])).toEqual([['PROCESSED', 1], ['PROCESSED', 1]]);
      expect(await h.db.client.notification.count({ where: { workspaceId: s.workspaceId } })).toBe(2);
      expect(await kit.money(s.workspaceId)).toEqual(money);
    });

    it('falha permanente e limite de tentativas: FAILED rastreável, sem notificação', async () => {
      // Evento com destinatário que não é cliente do workspace (estado que não deveria existir): violação de restrição.
      const ghost = randomUUID();
      const authorizationId = randomUUID();
      await h.db.client.$executeRaw`
        INSERT INTO "outbox_event" ("workspace_id", "event_type", "event_version", "aggregate_type", "aggregate_id", "correlation_id", "data")
        VALUES (${s.workspaceId}::uuid, 'pix.authorization.approved', 1, 'PIX_AUTOMATIC_AUTHORIZATION', ${authorizationId}::uuid, 'corr-ntf-ghost1',
                ${JSON.stringify({ authorizationId, payerIdentityId: s.payer.person.id, receiverIdentityId: ghost })}::jsonb)`;
      // Tipo desconhecido: estado incoerente.
      await h.db.client.$executeRaw`
        INSERT INTO "outbox_event" ("workspace_id", "event_type", "event_version", "aggregate_type", "aggregate_id", "correlation_id", "data")
        VALUES (${s.workspaceId}::uuid, 'pix.unknown.thing', 1, 'PIX_AUTOMATIC_AUTHORIZATION', ${randomUUID()}::uuid, 'corr-ntf-ghost2', '{}'::jsonb)`;
      await deliverAll();
      const failed = await events();
      expect(failed.map((e) => [e.eventType, e.status, e.attempts, e.lastFailureClass, e.failedAt !== null]).sort()).toEqual([
        ['pix.authorization.approved', 'FAILED', 1, 'CONSTRAINT_VIOLATION', true],
        ['pix.unknown.thing', 'FAILED', 1, 'INCONSISTENT_STATE', true],
      ]);
      expect(await h.db.client.notification.count({ where: { workspaceId: s.workspaceId } })).toBe(0);

      // Limite: com duas tentativas, a segunda falha transitória encerra como FAILED.
      await approved();
      const limited = delivery(h.app.client, { attempts: 2, retrySeconds: 1 });
      const lockBoth = (tx: { $queryRaw: PrismaService['client']['$queryRaw'] }) => tx.$queryRaw`SELECT 1 FROM "user_identity" WHERE "id" IN (${s.payer.person.id}::uuid, ${s.receiver.person.id}::uuid) FOR UPDATE`;
      await holding(lockBoth, () => limited.deliver());
      await sleep(1_200);
      await holding(lockBoth, () => limited.deliver());
      const real = (await events()).filter((e) => e.correlationId !== 'corr-ntf-ghost1' && e.correlationId !== 'corr-ntf-ghost2');
      expect(real.map((e) => [e.status, e.attempts, e.lastFailureClass])).toEqual([['FAILED', 2, 'CONTENTION'], ['FAILED', 2, 'CONTENTION']]);
      await deliverAll();
      expect(await h.db.client.notification.count({ where: { workspaceId: s.workspaceId } })).toBe(0);
    });
  });

  describe('uma transação por evento (AC-03, AC-04)', () => {
    const lockPayer = (tx: { $queryRaw: PrismaService['client']['$queryRaw'] }) => tx.$queryRaw`SELECT 1 FROM "user_identity" WHERE "id" = ${s.payer.person.id}::uuid FOR UPDATE`;
    /** Entrega cuja transação estoura o tempo antes de a trava do destinatário esgotar. */
    const slow = (policy = POLICY) => new OutboxDeliveryService(new PrismaOutboxDeliveryStore(h.app.client, { lockTimeoutMs: 1_000, transactionTimeoutMs: 300 }), { batch: 500, policy });

    it('transação que estoura o tempo: falha registrada à parte (TIMEOUT), sem travar os outros eventos; no limite, FAILED', async () => {
      const blocked = await requested();
      // Aprovação notifica só o recebedor: não depende da trava do pagador.
      expect((await payer.api('POST', `/pix/automatic/authorizations/${blocked}/approve`, { approvedLimit: '15.00' })).status).toBe(200);
      const report = await holding(lockPayer, () => slow({ attempts: 2, retrySeconds: 1 }).deliver());
      const after = await events();
      const requestedEvent = after.find((e) => e.eventType === 'pix.authorization.requested');
      const approvedEvent = after.find((e) => e.eventType === 'pix.authorization.approved');
      expect([requestedEvent?.status, requestedEvent?.attempts, requestedEvent?.lastFailureClass]).toEqual(['RETRY_WAIT', 1, 'TIMEOUT']);
      expect(approvedEvent?.status).toBe('PROCESSED');
      expect(report.outcomes).toEqual({ PROCESSED: 1, RETRY_WAIT: 1, FAILED: 0 });
      expect(await typesFor(s.receiver.person.id)).toEqual(['AUTHORIZATION_APPROVED']);

      await sleep(1_200);
      await holding(lockPayer, () => slow({ attempts: 2, retrySeconds: 1 }).deliver());
      const final = (await events()).find((e) => e.eventType === 'pix.authorization.requested');
      expect([final?.status, final?.attempts, final?.lastFailureClass, final?.failedAt !== null]).toEqual(['FAILED', 2, 'TIMEOUT', true]);
      expect(await notifications(s.payer.person.id)).toEqual([]);
    });

    it('transação de outro worker desfeita no meio: o evento volta a ficar disponível e é entregue uma vez', async () => {
      await approved();
      const expected = (await events()).length;
      await fails(h.db.client.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "outbox_event" WHERE "workspace_id" = ${s.workspaceId}::uuid FOR UPDATE SKIP LOCKED`;
        await delivery().deliver();
        throw new Error('worker interrompido');
      }), /worker interrompido/);
      expect(await h.db.client.notification.count({ where: { workspaceId: s.workspaceId } })).toBe(0);
      await deliverAll();
      expect(await h.db.client.notification.count({ where: { workspaceId: s.workspaceId } })).toBe(expected);
      expect((await events()).every((e) => e.status === 'PROCESSED' && e.attempts === 0)).toBe(true);
    });
  });

  describe('entrega com turma arquivada ou cliente desativado (G2)', () => {
    it('o fato já confirmado é notificado mesmo assim: registro histórico, sem efeito', async () => {
      await approved();
      await h.db.client.userIdentity.update({ where: { id: s.payer.person.id }, data: { status: 'DISABLED' } });
      await h.db.client.workspace.update({ where: { id: s.workspaceId }, data: { status: 'ARCHIVED' } });
      await deliverAll();
      expect((await events()).every((e) => e.status === 'PROCESSED')).toBe(true);
      expect(await typesFor(s.payer.person.id)).toEqual(['AUTHORIZATION_REQUESTED']);
      expect(await typesFor(s.receiver.person.id)).toEqual(['AUTHORIZATION_APPROVED']);
    });
  });

  describe('restrições do banco (AC-01, AC-03)', () => {
    it('envelope imutável, finais imutáveis, sem remoção; notificação só para cliente, leitura uma vez', async () => {
      await approved();
      const app = h.app.client;
      const [event] = await events();
      const id = event?.id ?? '';
      await fails(app.$executeRaw`UPDATE "outbox_event" SET "data" = '{}'::jsonb WHERE "id" = ${id}::uuid`, /permission denied|imutável/);
      await fails(h.db.client.$executeRaw`UPDATE "outbox_event" SET "data" = '{}'::jsonb WHERE "id" = ${id}::uuid`, /envelope do evento imutável/);
      await fails(app.$executeRaw`UPDATE "outbox_event" SET "status" = 'PENDING', "attempts" = 3 WHERE "id" = ${id}::uuid`, /transição de evento inválida|check|shape/);
      await fails(app.$executeRaw`UPDATE "outbox_event" SET "status" = 'RETRY_WAIT', "attempts" = 1, "last_failure_class" = 'CONTENTION', "available_at" = clock_timestamp() - interval '1 minute' WHERE "id" = ${id}::uuid`, /nova tentativa inválida/);
      await fails(app.$executeRaw`DELETE FROM "outbox_event" WHERE "id" = ${id}::uuid`, /permission denied|não é removido/);
      await fails(h.db.client.$executeRaw`DELETE FROM "outbox_event" WHERE "id" = ${id}::uuid`, /não é removido/);
      await fails(h.db.client.$executeRaw`INSERT INTO "outbox_event" ("workspace_id", "event_type", "event_version", "aggregate_type", "aggregate_id", "correlation_id", "data", "status") VALUES (${s.workspaceId}::uuid, 'pix.x.y', 1, 'X_Y', gen_random_uuid(), 'corr-ntf-insert', '{}'::jsonb, 'PROCESSED')`, /nasce pendente|check|shape/);
      // Um fato por tipo e agregado.
      await fails(app.$executeRaw`INSERT INTO "outbox_event" ("workspace_id", "event_type", "event_version", "aggregate_type", "aggregate_id", "correlation_id", "data") VALUES (${s.workspaceId}::uuid, ${event?.eventType ?? ''}, 1, 'PIX_AUTOMATIC_AUTHORIZATION', ${event?.aggregateId ?? ''}::uuid, 'corr-ntf-dupl1', '{}'::jsonb)`, /unique|duplicate|outbox_event_fact_key/i);
      await fails(h.db.client.$executeRaw`TRUNCATE "outbox_event", "notification"`, /não são removidos|truncate|TRUNCATE/i);

      await deliverAll();
      const [notification] = await notifications(s.payer.person.id);
      const nid = notification?.id ?? '';
      await fails(app.$executeRaw`UPDATE "notification" SET "type" = 'AUTHORIZATION_EXPIRED' WHERE "id" = ${nid}::uuid`, /permission denied|imutável/);
      expect(await app.$executeRaw`UPDATE "notification" SET "read_at" = clock_timestamp() WHERE "id" = ${nid}::uuid`).toBe(1);
      await fails(app.$executeRaw`UPDATE "notification" SET "read_at" = clock_timestamp() WHERE "id" = ${nid}::uuid`, /leitura registrada uma vez/);
      await fails(app.$executeRaw`DELETE FROM "notification" WHERE "id" = ${nid}::uuid`, /permission denied|não é removida/);
      await fails(h.db.client.$executeRaw`DELETE FROM "notification" WHERE "id" = ${nid}::uuid`, /não é removida/);
      // Facilitador (sem workspace na identidade) não recebe notificação; cliente de outra turma também não.
      const facilitator = await h.facilitator();
      await fails(app.$executeRaw`INSERT INTO "notification" ("workspace_id", "identity_id", "event_id", "type", "authorization_id") VALUES (${s.workspaceId}::uuid, ${facilitator.id}::uuid, ${event?.id ?? ''}::uuid, 'AUTHORIZATION_REQUESTED', gen_random_uuid())`, /só para cliente|foreign key|violates/);
      const elsewhere = await kit.scenario();
      await fails(app.$executeRaw`INSERT INTO "notification" ("workspace_id", "identity_id", "event_id", "type", "authorization_id") VALUES (${s.workspaceId}::uuid, ${elsewhere.payer.person.id}::uuid, ${event?.id ?? ''}::uuid, 'AUTHORIZATION_REQUESTED', gen_random_uuid())`, /só para cliente|foreign key|violates/);
    });
  });
});
