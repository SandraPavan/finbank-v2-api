// Execução recorrente do PIX Automático (DEV-057), em PostgreSQL real e pelo usuário de execução: pagamento pelo
// PaymentExecution numa única transação de compromisso, uma movimentação por ocorrência com dois workers, rejeições
// terminais, espera pelo bloqueio de integridade, corridas com cancelamento, ajuste e relógio, vigência, fencing,
// arquivamento, pausa, consultas e restrições do banco.
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { PrismaPaymentExecutionStore } from '../../../src/payment-execution/adapters/prisma-payment-execution.store.js';
import { PaymentExecutionService } from '../../../src/payment-execution/application/payment-execution.service.js';
import { PrismaService } from '../../../src/persistence/prisma.service.js';
import { PrismaPixAutomaticExecutor } from '../../../src/pix-automatic/adapters/prisma-pix-automatic-execution.store.js';
import { PrismaPixAutomaticProcessingStore } from '../../../src/pix-automatic/adapters/prisma-pix-automatic-processing.store.js';
import { type ClaimRequest, PixAutomaticProcessingService } from '../../../src/pix-automatic/application/pix-automatic-processing.service.js';
import type { Claim } from '../../../src/pix-automatic/domain/processing.js';
import { PrismaReconciliationReader } from '../../../src/reconciliation/adapters/prisma-reconciliation.reader.js';
import { ReconciliationService } from '../../../src/reconciliation/application/reconciliation.service.js';
import { type Browser, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness } from '../authentication/support.js';
import { integrityOn, JUSTIFICATION } from '../reconciliation/support.js';
import { authorizationKit, formattedCpf, type Scenario } from './support.js';

const request = (workerId: string, change: Partial<ClaimRequest> = {}): ClaimRequest => ({ workerId, batch: 50, leaseSeconds: 60, windowSeconds: 86_400, ...change });
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const REASON = 'Bloqueio para a atividade da turma';
const POLICY = { attempts: 3, firstDelaySeconds: 60, nextDelaySeconds: 300, windowSeconds: 86_400 };

