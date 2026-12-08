// Recuperação do PIX Automático (DEV-058), em PostgreSQL real e pelo usuário de execução: falha técnica provocada por
// trava real (lock_timeout) nunca vira resultado nem movimenta; nova tentativa só depois do intervalo; suspensão por
// esgotamento, falha permanente ou janela; nunca tentada é processada; nova série só pelo facilitador vinculado; regras
// de negócio continuam valendo; restrições do banco.
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaPaymentExecutionStore } from '../../../src/payment-execution/adapters/prisma-payment-execution.store.js';
import { PaymentExecutionService } from '../../../src/payment-execution/application/payment-execution.service.js';
import { PrismaPixAutomaticExecutor } from '../../../src/pix-automatic/adapters/prisma-pix-automatic-execution.store.js';
import { PrismaPixAutomaticProcessingStore } from '../../../src/pix-automatic/adapters/prisma-pix-automatic-processing.store.js';
import { type ClaimRequest, PixAutomaticProcessingService } from '../../../src/pix-automatic/application/pix-automatic-processing.service.js';
import { executionOperationKey } from '../../../src/pix-automatic/domain/execution.js';
import type { RecoveryPolicy } from '../../../src/pix-automatic/domain/recovery.js';
import { PrismaReconciliationReader } from '../../../src/reconciliation/adapters/prisma-reconciliation.reader.js';
import { ReconciliationService } from '../../../src/reconciliation/application/reconciliation.service.js';
import { type Browser, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness } from '../authentication/support.js';
import { integrityOn } from '../reconciliation/support.js';
import { authorizationKit, formattedCpf, type Scenario } from './support.js';

const FAST: RecoveryPolicy = { attempts: 3, firstDelaySeconds: 1, nextDelaySeconds: 1, windowSeconds: 86_400 };
const DAY = 86_400;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const ZERO = { COMPLETED: 0, REJECTED: 0, HELD: 0, NOT_DUE: 0, STALE: 0, RETRY_SCHEDULED: 0, SUSPENDED: 0 };

