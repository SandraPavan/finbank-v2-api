// Reconciliação e investigação por HTTP (DEV-044): PactumJS, contrato OpenAPI conferido em cada resposta e PostgreSQL real.
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { IntegrityService } from '../../../src/reconciliation/application/integrity.service.js';
import { Browser, type Reply, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness, PASSWORD, type Person } from '../authentication/support.js';
import { type Classroom, integrityKit, integrityOn, JUSTIFICATION } from './support.js';

const formatted = (cpf: string) => cpf.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
const REASON = 'Saldo inicial do exercício de PIX';

describe('reconciliação e bloqueio de integridade por HTTP (PactumJS, PostgreSQL real)', () => {
  let h: AuthHarness;
  let server: { app: NestExpressApplication; url: string };
  let kit: ReturnType<typeof integrityKit>;
  let operator: IntegrityService;
  let c: Classroom;
  let desk: Browser;
  let payer: Browser;

  const base = (workspaceId = c.workspaceId) => `/facilitator/workspaces/${workspaceId}`;
  const reconcile = (browser: Browser = desk, workspaceId?: string) => browser.api('POST', `${base(workspaceId)}/reconciliations`);
  const credit = (customer: Person, browser: Browser = desk) =>
    browser.api('POST', `${base()}/customers/${customer.id}/account/educational-credits`, { amount: '1.00', justification: REASON }, { 'idempotency-key': `chave-${randomUUID()}` });
  const pix = (amount = '1.00') =>
    payer.api('POST', '/pix/payments', { keyType: 'CPF', key: formatted(c.key.value), amount, keyRef: c.key.id }, { 'idempotency-key': `pix-${randomUUID()}` });

  function problem(reply: Reply, status: number, code: string): void {
    expect({ status: reply.status, code: reply.body['code'] }).toEqual({ status, code });
  }

  async function signedIn(person: Person): Promise<Browser> {
    const browser = new Browser(server.url);
    expect((await browser.login(person, PASSWORD)).status).toBe(200);
    return browser;
  }

  beforeAll(async () => {
    h = await authHarness();
    server = await startApp({ COOKIE_TRANSPORT: 'local-http' });
    kit = integrityKit(h);
    operator = integrityOn(h.db);
  });

  beforeEach(async () => {
    c = await kit.classroom();
    desk = await signedIn((await kit.deskOf(c.workspaceId)).person);
    payer = await signedIn(c.payer.person);
  });

  afterAll(async () => {
    await server?.app.close();
    await h?.close();
  });

  it('AC-01: facilitador reconcilia a turma consistente (201), consulta a execução e não há bloqueios', async () => {
    const reply = await reconcile();
    expect(reply.status).toBe(201);
    const run = reply.body['run'] as Record<string, unknown>;
    expect(run).toMatchObject({ workspaceId: c.workspaceId, purpose: 'CHECK', triggeredBy: 'FACILITATOR', consistent: true, divergences: [] });
    expect(reply.body['createdHolds']).toEqual([]);
    const detail = await desk.api('GET', `${base()}/reconciliations/${String(run['runId'])}`);
    expect(detail.body).toEqual(run);
    expect((await desk.api('GET', `${base()}/integrity-holds`)).body).toEqual({ items: [], nextCursor: null });
  });

  it('AC-04 e AC-05: congelamento por HTTP: crédito 409 INTEGRITY_HOLD, PIX REJECTED/INTEGRITY_HOLD, consultas legíveis e sem detalhe para o cliente', async () => {
    await kit.shiftBalances([[c.payee.accountId, 7n]]);
    const reply = await reconcile();
    expect(reply.status).toBe(201);
    expect((reply.body['run'] as { divergences: unknown[] }).divergences).toEqual([
      { type: 'BALANCE_MISMATCH', accountId: c.payee.accountId, customerId: c.payee.person.id, recorded: '50.07', ledger: '50.00', difference: '0.07' },
      { type: 'WORKSPACE_TOTAL_NONZERO', total: '0.07' },
    ]);
    const before = await kit.financial(c.workspaceId);

    problem(await credit(c.bystander.person), 409, 'INTEGRITY_HOLD');
    const payment = await pix();
    expect(payment.status).toBe(201);
    expect(payment.body).toMatchObject({ status: 'REJECTED', rejectionReason: 'INTEGRITY_HOLD' });
    expect(await kit.financial(c.workspaceId)).toEqual(before);

    const own = await payer.api('GET', '/accounts/me');
    expect(own.body).toMatchObject({ status: 'ACTIVE', integrityHold: true, balance: '100.00' });
    expect(own.text).not.toMatch(/BALANCE_MISMATCH|WORKSPACE_TOTAL_NONZERO|0\.07/);
    expect((await payer.api('GET', '/accounts/me/statement')).status).toBe(200);
    expect((await payer.api('GET', '/pix/payments')).status).toBe(200);
    expect((await desk.api('GET', `${base()}/customers/${c.payee.person.id}/account`)).body).toMatchObject({ integrityHold: true });
  });

  it('AC-02 por HTTP: PIX da conta divergente é recusado; as contas sem divergência seguem recebendo crédito', async () => {
    await kit.shiftBalances([[c.payer.accountId, 7n], [c.bystander.accountId, -7n]]);
    await reconcile();
    const payment = await pix();
    expect(payment.body).toMatchObject({ status: 'REJECTED', rejectionReason: 'INTEGRITY_HOLD' });
    expect((await desk.api('GET', `${base()}/customers/${c.payee.person.id}/account`)).body).toMatchObject({ integrityHold: false });
    expect((await credit(c.payee.person)).status).toBe(201);
    problem(await credit(c.bystander.person), 409, 'INTEGRITY_HOLD');
  });

  it('AC-07: investigação somente leitura, com execuções paginadas e bloqueios ativos e encerrados', async () => {
    await kit.shiftBalances([[c.payer.accountId, 7n], [c.payee.accountId, -7n]]);
    for (let i = 0; i < 3; i += 1) {
      expect((await reconcile()).status).toBe(201);
    }
    const first = await desk.api('GET', `${base()}/reconciliations?limit=2`);
    expect((first.body['items'] as unknown[]).length).toBe(2);
    const next = await desk.api('GET', `${base()}/reconciliations?limit=2&cursor=${encodeURIComponent(String(first.body['nextCursor']))}`);
    expect([(next.body['items'] as unknown[]).length, next.body['nextCursor']]).toEqual([1, null]);
    problem(await desk.api('GET', `${base()}/reconciliations?limit=0`), 400, 'VALIDATION_ERROR');
    problem(await desk.api('GET', `${base()}/reconciliations?cursor=x`), 400, 'VALIDATION_ERROR');
    problem(await desk.api('GET', `${base()}/integrity-holds?status=OPEN`), 400, 'VALIDATION_ERROR');
    problem(await desk.api('GET', `${base()}/reconciliations/${randomUUID()}`), 404, 'RESOURCE_NOT_FOUND');
    problem(await desk.api('GET', `${base()}/reconciliations/nao-e-uuid`), 404, 'RESOURCE_NOT_FOUND');

    // Execução de outra turma não aparece pela turma do facilitador.
    const other = await kit.classroom();
    const foreign = await operator.reconcileAsOperator(other.payer.person.alias, `corr-dev044-${randomUUID()}`);
    problem(await desk.api('GET', `${base()}/reconciliations/${foreign.run.runId}`), 404, 'RESOURCE_NOT_FOUND');

    await kit.shiftBalances([[c.payer.accountId, -7n], [c.payee.accountId, 7n]]);
    await operator.releaseAsOperator(c.payer.person.alias, { scope: 'ACCOUNT', accountId: c.payer.accountId }, JUSTIFICATION, `corr-dev044-${randomUUID()}`);
    const active = await desk.api('GET', `${base()}/integrity-holds?status=ACTIVE`);
    expect((active.body['items'] as { accountId: string; customerId: string }[]).map((i) => [i.accountId, i.customerId])).toEqual([[c.payee.accountId, c.payee.person.id]]);
    const released = await desk.api('GET', `${base()}/integrity-holds?status=RELEASED`);
    expect(released.body['items']).toMatchObject([{ accountId: c.payer.accountId, status: 'RELEASED', releaseJustification: JUSTIFICATION }]);
    const runs = await desk.api('GET', `${base()}/reconciliations`);
    expect((runs.body['items'] as { purpose: string; triggeredBy: string }[])[0]).toMatchObject({ purpose: 'RELEASE', triggeredBy: 'OPERATOR' });

    // Nenhuma rota libera: nem sob o caminho dos bloqueios, nem por outro método.
    for (const [method, path] of [
      ['POST', `${base()}/integrity-holds/${randomUUID()}/release`],
      ['DELETE', `${base()}/integrity-holds/${randomUUID()}`],
      ['PATCH', `${base()}/integrity-holds`],
    ] as const) {
      expect([403, 404]).toContain((await desk.api(method, path, method === 'PATCH' ? { status: 'RELEASED' } : undefined)).status);
    }
    expect(await kit.activeHolds(c.workspaceId)).toHaveLength(1);
  });

  it('AC-07: cliente recebe 403; facilitador de outra turma, 404, sem evidência gravada', async () => {
    problem(await reconcile(payer), 403, 'ACCESS_DENIED');
    problem(await payer.api('GET', `${base()}/integrity-holds`), 403, 'ACCESS_DENIED');
    const other = await kit.classroom();
    problem(await reconcile(desk, other.workspaceId), 404, 'RESOURCE_NOT_FOUND');
    problem(await desk.api('GET', `${base(other.workspaceId)}/integrity-holds`), 404, 'RESOURCE_NOT_FOUND');
    expect(await h.db.client.reconciliationRun.count({ where: { workspaceId: other.workspaceId } })).toBe(0);
  });

  it('AC-09: bloqueio do facilitador e de integridade são independentes', async () => {
    const accountPath = `${base()}/customers/${c.payee.person.id}/account`;
    await kit.shiftBalances([[c.payer.accountId, -7n], [c.payee.accountId, 7n]]);
    await reconcile();
    expect((await desk.api('POST', `${accountPath}/block`, { justification: 'Exercício de bloqueio da turma' })).status).toBe(200);
    expect((await desk.api('POST', `${accountPath}/unblock`, { justification: 'Exercício de desbloqueio da turma' })).status).toBe(200);
    // Desbloquear pelo facilitador não libera o bloqueio de integridade.
    problem(await credit(c.payee.person), 409, 'INTEGRITY_HOLD');
    expect((await desk.api('GET', accountPath)).body).toMatchObject({ status: 'ACTIVE', integrityHold: true });

    expect((await desk.api('POST', `${accountPath}/block`, { justification: 'Exercício de bloqueio da turma' })).status).toBe(200);
    await kit.shiftBalances([[c.payer.accountId, 7n], [c.payee.accountId, -7n]]);
    for (const accountId of [c.payer.accountId, c.payee.accountId]) {
      await operator.releaseAsOperator(c.payer.person.alias, { scope: 'ACCOUNT', accountId }, JUSTIFICATION, `corr-dev044-${randomUUID()}`);
    }
    // Liberar a integridade não desbloqueia a conta bloqueada pelo facilitador.
    expect((await desk.api('GET', accountPath)).body).toMatchObject({ status: 'BLOCKED', integrityHold: false });
    problem(await credit(c.payee.person), 409, 'ACCOUNT_BLOCKED');
    expect((await credit(c.payer.person)).status).toBe(201);
  });
});