describe('execução recorrente do PIX Automático (PostgreSQL real)', () => {
  let h: AuthHarness;
  let other: PrismaService;
  let server: { app: NestExpressApplication; url: string };
  let kit: ReturnType<typeof authorizationKit>;
  let storeA: PrismaPixAutomaticProcessingStore;
  let storeB: PrismaPixAutomaticProcessingStore;
  let executorA: PrismaPixAutomaticExecutor;
  let executorB: PrismaPixAutomaticExecutor;
  let s: Scenario;
  let receiver: Browser;
  let payer: Browser;
  let desk: Browser;

  const order = (change: Record<string, unknown> = {}) => ({
    payerKeyType: 'CPF', payerKey: formattedCpf(s.payerKey.value), description: 'Assinatura', defaultAmount: '10.00', suggestedLimit: '20.00',
    dueDay: 5, startDate: '2027-01-10', ...change,
  });
  async function approved(change: Record<string, unknown> = {}): Promise<string> {
    const created = await receiver.api('POST', '/pix/automatic/authorizations', order(change), { 'idempotency-key': `exec-${randomUUID()}` });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body['authorizationId'] as string;
    expect((await payer.api('POST', `/pix/automatic/authorizations/${id}/approve`, { approvedLimit: '15.00' })).status).toBe(200);
    return id;
  }
  const clock = async (date: string) => expect((await kit.setClock(desk, s.workspaceId, date)).status).toBe(200);
  const revision = async () => (await desk.api('GET', `/facilitator/workspaces/${s.workspaceId}/clock`)).body['revision'] as number;
  const fund = (amount: string) => kit.credit(desk, s.workspaceId, s.payer, amount);
  const occurrences = () => h.db.client.pixAutomaticOccurrence.findMany({ where: { workspaceId: s.workspaceId }, orderBy: [{ dueDate: 'asc' }, { id: 'asc' }] });
  const transfers = () => h.db.client.paymentOperation.findMany({ where: { workspaceId: s.workspaceId, type: 'TRANSFER' }, orderBy: { createdAt: 'asc' } });
  const balance = async (accountId: string) => (await h.db.client.account.findUniqueOrThrow({ where: { id: accountId } })).balanceCents;
  const openClaims = () => h.db.client.pixAutomaticClaim.count({ where: { workspaceId: s.workspaceId, releasedAt: null } });
  const cycle = (correlationId = `corr-exec-${randomUUID().slice(0, 8)}`, store = storeA, executor = executorA, workerId = 'worker-a-0001') =>
    new PixAutomaticProcessingService(store, executor, request(workerId), { isActive: () => Promise.resolve(false) }).runCycle([s.workspaceId], correlationId);
  const outcomesOf = async (correlationId?: string) => {
    const [result] = (await cycle(correlationId)).workspaces;
    return result?.result === 'DONE' ? { ...result.outcomes, failed: result.failed } : result?.result;
  };
  async function claimOne(store = storeA, workerId = 'worker-a-0001', change: Partial<ClaimRequest> = {}): Promise<Claim> {
    const claims = await store.claim(s.workspaceId, request(workerId, change), 'corr-exec-claim');
    if (typeof claims === 'string' || claims.length === 0) {
      throw new Error(`sem reivindicação: ${typeof claims === 'string' ? claims : 'nenhuma'}`);
    }
    return claims[0] as Claim;
  }
  const cancel = (id: string) => receiver.api('POST', `/pix/automatic/authorizations/${id}/cancel`, {});
  const adjust = (occurrenceId: string, amount: string) => receiver.api('PATCH', `/pix/automatic/occurrences/${occurrenceId}/amount`, { amount });
  const block = (customerId: string) =>
    desk.api('POST', `/facilitator/workspaces/${s.workspaceId}/customers/${customerId}/account/block`, { justification: REASON });
  const consistent = async () => expect(await new ReconciliationService(new PrismaReconciliationReader(h.app.client)).reconcile(s.workspaceId)).toMatchObject({ consistent: true });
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
    storeA = new PrismaPixAutomaticProcessingStore(h.app.client);
    storeB = new PrismaPixAutomaticProcessingStore(other.client);
    executorA = new PrismaPixAutomaticExecutor(h.app.client, POLICY);
    executorB = new PrismaPixAutomaticExecutor(other.client, POLICY);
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

  describe('pagamento (AC-01, AC-12)', () => {
    it('DUE com saldo vira COMPLETED numa transação: operação do PaymentExecution, ledger equilibrado, auditoria SYSTEM e claim liberada', async () => {
      await fund('50.00');
      const id = await approved();
      await clock('2027-02-05');
      const committedRevision = await revision();
      expect(await outcomesOf('corr-exec-paga-01')).toEqual({ COMPLETED: 1, REJECTED: 0, HELD: 0, NOT_DUE: 0, STALE: 0, RETRY_SCHEDULED: 0, SUSPENDED: 0, failed: 0 });
      const [paid] = await occurrences();
      expect(paid).toMatchObject({ status: 'COMPLETED', statusChangedBy: 'SYSTEM', rejectionReason: null, resultClockRevision: committedRevision, amountCents: 1000n });
      const [operation] = await transfers();
      expect(operation).toMatchObject({ id: paid?.operationId, modality: null, debitAccountId: s.payer.accountId, creditAccountId: s.receiver.accountId, amountCents: 1000n, reversesOperationId: null });
      const entries = await h.db.client.ledgerEntry.findMany({ where: { operationId: operation?.id } });
      expect(entries.map((e) => `${e.accountId}:${e.amountCents.toString()}`).sort()).toEqual([`${s.payer.accountId}:-1000`, `${s.receiver.accountId}:1000`].sort());
      expect([await balance(s.payer.accountId), await balance(s.receiver.accountId)]).toEqual([4000n, 1000n]);
      await consistent();
      expect(await openClaims()).toBe(0);
      const [audit] = await kit.audits(s.workspaceId, 'PIX_AUTOMATIC_OCCURRENCE_COMPLETE');
      expect(audit).toMatchObject({ actorType: 'SYSTEM', actorIdentityId: null, resourceType: 'PIX_AUTOMATIC_OCCURRENCE', resourceId: paid?.id, correlationId: 'corr-exec-paga-01' });

      // Consultas (D53): resultado nas ocorrências das partes e do facilitador; transferência nos dois extratos; nada no
      // histórico de PIX do pagador.
      for (const browser of [payer, receiver]) {
        const list = await browser.api('GET', `/pix/automatic/authorizations/${id}/occurrences?status=COMPLETED`);
        expect(list.body['items']).toEqual([expect.objectContaining({ occurrenceId: paid?.id, status: 'COMPLETED', operationId: operation?.id, rejectionReason: null, statusChangedBy: 'SYSTEM' })]);
      }
      const desked = await desk.api('GET', `/facilitator/workspaces/${s.workspaceId}/pix/automatic/occurrences?status=COMPLETED`);
      expect(desked.body['items']).toEqual([expect.objectContaining({ occurrenceId: paid?.id, operationId: operation?.id })]);
      for (const [browser, direction] of [[payer, 'DEBIT'], [receiver, 'CREDIT']] as const) {
        const statement = await browser.api('GET', '/accounts/me/statement');
        expect(statement.body['items']).toContainEqual(expect.objectContaining({ operationId: operation?.id, type: 'TRANSFER', direction, amount: '10.00', modality: null, status: 'COMPLETED' }));
      }
      const history = await payer.api('GET', '/pix/payments');
      expect(history.status).toBe(200);
      expect(history.text).not.toContain(operation?.id ?? '-');
      // Sem dados pessoais na auditoria.
      const audits = JSON.stringify(await kit.audits(s.workspaceId));
      for (const secret of [s.payer.person.email, s.receiver.person.email, s.payerKey.value]) {
        expect(audits).not.toContain(secret);
      }
    });
  });

  describe('uma movimentação por ocorrência (AC-02, AC-09)', () => {
    it('dois workers em ciclos simultâneos: cada ocorrência paga uma vez (4 rodadas)', async () => {
      await fund('100.00');
      await approved();
      await clock('2027-06-10');
      for (let round = 1; round <= 4; round += 1) {
        await Promise.all([cycle(`corr-dup-a-${String(round)}`), cycle(`corr-dup-b-${String(round)}`, storeB, executorB, 'worker-b-0001')]);
      }
      const rows = await occurrences();
      const paid = rows.filter((o) => o.status === 'COMPLETED');
      expect(paid.length).toBe(5);
      const operations = await transfers();
      expect(operations.length).toBe(5);
      expect(new Set(paid.map((o) => o.operationId)).size).toBe(5);
      expect([await balance(s.payer.accountId), await balance(s.receiver.accountId)]).toEqual([5000n, 5000n]);
      await consistent();
    });

    it('lease vencido e nova reivindicação: o token antigo não grava nem movimenta; repetir a transação não paga de novo', async () => {
      await fund('50.00');
      await approved();
      await clock('2027-02-05');
      const old = await claimOne(storeA, 'worker-a-0001', { leaseSeconds: 1 });
      await sleep(1_200);
      const current = await claimOne(storeB, 'worker-b-0001');
      expect(current.fencingToken).toBe(old.fencingToken + 1n);
      const results = await Promise.all([executorA.execute(old, 'corr-fence-old1'), executorB.execute(current, 'corr-fence-new1')]);
      expect(results).toEqual(['STALE', 'COMPLETED']);
      expect(await executorB.execute(current, 'corr-fence-new2')).toBe('STALE');
      expect(await executorA.execute(old, 'corr-fence-old2')).toBe('STALE');
      expect((await transfers()).length).toBe(1);
      expect(await kit.audits(s.workspaceId, 'PIX_AUTOMATIC_OCCURRENCE_COMPLETE')).toHaveLength(1);
    });

    it('lease vencido sem outra reivindicação ou claim já liberada: STALE, ocorrência DUE e nenhum dinheiro', async () => {
      await fund('50.00');
      await approved();
      await clock('2027-02-05');
      const expired = await claimOne(storeA, 'worker-a-0001', { leaseSeconds: 1 });
      await sleep(1_200);
      expect(await executorA.execute(expired, 'corr-fence-exp1')).toBe('STALE');
      const released = await claimOne();
      expect(await storeA.release(released)).toBe(true);
      expect(await executorA.execute(released, 'corr-fence-rel1')).toBe('STALE');
      expect((await occurrences())[0]?.status).toBe('DUE');
      expect((await transfers()).length).toBe(0);
    });
  });

  describe('rejeições terminais (AC-03, D55)', () => {
    it('saldo insuficiente: REJECTED com motivo, sem operação nem lançamento; não é tentada de novo depois do crédito', async () => {
      await approved();
      await clock('2027-02-05');
      const before = await kit.money(s.workspaceId);
      expect(await outcomesOf('corr-exec-rej-01')).toMatchObject({ REJECTED: 1, COMPLETED: 0 });
      expect(await kit.money(s.workspaceId)).toEqual(before);
      const [rejected] = await occurrences();
      expect(rejected).toMatchObject({ status: 'REJECTED', rejectionReason: 'INSUFFICIENT_FUNDS', operationId: null, statusChangedBy: 'SYSTEM' });
      expect(await kit.audits(s.workspaceId, 'PIX_AUTOMATIC_OCCURRENCE_REJECT')).toEqual([expect.objectContaining({ actorType: 'SYSTEM', resourceId: rejected?.id, correlationId: 'corr-exec-rej-01' })]);
      await fund('50.00');
      expect(await outcomesOf()).toMatchObject({ COMPLETED: 0, REJECTED: 0, NOT_DUE: 0, STALE: 0 });
      expect((await occurrences())[0]?.status).toBe('REJECTED');
      expect((await transfers()).length).toBe(0);
      expect(await openClaims()).toBe(0);
      // Terminal no banco: nem volta a DUE nem muda de motivo.
      const app = h.app.client;
      const r = rejected?.id ?? '';
      await fails(app.$executeRaw`UPDATE "pix_automatic_occurrence" SET "status" = 'DUE', "rejection_reason" = NULL, "result_clock_revision" = NULL WHERE "id" = ${r}::uuid`, /terminal|imut/i);
      await fails(app.$executeRaw`UPDATE "pix_automatic_occurrence" SET "rejection_reason" = 'PAYER_ACCOUNT_BLOCKED' WHERE "id" = ${r}::uuid`, /terminal|imut/i);
    });

    it.each([
      ['conta pagadora bloqueada', 'payer', 'PAYER_ACCOUNT_BLOCKED'],
      ['conta recebedora bloqueada', 'receiver', 'RECEIVER_ACCOUNT_BLOCKED'],
    ] as const)('%s: REJECTED com %s, sem movimentar', async (_name, side, reason) => {
      await fund('50.00');
      await approved();
      await clock('2027-02-05');
      expect((await block(s[side].person.id)).status).toBe(200);
      const before = await kit.money(s.workspaceId);
      expect(await outcomesOf()).toMatchObject({ REJECTED: 1 });
      expect(await kit.money(s.workspaceId)).toEqual(before);
      expect((await occurrences())[0]).toMatchObject({ status: 'REJECTED', rejectionReason: reason, operationId: null });
    });

    it.each([
      ['pagador desativado', 'payer', 'PAYER_UNAVAILABLE'],
      ['recebedor desativado', 'receiver', 'RECEIVER_UNAVAILABLE'],
    ] as const)('%s: REJECTED com %s, sem chamar o núcleo', async (_name, side, reason) => {
      await fund('50.00');
      await approved();
      await clock('2027-02-05');
      await h.db.client.userIdentity.update({ where: { id: s[side].person.id }, data: { status: 'DISABLED' } });
      const before = await kit.money(s.workspaceId);
      expect(await outcomesOf()).toMatchObject({ REJECTED: 1 });
      expect(await kit.money(s.workspaceId)).toEqual(before);
      expect((await occurrences())[0]).toMatchObject({ status: 'REJECTED', rejectionReason: reason, operationId: null });
    });
  });

  describe('bloqueio de integridade (AC-04, D52)', () => {
    const contraOf = async () => (await h.db.client.account.findFirstOrThrow({ where: { workspaceId: s.workspaceId, kind: 'CONTRA' } })).id;
    const shift = (shifts: readonly (readonly [string, bigint])[]) =>
      h.db.client.$transaction(async (tx) => {
        for (const [accountId, delta] of shifts) {
          await tx.$executeRaw`UPDATE "account" SET "balance_cents" = "balance_cents" + ${delta} WHERE "id" = ${accountId}::uuid`;
        }
      });

    it.each(['payer', 'receiver', 'workspace'] as const)('bloqueio (%s): ocorrência continua DUE, sem lançamento, e é paga depois da liberação', async (where) => {
      await fund('50.00');
      await approved();
      await clock('2027-02-05');
      const contra = await contraOf();
      const shifts: readonly (readonly [string, bigint])[] =
        where === 'workspace' ? [[contra, 7n]] : [[where === 'payer' ? s.payer.accountId : s.receiver.accountId, 7n], [contra, -7n]];
      await shift(shifts);
      const operator = integrityOn(h.db);
      const alias = s.receiver.person.alias ?? '';
      const created = await operator.reconcileAsOperator(alias, `corr-exec-hold-${where}`);
      expect(created.createdHolds.length).toBeGreaterThan(0);
      if (where === 'workspace') {
        expect(created.createdHolds.map((hold) => hold.scope)).toContain('WORKSPACE');
      }
      const before = await h.db.client.ledgerEntry.count({ where: { workspaceId: s.workspaceId } });
      expect(await outcomesOf()).toMatchObject({ HELD: 1, REJECTED: 0, COMPLETED: 0 });
      expect(await outcomesOf()).toMatchObject({ HELD: 1 });
      expect((await occurrences())[0]).toMatchObject({ status: 'DUE', operationId: null, rejectionReason: null });
      expect(await h.db.client.ledgerEntry.count({ where: { workspaceId: s.workspaceId } })).toBe(before);
      expect(await openClaims()).toBe(0);

      await shift(shifts.map(([accountId, delta]) => [accountId, -delta] as const));
      const holds = await h.db.client.integrityHold.findMany({ where: { workspaceId: s.workspaceId, releasedAt: null }, orderBy: { scope: 'desc' } });
      for (const hold of holds) {
        const target = hold.scope === 'WORKSPACE' ? { scope: 'WORKSPACE' as const } : { scope: 'ACCOUNT' as const, accountId: hold.accountId ?? '' };
        await operator.releaseAsOperator(alias, target, JUSTIFICATION, `corr-exec-free-${randomUUID().slice(0, 8)}`);
      }
      expect(await outcomesOf()).toMatchObject({ COMPLETED: 1, HELD: 0 });
      expect((await occurrences())[0]?.status).toBe('COMPLETED');
      await consistent();
    });
  });

  describe('corrida com o cancelamento (AC-05, D51)', () => {
    it('cancelamento confirmado antes: CANCELLED e nenhum débito', async () => {
      await fund('50.00');
      const id = await approved();
      await clock('2027-02-05');
      const claim = await claimOne();
      expect((await cancel(id)).status).toBe(200);
      expect(await executorA.execute(claim, 'corr-race-can1')).toBe('NOT_DUE');
      expect((await occurrences())[0]?.status).toBe('CANCELLED');
      expect((await transfers()).length).toBe(0);
      expect(await openClaims()).toBe(0);
    });

    it('execução confirmada antes: COMPLETED preservado; o cancelamento só alcança as demais', async () => {
      await fund('50.00');
      const id = await approved();
      await clock('2027-03-05');
      const claim = await claimOne();
      expect(await executorA.execute(claim, 'corr-race-can2')).toBe('COMPLETED');
      expect((await cancel(id)).status).toBe(200);
      const rows = await occurrences();
      expect(rows.map((o) => o.status).sort()).toEqual(['CANCELLED', 'CANCELLED', 'COMPLETED']);
      expect(rows.find((o) => o.id === claim.occurrenceId)?.status).toBe('COMPLETED');
      expect((await transfers()).length).toBe(1);
    });

    it.each([1, 2, 3, 4, 5, 6])('simultâneos: nunca os dois (rodada %i)', async () => {
      await fund('50.00');
      const id = await approved();
      await clock('2027-02-05');
      const claim = await claimOne();
      const [outcome, cancelled] = await Promise.all([executorA.execute(claim, 'corr-race-can3'), cancel(id)]);
      expect(cancelled.status).toBe(200);
      const [row] = await occurrences();
      const operations = await transfers();
      if (outcome === 'COMPLETED') {
        expect(row?.status).toBe('COMPLETED');
        expect(operations.map((o) => o.id)).toEqual([row?.operationId]);
      } else {
        expect(outcome).toBe('NOT_DUE');
        expect(row?.status).toBe('CANCELLED');
        expect(operations).toEqual([]);
      }
      await consistent();
    });
  });

  describe('valor congelado (AC-06)', () => {
    it('ajuste confirmado antes é o valor pago; depois do pagamento, o ajuste é recusado', async () => {
      await fund('50.00');
      await approved();
      await clock('2027-02-05');
      const [occurrence] = await occurrences();
      expect((await adjust(occurrence?.id ?? '', '12.00')).status).toBe(200);
      expect(await outcomesOf()).toMatchObject({ COMPLETED: 1 });
      expect((await transfers())[0]?.amountCents).toBe(1200n);
      expect((await adjust(occurrence?.id ?? '', '13.00')).status).toBe(409);
      expect((await occurrences())[0]?.amountCents).toBe(1200n);
    });

    it.each([1, 2, 3, 4, 5, 6])('simultâneos: o valor pago é o vigente no compromisso, nunca acima do limite (rodada %i)', async () => {
      await fund('50.00');
      await approved();
      await clock('2027-02-05');
      const claim = await claimOne();
      const [outcome, adjusted] = await Promise.all([executorA.execute(claim, 'corr-race-adj1'), adjust(claim.occurrenceId, '12.00')]);
      expect(outcome).toBe('COMPLETED');
      const [operation] = await transfers();
      const [row] = await occurrences();
      expect(row?.amountCents).toBe(operation?.amountCents);
      expect(operation?.amountCents).toBe(adjusted.status === 200 ? 1200n : 1000n);
      expect([200, 409]).toContain(adjusted.status);
      expect(operation?.amountCents ?? 0n).toBeLessThanOrEqual(1500n);
    });
  });

  describe('relógio (AC-07)', () => {
    it('retrocesso confirmado antes do compromisso: SCHEDULED e não paga', async () => {
      await fund('50.00');
      await approved();
      await clock('2027-02-05');
      const claim = await claimOne();
      await clock('2027-01-20');
      expect(await executorA.execute(claim, 'corr-clock-back1')).toBe('NOT_DUE');
      expect((await occurrences())[0]?.status).toBe('SCHEDULED');
      expect((await transfers()).length).toBe(0);
      expect(await openClaims()).toBe(0);
    });

    it('depois do compromisso, retrocesso e avanço não alteram COMPLETED, operação nem lançamentos', async () => {
      await fund('50.00');
      await approved();
      await clock('2027-02-05');
      const committed = await revision();
      expect(await outcomesOf()).toMatchObject({ COMPLETED: 1 });
      const [paid] = await occurrences();
      const before = await kit.money(s.workspaceId);
      await clock('2027-01-20');
      await clock('2027-02-10');
      const [after] = await occurrences();
      expect(after).toMatchObject({ status: 'COMPLETED', operationId: paid?.operationId, resultClockRevision: committed });
      expect(await kit.money(s.workspaceId)).toEqual(before);
    });

    it.each([1, 2, 3, 4, 5, 6])('simultâneos: ou paga antes do retrocesso, ou volta a SCHEDULED sem pagar (rodada %i)', async () => {
      await fund('50.00');
      await approved();
      await clock('2027-02-05');
      const claim = await claimOne();
      const [outcome] = await Promise.all([executorA.execute(claim, 'corr-race-clk1'), clock('2027-01-20')]);
      const [row] = await occurrences();
      const operations = await transfers();
      if (outcome === 'COMPLETED') {
        expect(row).toMatchObject({ status: 'COMPLETED', operationId: operations[0]?.id });
        expect(operations.length).toBe(1);
      } else {
        expect(outcome).toBe('NOT_DUE');
        expect(row?.status).toBe('SCHEDULED');
        expect(operations).toEqual([]);
      }
    });
  });

  describe('vigência (AC-08)', () => {
    it('autorização expirada paga o que vence até a data final (D46)', async () => {
      await fund('50.00');
      const id = await approved({ endDate: '2027-03-31' });
      await clock('2027-04-10');
      expect((await h.db.client.pixAutomaticAuthorization.findUniqueOrThrow({ where: { id } })).status).toBe('EXPIRED');
      expect(await outcomesOf()).toMatchObject({ COMPLETED: 2 });
      expect((await occurrences()).map((o) => `${o.competence}:${o.status}`)).toEqual(['2027-02:COMPLETED', '2027-03:COMPLETED']);
    });

    it('autorização cancelada nunca paga', async () => {
      await fund('50.00');
      const id = await approved();
      await clock('2027-02-05');
      expect((await cancel(id)).status).toBe(200);
      expect(await outcomesOf()).toMatchObject({ COMPLETED: 0, REJECTED: 0 });
      expect((await transfers()).length).toBe(0);
    });

    it('chave do pagador excluída não impede o pagamento (D54)', async () => {
      await fund('50.00');
      await approved();
      expect((await payer.api('DELETE', `/pix/keys/${s.payerKey.id}`)).status).toBe(200);
      await clock('2027-02-05');
      expect(await outcomesOf()).toMatchObject({ COMPLETED: 1 });
    });
  });

  describe('isolamento, arquivamento e pausa (AC-10)', () => {
    it('reivindicação de outra turma não executa: STALE, nada muda nas duas', async () => {
      await fund('50.00');
      await approved();
      await clock('2027-02-05');
      const claim = await claimOne();
      const elsewhere = await kit.scenario();
      expect(await executorA.execute({ ...claim, workspaceId: elsewhere.workspaceId }, 'corr-iso-0001')).toBe('STALE');
      expect((await occurrences())[0]?.status).toBe('DUE');
      expect((await transfers()).length).toBe(0);
      expect(await h.db.client.paymentOperation.count({ where: { workspaceId: elsewhere.workspaceId } })).toBe(0);
    });

    it('turma arquivada depois da reivindicação: não paga, claim liberada, ocorrência DUE', async () => {
      await fund('50.00');
      await approved();
      await clock('2027-02-05');
      const claim = await claimOne();
      await h.db.client.workspace.update({ where: { id: s.workspaceId }, data: { status: 'ARCHIVED' } });
      expect(await executorA.execute(claim, 'corr-arch-0001')).toBe('NOT_DUE');
      expect((await occurrences())[0]?.status).toBe('DUE');
      expect((await transfers()).length).toBe(0);
      expect(await openClaims()).toBe(0);
    });

    it('pausa (D49): a tentativa em curso termina; depois, nada é reivindicado', async () => {
      await fund('50.00');
      await approved();
      await clock('2027-03-05');
      const claim = await claimOne(storeA, 'worker-a-0001', { batch: 1 });
      expect((await desk.api('POST', `/facilitator/workspaces/${s.workspaceId}/scheduler/pause`, {})).status).toBe(200);
      expect(await executorA.execute(claim, 'corr-pause-001')).toBe('COMPLETED');
      expect((await cycle()).workspaces[0]?.result).toBe('PAUSED');
      expect((await occurrences()).map((o) => o.status)).toEqual(['COMPLETED', 'DUE', 'SCHEDULED']);
    });
  });

  describe('restrições do banco (AC-02, AC-11)', () => {
    it('resultado só por DUE → COMPLETED|REJECTED coerente; terminais imutáveis; uma operação por ocorrência', async () => {
      await fund('50.00');
      const id = await approved();
      await clock('2027-03-05');
      const [feb, mar] = await occurrences();
      const febClaim = await claimOne(storeA, 'worker-a-0001', { batch: 1 });
      expect(febClaim.occurrenceId).toBe(feb?.id);
      expect(await executorA.execute(febClaim, 'corr-db-000001')).toBe('COMPLETED');
      const paid = (await occurrences())[0];
      const op = paid?.operationId ?? '';
      const app = h.app.client;
      const credit = (await h.db.client.paymentOperation.findFirstOrThrow({ where: { workspaceId: s.workspaceId, type: 'EDUCATIONAL_CREDIT' } })).id;
      const m = mar?.id ?? '';
      // Uma operação por ocorrência: o gatilho recusa a operação de outra competência (chave diferente) e, mesmo com os
      // gatilhos desligados pelo dono do banco (somente teste), o índice único recusa a segunda referência.
      await fails(app.$executeRaw`UPDATE "pix_automatic_occurrence" SET "status" = 'COMPLETED', "status_changed_by" = 'SYSTEM', "operation_id" = ${op}::uuid, "result_clock_revision" = 0 WHERE "id" = ${m}::uuid`, /operação incoerente/i);
      await fails(h.db.client.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await tx.$executeRaw`UPDATE "pix_automatic_occurrence" SET "status" = 'COMPLETED', "status_changed_by" = 'SYSTEM', "operation_id" = ${op}::uuid, "result_clock_revision" = 0 WHERE "id" = ${m}::uuid`;
      }), /unique|duplicate|único/i);
      // Operação que não é a transferência pagador → recebedor pelo valor: recusada.
      await fails(app.$executeRaw`UPDATE "pix_automatic_occurrence" SET "status" = 'COMPLETED', "status_changed_by" = 'SYSTEM', "operation_id" = ${credit}::uuid, "result_clock_revision" = 0 WHERE "id" = ${m}::uuid`, /operação|operation/i);
      // Transferência entre as mesmas contas e pelo mesmo valor, mas com outra chave: não é a da ocorrência.
      const manual = await new PaymentExecutionService(new PrismaPaymentExecutionStore(h.app.client)).execute({
        workspaceId: s.workspaceId, operationKey: `manual-${randomUUID()}`, debitAccountId: s.payer.accountId, creditAccountId: s.receiver.accountId, amountCents: 1000n,
      });
      await fails(app.$executeRaw`UPDATE "pix_automatic_occurrence" SET "status" = 'COMPLETED', "status_changed_by" = 'SYSTEM', "operation_id" = ${manual.operationId}::uuid, "result_clock_revision" = 0 WHERE "id" = ${m}::uuid`, /operação incoerente/i);
      // Resultado incoerente com o estado.
      await fails(app.$executeRaw`UPDATE "pix_automatic_occurrence" SET "status" = 'COMPLETED', "status_changed_by" = 'SYSTEM', "result_clock_revision" = 0 WHERE "id" = ${m}::uuid`, /check|shape|violates|incoerente/i);
      await fails(app.$executeRaw`UPDATE "pix_automatic_occurrence" SET "status" = 'REJECTED', "status_changed_by" = 'SYSTEM', "result_clock_revision" = 0 WHERE "id" = ${m}::uuid`, /check|shape|violates|incoerente/i);
      await fails(app.$executeRaw`UPDATE "pix_automatic_occurrence" SET "status" = 'REJECTED', "status_changed_by" = 'RECEIVER', "rejection_reason" = 'INSUFFICIENT_FUNDS', "result_clock_revision" = 0 WHERE "id" = ${m}::uuid`, /check|shape|violates|incoerente/i);
      await fails(app.$executeRaw`UPDATE "pix_automatic_occurrence" SET "rejection_reason" = 'INSUFFICIENT_FUNDS' WHERE "id" = ${m}::uuid`, /resultado|result|check|violates/i);
      // Terminal imutável: nem estado, nem valor, nem resultado; nem por retrocesso, cancelamento ou ajuste.
      const f = paid?.id ?? '';
      await fails(app.$executeRaw`UPDATE "pix_automatic_occurrence" SET "status" = 'DUE', "status_changed_by" = 'SYSTEM', "operation_id" = NULL, "result_clock_revision" = NULL WHERE "id" = ${f}::uuid`, /terminal|imut/i);
      await fails(app.$executeRaw`UPDATE "pix_automatic_occurrence" SET "amount_cents" = 1100 WHERE "id" = ${f}::uuid`, /terminal|imut/i);
      await fails(app.$executeRaw`UPDATE "pix_automatic_occurrence" SET "result_clock_revision" = 99 WHERE "id" = ${f}::uuid`, /terminal|imut/i);
      await fails(app.$executeRaw`DELETE FROM "pix_automatic_occurrence" WHERE "id" = ${f}::uuid`, /permission|denied/i);
      await clock('2027-01-20');
      expect((await cancel(id)).status).toBe(200);
      expect((await occurrences()).find((o) => o.id === f)).toMatchObject({ status: 'COMPLETED', operationId: op });
    });
  });
});