describe('recuperação do PIX Automático (PostgreSQL real)', () => {
  let h: AuthHarness;
  let server: { app: NestExpressApplication; url: string };
  let kit: ReturnType<typeof authorizationKit>;
  let store: PrismaPixAutomaticProcessingStore;
  let s: Scenario;
  let receiver: Browser;
  let payer: Browser;
  let desk: Browser;

  const order = () => ({
    payerKeyType: 'CPF', payerKey: formattedCpf(s.payerKey.value), description: 'Assinatura', defaultAmount: '10.00', suggestedLimit: '20.00',
    dueDay: 5, startDate: '2027-01-10',
  });
  async function approved(): Promise<string> {
    const created = await receiver.api('POST', '/pix/automatic/authorizations', order(), { 'idempotency-key': `rec-${randomUUID()}` });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body['authorizationId'] as string;
    expect((await payer.api('POST', `/pix/automatic/authorizations/${id}/approve`, { approvedLimit: '15.00' })).status).toBe(200);
    return id;
  }
  const clock = async (date: string) => expect((await kit.setClock(desk, s.workspaceId, date)).status).toBe(200);
  const fund = (amount: string) => kit.credit(desk, s.workspaceId, s.payer, amount);
  const occurrences = () => h.db.client.pixAutomaticOccurrence.findMany({ where: { workspaceId: s.workspaceId }, orderBy: [{ dueDate: 'asc' }, { id: 'asc' }] });
  const first = async () => {
    const [row] = await occurrences();
    if (row === undefined) {
      throw new Error('sem ocorrência');
    }
    return row;
  };
  const series = (occurrenceId: string) => h.db.client.pixAutomaticRetry.findUnique({ where: { occurrenceId } });
  const transfers = () => h.db.client.paymentOperation.findMany({ where: { workspaceId: s.workspaceId, type: 'TRANSFER' } });
  const openClaims = () => h.db.client.pixAutomaticClaim.count({ where: { workspaceId: s.workspaceId, releasedAt: null } });
  const consistent = async () => expect(await new ReconciliationService(new PrismaReconciliationReader(h.app.client)).reconcile(s.workspaceId)).toMatchObject({ consistent: true });
  const request = (change: Partial<ClaimRequest> = {}): ClaimRequest => ({ workerId: 'worker-r-0001', batch: 50, leaseSeconds: 60, windowSeconds: DAY, ...change });

  /** Um ciclo do worker na turma; devolve só as contagens. */
  async function cycle(options: { policy?: RecoveryPolicy; windowSeconds?: number; correlationId?: string } = {}) {
    const executor = new PrismaPixAutomaticExecutor(h.app.client, options.policy ?? FAST, { lockTimeoutMs: 200 });
    const service = new PixAutomaticProcessingService(store, executor, request({ windowSeconds: options.windowSeconds ?? DAY }), { isActive: () => Promise.resolve(false) });
    const [result] = (await service.runCycle([s.workspaceId], options.correlationId ?? `corr-rec-${randomUUID().slice(0, 8)}`)).workspaces;
    return result?.result === 'DONE' ? { ...result.outcomes, claimed: result.claimed, failed: result.failed } : result?.result;
  }

  /** Falha transitória real: outra transação trava a conta do pagador e o núcleo esgota o lock_timeout (55P03). */
  async function contended<T>(work: () => Promise<T>): Promise<T> {
    let release = (): void => undefined;
    const gate = new Promise<void>((done) => (release = done));
    let locked = (): void => undefined;
    const ready = new Promise<void>((done) => (locked = done));
    const holder = h.db.client.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "account" WHERE "id" = ${s.payer.accountId}::uuid FOR UPDATE`;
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
  const failing = (options: Parameters<typeof cycle>[0] = {}) => contended(() => cycle(options));
  const retry = (occurrenceId: string, browser = desk, workspaceId = s.workspaceId, body: unknown = {}) =>
    browser.api('POST', `/facilitator/workspaces/${workspaceId}/pix/automatic/occurrences/${occurrenceId}/retry`, body);
  const deskList = async () => (await desk.api('GET', `/facilitator/workspaces/${s.workspaceId}/pix/automatic/occurrences`)).body['items'] as Record<string, unknown>[];

  /** Ocorrência suspensa por esgotamento: três falhas transitórias com o intervalo respeitado. */
  async function exhausted(): Promise<string> {
    expect(await failing()).toEqual({ ...ZERO, RETRY_SCHEDULED: 1, claimed: 1, failed: 0 });
    await sleep(1_100);
    expect(await failing()).toEqual({ ...ZERO, RETRY_SCHEDULED: 1, claimed: 1, failed: 0 });
    await sleep(1_100);
    expect(await failing({ correlationId: 'corr-rec-exhaust' })).toEqual({ ...ZERO, SUSPENDED: 1, claimed: 1, failed: 0 });
    return (await first()).id;
  }

  beforeAll(async () => {
    h = await authHarness();
    server = await startApp({ COOKIE_TRANSPORT: 'local-http' });
    kit = authorizationKit(h, () => server);
    store = new PrismaPixAutomaticProcessingStore(h.app.client);
  });

  beforeEach(async () => {
    s = await kit.scenario();
    receiver = await kit.signedIn(s.receiver.person);
    payer = await kit.signedIn(s.payer.person);
    desk = await kit.facilitatorOf(s.workspaceId);
    await clock('2027-01-01');
    await fund('50.00');
    await approved();
    await clock('2027-02-05');
  });

  afterAll(async () => {
    await server?.app.close();
    await h?.close();
  });

  describe('falha transitória (AC-01, AC-02, AC-03, AC-07)', () => {
    it('não é resultado nem movimenta; nada é reivindicado antes do intervalo, mesmo com varredura; depois paga uma vez e encerra a série', async () => {
      expect(await failing({ correlationId: 'corr-rec-fail-01' })).toEqual({ ...ZERO, RETRY_SCHEDULED: 1, claimed: 1, failed: 0 });
      const occurrence = await first();
      expect(occurrence).toMatchObject({ status: 'DUE', operationId: null, rejectionReason: null });
      const failed = await series(occurrence.id);
      expect(failed).toMatchObject({ series: 1, attempts: 1, lastFailureClass: 'CONTENTION', suspendedAt: null, suspensionReason: null });
      expect(failed?.firstFailureAt).toEqual(failed?.lastFailureAt);
      const wait = (failed?.nextAttemptAt?.getTime() ?? 0) - (failed?.lastFailureAt.getTime() ?? 0);
      expect(wait).toBeGreaterThanOrEqual(999);
      expect(wait).toBeLessThan(1_100);
      expect(await transfers()).toEqual([]);
      expect(await openClaims()).toBe(0);
      expect(await kit.audits(s.workspaceId, 'PIX_AUTOMATIC_OCCURRENCE_SUSPEND')).toEqual([]);
      await consistent();

      // AC-03: ciclo e varredura antes da próxima tentativa não reivindicam.
      expect(await cycle()).toEqual({ ...ZERO, claimed: 0, failed: 0 });
      expect((await desk.api('POST', `/facilitator/workspaces/${s.workspaceId}/scheduler/rescan`, {})).status).toBe(200);
      expect(await cycle()).toEqual({ ...ZERO, claimed: 0, failed: 0 });

      await sleep(1_100);
      expect(await cycle({ correlationId: 'corr-rec-paid-01' })).toEqual({ ...ZERO, COMPLETED: 1, claimed: 1, failed: 0 });
      const paid = await first();
      const operations = await transfers();
      // AC-07: a mesma chave derivada da ocorrência; uma única movimentação.
      expect(operations.map((o) => o.operationKey)).toEqual([executionOperationKey(occurrence.id)]);
      expect(paid).toMatchObject({ status: 'COMPLETED', operationId: operations[0]?.id });
      expect(await series(occurrence.id)).toMatchObject({ series: 1, attempts: 0, firstFailureAt: null, nextAttemptAt: null, suspendedAt: null, lastFailureClass: 'CONTENTION' });
      await consistent();
    });

    it('rejeição de negócio e bloqueio não contam como tentativa: a rejeição encerra a série', async () => {
      expect(await failing()).toEqual({ ...ZERO, RETRY_SCHEDULED: 1, claimed: 1, failed: 0 });
      const occurrence = await first();
      // Sem saldo: a próxima tentativa termina em REJECTED, terminal, e a série fica encerrada (tentativas 0).
      const drain = await new PaymentExecutionService(new PrismaPaymentExecutionStore(h.app.client)).execute({
        workspaceId: s.workspaceId, operationKey: `drain-${randomUUID()}`, debitAccountId: s.payer.accountId, creditAccountId: s.receiver.accountId, amountCents: 5000n,
      });
      expect(drain.operationId).toEqual(expect.any(String));
      await sleep(1_100);
      expect(await cycle()).toEqual({ ...ZERO, REJECTED: 1, claimed: 1, failed: 0 });
      expect(await first()).toMatchObject({ status: 'REJECTED', rejectionReason: 'INSUFFICIENT_FUNDS' });
      expect(await series(occurrence.id)).toMatchObject({ attempts: 0, nextAttemptAt: null, suspendedAt: null });
      await consistent();
    });
  });

  describe('bloqueio de integridade (AC-02, D52)', () => {
    it('HELD não conta como tentativa e encerra a série; a conta segue o bloqueio normal', async () => {
      expect(await failing()).toEqual({ ...ZERO, RETRY_SCHEDULED: 1, claimed: 1, failed: 0 });
      const occurrence = await first();
      // Divergência provocada no saldo do pagador: a reconciliação do operador bloqueia a conta.
      await h.db.client.$executeRaw`UPDATE "account" SET "balance_cents" = "balance_cents" + 7 WHERE "id" = ${s.payer.accountId}::uuid`;
      const created = await integrityOn(h.db).reconcileAsOperator(s.receiver.person.alias ?? '', 'corr-rec-hold-01');
      expect(created.createdHolds.length).toBeGreaterThan(0);
      await sleep(1_100);
      expect(await cycle()).toEqual({ ...ZERO, HELD: 1, claimed: 1, failed: 0 });
      expect(await first()).toMatchObject({ status: 'DUE', operationId: null });
      expect(await series(occurrence.id)).toMatchObject({ attempts: 0, nextAttemptAt: null, suspendedAt: null });
      // Bloqueio repetido continua sem contar: nunca suspende.
      for (let round = 0; round < 3; round += 1) {
        expect(await cycle()).toEqual({ ...ZERO, HELD: 1, claimed: 1, failed: 0 });
      }
      expect(await series(occurrence.id)).toMatchObject({ attempts: 0, suspendedAt: null });
      expect(await transfers()).toEqual([]);
    });
  });

  describe('suspensão (AC-04, D56)', () => {
    it('tentativas esgotadas: continua DUE, não é reivindicada, aparece suspensa só ao facilitador; auditoria SYSTEM sem dado pessoal', async () => {
      const id = await exhausted();
      expect(await first()).toMatchObject({ status: 'DUE', operationId: null });
      expect(await series(id)).toMatchObject({ series: 1, attempts: 3, lastFailureClass: 'CONTENTION', nextAttemptAt: null, suspensionReason: 'EXHAUSTED' });
      await sleep(1_100);
      expect(await cycle()).toEqual({ ...ZERO, claimed: 0, failed: 0 });
      expect(await transfers()).toEqual([]);
      await consistent();

      // D59: facilitador vê a série (null na que nunca falhou); as partes, só DUE, sem campo novo.
      expect((await deskList()).find((i) => i['occurrenceId'] !== id)).toMatchObject({ status: 'SCHEDULED', recovery: null });
      const items = await deskList();
      expect(items.find((i) => i['occurrenceId'] === id)).toMatchObject({ occurrenceId: id, status: 'DUE', recovery: { series: 1, attempts: 3, lastFailureClass: 'CONTENTION', nextAttemptAt: null, suspended: true, suspensionReason: 'EXHAUSTED' } });
      for (const browser of [payer, receiver]) {
        const authorizationId = (await first()).authorizationId;
        const own = ((await browser.api('GET', `/pix/automatic/authorizations/${authorizationId}/occurrences`)).body['items'] as Record<string, unknown>[]).find((i) => i['occurrenceId'] === id);
        expect(own).toMatchObject({ occurrenceId: id, status: 'DUE' });
        expect(own).not.toHaveProperty('recovery');
      }
      const [audit] = await kit.audits(s.workspaceId, 'PIX_AUTOMATIC_OCCURRENCE_SUSPEND');
      expect(audit).toMatchObject({ actorType: 'SYSTEM', actorIdentityId: null, resourceId: id, correlationId: 'corr-rec-exhaust' });
      const audits = JSON.stringify(await kit.audits(s.workspaceId));
      for (const secret of [s.payer.person.email, s.receiver.person.email, s.payerKey.value, 'lock', '55P03']) {
        expect(audits).not.toContain(secret);
      }
    });

    it('falha permanente (operação com a chave já existe para ocorrência DUE): suspende na primeira vez, sem chamar o núcleo nem debitar', async () => {
      const occurrence = await first();
      // Estado incoerente provocado: uma operação com a chave derivada e o mesmo conteúdo, fora do executor. Sem a
      // conferência antes do núcleo, a idempotência devolveria essa operação e a ocorrência seria marcada paga.
      const created = await new PaymentExecutionService(new PrismaPaymentExecutionStore(h.app.client)).execute({
        workspaceId: s.workspaceId, operationKey: executionOperationKey(occurrence.id), debitAccountId: s.payer.accountId, creditAccountId: s.receiver.accountId, amountCents: 1000n,
      });
      const before = await transfers();
      expect(before.map((o) => o.id)).toEqual([created.operationId]);
      expect(await cycle({ correlationId: 'corr-rec-perm-01' })).toEqual({ ...ZERO, SUSPENDED: 1, claimed: 1, failed: 0 });
      expect(await first()).toMatchObject({ status: 'DUE', operationId: null });
      expect(await series(occurrence.id)).toMatchObject({ attempts: 1, lastFailureClass: 'INCONSISTENT_STATE', suspensionReason: 'PERMANENT', nextAttemptAt: null });
      expect((await transfers()).map((o) => o.id)).toEqual([created.operationId]);
      expect(await cycle()).toEqual({ ...ZERO, claimed: 0, failed: 0 });
      await consistent();
    });

    it('janela vencida na falha (D57): contada da primeira falha, suspende pela janela', async () => {
      const policy = { attempts: 10, firstDelaySeconds: 1, nextDelaySeconds: 1, windowSeconds: 1 };
      expect(await failing({ policy })).toEqual({ ...ZERO, RETRY_SCHEDULED: 1, claimed: 1, failed: 0 });
      await sleep(1_100);
      expect(await failing({ policy })).toEqual({ ...ZERO, SUSPENDED: 1, claimed: 1, failed: 0 });
      expect(await series((await first()).id)).toMatchObject({ attempts: 2, suspensionReason: 'WINDOW' });
    });

    it('janela vencida antes da reivindicação, inclusive com a turma pausada: suspensa na seleção e não reivindicada', async () => {
      expect(await failing()).toEqual({ ...ZERO, RETRY_SCHEDULED: 1, claimed: 1, failed: 0 });
      const id = (await first()).id;
      // O tempo pausado conta na janela (D60).
      expect((await desk.api('POST', `/facilitator/workspaces/${s.workspaceId}/scheduler/pause`, {})).status).toBe(200);
      await sleep(1_200);
      expect(await cycle({ windowSeconds: 1 })).toBe('PAUSED');
      expect((await desk.api('POST', `/facilitator/workspaces/${s.workspaceId}/scheduler/resume`, {})).status).toBe(200);
      expect(await cycle({ windowSeconds: 1, correlationId: 'corr-rec-window' })).toEqual({ ...ZERO, claimed: 0, failed: 0 });
      expect(await series(id)).toMatchObject({ attempts: 1, nextAttemptAt: null, suspensionReason: 'WINDOW' });
      expect(await kit.audits(s.workspaceId, 'PIX_AUTOMATIC_OCCURRENCE_SUSPEND')).toEqual([expect.objectContaining({ actorType: 'SYSTEM', resourceId: id, correlationId: 'corr-rec-window' })]);
    });

    it('nunca tentada é processada com qualquer tempo parado (AC-05)', async () => {
      await clock('2027-04-10');
      await sleep(1_100);
      expect(await cycle({ windowSeconds: 1 })).toEqual({ ...ZERO, COMPLETED: 3, claimed: 3, failed: 0 });
      expect(await h.db.client.pixAutomaticRetry.count({ where: { workspaceId: s.workspaceId } })).toBe(0);
      await consistent();
    });
  });

  describe('nova série pelo facilitador (AC-06, AC-11)', () => {
    it('reinicia só a série suspensa, auditada; a tentativa seguinte passa pela transação normal e paga', async () => {
      const id = await exhausted();
      const reply = await retry(id);
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      expect(reply.body).toMatchObject({ occurrenceId: id, status: 'DUE', recovery: { series: 2, attempts: 0, nextAttemptAt: null, suspended: false, suspendedAt: null, suspensionReason: null, lastFailureClass: 'CONTENTION' } });
      // Mesma visão da lista do facilitador (DEV-061, P5): e-mails das partes, nunca CPF.
      expect(reply.body['authorization']).toMatchObject({ payerEmail: s.payer.person.email, receiverEmail: s.receiver.person.email });
      expect(reply.text).not.toContain(s.payer.cpf);
      const [audit] = await kit.audits(s.workspaceId, 'PIX_AUTOMATIC_OCCURRENCE_RETRY');
      expect(audit).toMatchObject({ actorType: 'IDENTITY', resourceId: id });
      // Pedido de ciclo imediato gravado com a correlação da requisição.
      expect(await h.db.client.pixAutomaticCycleRequest.count({ where: { workspaceId: s.workspaceId, consumedAt: null } })).toBeGreaterThan(0);
      // Não suspensa: recusa sem gravar.
      expect((await retry(id)).body).toMatchObject({ code: 'INVALID_STATE_TRANSITION' });
      expect((await retry(id)).status).toBe(409);
      expect(await cycle()).toEqual({ ...ZERO, COMPLETED: 1, claimed: 1, failed: 0 });
      expect((await transfers()).length).toBe(1);
      expect(await series(id)).toMatchObject({ series: 2, attempts: 0, suspendedAt: null });
      await consistent();
    });

    it('cliente, outra turma, ocorrência inexistente, corpo com dados e turma arquivada são recusados sem gravar', async () => {
      const id = await exhausted();
      expect((await retry(id, payer)).status).toBe(403);
      const elsewhere = await kit.scenario();
      const otherDesk = await kit.facilitatorOf(elsewhere.workspaceId);
      // Facilitador da outra turma: pela própria turma, a ocorrência não existe; pela turma alheia, não há vínculo.
      expect((await retry(id, otherDesk, elsewhere.workspaceId)).status).toBe(404);
      expect((await retry(id, otherDesk)).status).toBe(404);
      expect((await retry(randomUUID())).status).toBe(404);
      expect((await retry('nao-e-uuid')).status).toBe(404);
      expect((await retry(id, desk, s.workspaceId, { force: true })).status).toBe(400);
      await h.db.client.workspace.update({ where: { id: s.workspaceId }, data: { status: 'ARCHIVED' } });
      expect((await retry(id)).body).toMatchObject({ code: 'WORKSPACE_ARCHIVED' });
      expect(await series(id)).toMatchObject({ series: 1, attempts: 3, suspensionReason: 'EXHAUSTED' });
      expect(await kit.audits(s.workspaceId, 'PIX_AUTOMATIC_OCCURRENCE_RETRY')).toEqual([]);
    });
  });

  describe('regras continuam valendo na suspensa (AC-08, D60)', () => {
    it('ajuste é aceito; retrocesso do relógio mantém a suspensão até o facilitador; cancelamento encerra e recusa nova série', async () => {
      const id = await exhausted();
      expect((await receiver.api('PATCH', `/pix/automatic/occurrences/${id}/amount`, { amount: '12.00' })).status).toBe(200);
      await clock('2027-02-01');
      expect(await first()).toMatchObject({ status: 'SCHEDULED' });
      expect(await series(id)).toMatchObject({ suspensionReason: 'EXHAUSTED' });
      await clock('2027-02-06');
      expect(await first()).toMatchObject({ status: 'DUE' });
      expect(await cycle()).toEqual({ ...ZERO, claimed: 0, failed: 0 });
      expect(await series(id)).toMatchObject({ attempts: 3, suspensionReason: 'EXHAUSTED' });
      const authorizationId = (await first()).authorizationId;
      expect((await receiver.api('POST', `/pix/automatic/authorizations/${authorizationId}/cancel`, {})).status).toBe(200);
      expect(await first()).toMatchObject({ status: 'CANCELLED' });
      expect((await retry(id)).status).toBe(409);
      expect(await transfers()).toEqual([]);
      await consistent();
    });

    it('nova série com a ocorrência de volta a SCHEDULED: paga só quando vencer de novo, pelo valor ajustado', async () => {
      const id = await exhausted();
      expect((await receiver.api('PATCH', `/pix/automatic/occurrences/${id}/amount`, { amount: '12.00' })).status).toBe(200);
      await clock('2027-02-01');
      expect((await retry(id)).status).toBe(200);
      expect(await cycle()).toEqual({ ...ZERO, claimed: 0, failed: 0 });
      await clock('2027-02-05');
      expect(await cycle()).toEqual({ ...ZERO, COMPLETED: 1, claimed: 1, failed: 0 });
      expect((await transfers()).map((o) => o.amountCents)).toEqual([1200n]);
      await consistent();
    });
  });

  describe('restrições do banco (AC-01, AC-12)', () => {
    const fails = async (work: Promise<unknown>, pattern: RegExp) => {
      let message = '';
      try {
        await work;
      } catch (error) {
        message = String((error as { message?: unknown }).message ?? error);
      }
      expect(message).toMatch(pattern);
    };

    it('série só pelo ciclo de vida: início na primeira falha de DUE, suspensa imutável, sem remoção, próxima tentativa no futuro', async () => {
      const app = h.app.client;
      const [feb] = await occurrences();
      const id = feb?.id ?? '';
      await clock('2027-01-01');
      // Ocorrência não DUE ou contagem diferente de 1 não começa série.
      await fails(app.$executeRaw`INSERT INTO "pix_automatic_retry" ("occurrence_id", "workspace_id", "attempts", "last_failure_class", "next_attempt_at") VALUES (${id}::uuid, ${s.workspaceId}::uuid, 1, 'CONTENTION', clock_timestamp() + interval '1 minute')`, /primeira falha de ocorrência DUE/);
      await clock('2027-02-05');
      await fails(app.$executeRaw`INSERT INTO "pix_automatic_retry" ("occurrence_id", "workspace_id", "attempts", "last_failure_class", "next_attempt_at") VALUES (${id}::uuid, ${s.workspaceId}::uuid, 2, 'CONTENTION', clock_timestamp() + interval '1 minute')`, /primeira falha de ocorrência DUE/);
      await fails(app.$executeRaw`INSERT INTO "pix_automatic_retry" ("occurrence_id", "workspace_id", "attempts", "last_failure_class", "next_attempt_at") VALUES (${id}::uuid, ${s.workspaceId}::uuid, 1, 'CONTENTION', clock_timestamp() - interval '1 minute')`, /futuro/);
      await exhausted();
      await fails(app.$executeRaw`UPDATE "pix_automatic_retry" SET "attempts" = 0, "first_failure_at" = NULL, "next_attempt_at" = NULL, "suspended_at" = NULL, "suspension_reason" = NULL WHERE "occurrence_id" = ${id}::uuid`, /suspensa só muda por nova série/);
      await fails(app.$executeRaw`UPDATE "pix_automatic_retry" SET "series" = 3, "attempts" = 0, "first_failure_at" = NULL, "next_attempt_at" = NULL, "suspended_at" = NULL, "suspension_reason" = NULL WHERE "occurrence_id" = ${id}::uuid`, /nova série só de série suspensa/);
      await fails(app.$executeRaw`DELETE FROM "pix_automatic_retry" WHERE "occurrence_id" = ${id}::uuid`, /permission denied|não é removida/);
      await fails(h.db.client.$executeRaw`DELETE FROM "pix_automatic_retry" WHERE "occurrence_id" = ${id}::uuid`, /não é removida/);
      await fails(h.db.client.$executeRaw`TRUNCATE "pix_automatic_retry"`, /truncate|TRUNCATE|não/i);
      // Série não suspensa não recebe nova série (só o caso de uso do facilitador, de série suspensa).
      expect((await retry(id)).status).toBe(200);
      await fails(app.$executeRaw`UPDATE "pix_automatic_retry" SET "series" = "series" + 1 WHERE "occurrence_id" = ${id}::uuid`, /nova série só de série suspensa/);
      await fails(app.$executeRaw`UPDATE "pix_automatic_retry" SET "attempts" = 5 WHERE "occurrence_id" = ${id}::uuid`, /contagem de tentativas inválida/);
      await fails(app.$executeRaw`UPDATE "pix_automatic_retry" SET "workspace_id" = gen_random_uuid() WHERE "occurrence_id" = ${id}::uuid`, /permission denied|imutável/);
    });
  });
});
