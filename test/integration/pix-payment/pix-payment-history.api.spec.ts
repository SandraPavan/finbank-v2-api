// Histórico de pagamentos PIX e período do extrato por HTTP: PactumJS, contrato OpenAPI e PostgreSQL real.
// Registros financeiros são imutáveis: as bordas do dia são preparadas pelo dono com o trigger desligado só no ajuste.
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Browser, type Reply, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness, PASSWORD, type Person } from '../authentication/support.js';
import { PrismaPixPaymentStore } from '../../../src/pix-payment/adapters/prisma-pix-payment.store.js';
import { paymentFingerprint, paymentOperationKey } from '../../../src/pix-payment/domain/pix-payment.js';
import { paymentKit, type Scenario } from './support.js';

/** 23:59:59.999 e 00:00 em São Paulo (UTC−3), dos dois lados da virada de 29 para 30/11/2026. */
const LAST_OF_29 = new Date('2026-11-30T02:59:59.999Z');
const FIRST_OF_30 = new Date('2026-11-30T03:00:00.000Z');
const LAST_OF_30 = new Date('2026-12-01T02:59:59.999Z');
const FIRST_OF_01 = new Date('2026-12-01T03:00:00.000Z');

describe('histórico de pagamentos e período do extrato (PactumJS, PostgreSQL real)', () => {
  let h: AuthHarness;
  let server: { app: NestExpressApplication; url: string };
  let kit: ReturnType<typeof paymentKit>;
  let s: Scenario;
  let me: Browser;

  const pay = async (amount: string, browser: Browser = me, scenario: Scenario = s): Promise<string> => {
    const reply = await browser.api('POST', '/pix/payments', { keyType: 'CPF', key: scenario.key.value, amount, keyRef: scenario.key.id }, { 'idempotency-key': `pix-${randomUUID()}` });
    expect(reply.status).toBe(201);
    return reply.body['paymentId'] as string;
  };
  const history = (query = '', browser: Browser = me) => browser.api('GET', `/pix/payments${query === '' ? '' : `?${query}`}`);
  const ids = (reply: Reply) => (reply.body['items'] as { paymentId: string }[]).map((i) => i.paymentId);

  function problem(reply: Reply, status: number, code: string): void {
    expect({ status: reply.status, code: reply.body['code'] }).toEqual({ status, code });
  }

  async function signedIn(person: Person): Promise<Browser> {
    const browser = new Browser(server.url);
    expect((await browser.login(person, PASSWORD)).status).toBe(200);
    return browser;
  }

  /** Ajusta o instante de registros imutáveis, só no teste, com o trigger desligado durante o ajuste. */
  async function backdate(table: 'pix_payment' | 'ledger_entry', trigger: string, ids: readonly string[], at: Date): Promise<void> {
    await h.db.client.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`ALTER TABLE "${table}" DISABLE TRIGGER "${trigger}"`);
      await tx.$executeRawUnsafe(`UPDATE "${table}" SET "created_at" = $1 WHERE "id" = ANY($2::uuid[])`, at, ids);
      await tx.$executeRawUnsafe(`ALTER TABLE "${table}" ENABLE TRIGGER "${trigger}"`);
    });
  }

  beforeAll(async () => {
    h = await authHarness();
    server = await startApp({ COOKIE_TRANSPORT: 'local-http' });
    kit = paymentKit(h);
  });

  beforeEach(async () => {
    s = await kit.scenario({ payerBalance: 1_000n });
    me = await signedIn(s.payer.person);
  });

  afterAll(async () => {
    await server?.app.close();
    await h?.close();
  });

  describe('histórico', () => {
    it('concluídas e recusadas do próprio pagador, da mais recente para a mais antiga; item igual à consulta por id', async () => {
      const done = await pay('1.00');
      const refused = await pay('9999.00');
      const reply = await history();
      expect(reply.status).toBe(200);
      expect(ids(reply)).toEqual([refused, done]);
      const items = reply.body['items'] as Record<string, unknown>[];
      expect(items.map((i) => [i['status'], i['rejectionReason']])).toEqual([['REJECTED', 'INSUFFICIENT_FUNDS'], ['COMPLETED', null]]);
      expect(items[0]).toEqual((await me.api('GET', `/pix/payments/${refused}`)).body);
      expect(reply.body['nextCursor']).toBeNull();
      // A recusa fica fora do extrato.
      const statement = await me.api('GET', '/accounts/me/statement');
      expect((statement.body['items'] as { type: string }[]).filter((i) => i.type === 'TRANSFER')).toHaveLength(1);
    });

    it('instantes iguais desempatam pelo id; páginas pelo cursor sem repetir nem pular, mesmo com pagamento novo no meio', async () => {
      const created = [await pay('1.00'), await pay('1.00'), await pay('1.00')];
      await backdate('pix_payment', 'pix_payment_immutable', created, FIRST_OF_30);
      const expected = [...created].sort().reverse();
      const first = await history('limit=2');
      expect(ids(first)).toEqual(expected.slice(0, 2));
      const newer = await pay('1.00');
      const second = await history(`limit=2&cursor=${encodeURIComponent(first.body['nextCursor'] as string)}`);
      expect(ids(second)).toEqual(expected.slice(2));
      expect(second.body['nextCursor']).toBeNull();
      expect(ids(await history())).toEqual([newer, ...expected]);
    });

    it('status e período (bordas da meia-noite em São Paulo) se combinam; período sem itens é lista vazia', async () => {
      const late29 = await pay('1.00');
      const early30 = await pay('9999.00');
      const late30 = await pay('2.00');
      const early01 = await pay('3.00');
      await backdate('pix_payment', 'pix_payment_immutable', [late29], LAST_OF_29);
      await backdate('pix_payment', 'pix_payment_immutable', [early30], FIRST_OF_30);
      await backdate('pix_payment', 'pix_payment_immutable', [late30], LAST_OF_30);
      await backdate('pix_payment', 'pix_payment_immutable', [early01], FIRST_OF_01);
      expect(ids(await history('from=2026-11-30&to=2026-11-30'))).toEqual([late30, early30]);
      expect(ids(await history('to=2026-11-29'))).toEqual([late29]);
      expect(ids(await history('from=2026-12-01'))).toEqual([early01]);
      expect(ids(await history('from=2026-11-30&to=2026-11-30&status=COMPLETED'))).toEqual([late30]);
      expect(ids(await history('status=REJECTED'))).toEqual([early30]);
      expect(ids(await history('from=2026-11-01&to=2026-11-28'))).toEqual([]);
      const paged = await history('from=2026-11-30&limit=1');
      expect(ids(paged)).toEqual([early01]);
      expect(ids(await history(`from=2026-11-30&limit=5&cursor=${encodeURIComponent(paged.body['nextCursor'] as string)}`))).toEqual([late30, early30]);
    });

    it.each<[string, string[]]>([
      ['limit=0', ['limit']],
      ['limit=101', ['limit']],
      ['cursor=abc', ['cursor']],
      ['status=PENDING', ['status']],
      ['status=COMPLETED&status=REJECTED', ['status']],
      ['from=2026-02-30', ['from']],
      ['from=2026-12-01&to=2026-11-30', ['from', 'to']],
      ['from=2025-01-01&to=2026-01-02', ['from', 'to']],
      ['payerId=x', []],
    ])('%s: 400 com os campos, sem eco', async (query, fields) => {
      const reply = await history(query);
      problem(reply, 400, 'VALIDATION_ERROR');
      expect(reply.body['errors'] ?? []).toEqual(fields.map((field) => ({ field })));
    });

    it('isolamento: só o próprio pagador, inclusive com o cursor de outro cliente; facilitador 403; somente leitura', async () => {
      const mine = await pay('1.00');
      const other = await kit.scenario({ payerBalance: 1_000n });
      const browser = await signedIn(other.payer.person);
      const theirs = [await pay('1.00', browser, other), await pay('1.00', browser, other)];
      const theirPage = await history('limit=1', browser);
      expect(ids(theirPage)).toEqual([theirs[1]]);
      const withTheirCursor = await history(`cursor=${encodeURIComponent(theirPage.body['nextCursor'] as string)}`);
      expect(ids(withTheirCursor).every((id) => id === mine)).toBe(true);
      expect(withTheirCursor.text).not.toContain(theirs[0]);
      const before = await kit.totals(s.workspaceId);
      await history('from=2026-01-01');
      expect(await kit.totals(s.workspaceId)).toEqual(before);
      const facilitator = await h.facilitator();
      await h.db.client.workspaceMembership.create({ data: { workspaceId: s.workspaceId, identityId: facilitator.id, role: 'FACILITATOR', status: 'ACTIVE' } });
      problem(await history('', await signedIn(facilitator)), 403, 'ACCESS_DENIED');
    });
  });

  it('outro pagador da mesma turma: as intenções dele nunca entram no histórico', async () => {
    const mine = await pay('1.00');
    // O recebedor paga de volta, para uma chave do pagador, pelo mesmo caso de uso.
    await kit.fund(s.workspaceId, s.payee.accountId, 500n);
    const back = randomUUID();
    const backId = await kit.keyOf(s.payer, 'RANDOM', back);
    const request = { keyType: 'RANDOM' as const, key: back, amountCents: 100n, keyRef: backId, modality: 'PIX_KEY' as const };
    const idem = `pix-${randomUUID()}`;
    const theirs = await new PrismaPixPaymentStore(h.app.client).confirm(
      { identityId: s.payee.person.id, workspaceId: s.workspaceId, role: 'CUSTOMER' },
      { request, idempotencyKey: idem, fingerprint: paymentFingerprint(request), operationKey: paymentOperationKey(s.payee.person.id, idem) },
      'corr-historico-0001',
    );
    expect(theirs.kind).toBe('RECORDED');
    const reply = await history();
    expect(ids(reply)).toEqual([mine]);
    expect(ids(await history('status=COMPLETED&from=2026-01-01'))).toEqual([mine]);
  });

  describe('período no extrato', () => {
    it('as duas rotas de extrato filtram pelas bordas do dia; sem filtro, igual à DEV-032', async () => {
      const entryOf = async (operationId: string) => (await h.db.client.ledgerEntry.findFirstOrThrow({ where: { operationId, accountId: s.payer.accountId } })).id;
      const operations = await h.db.client.paymentOperation.findMany({ where: { workspaceId: s.workspaceId, creditAccountId: s.payer.accountId } });
      const funding = operations[0]?.id ?? '';
      await kit.fund(s.workspaceId, s.payer.accountId, 200n);
      const second = (await h.db.client.paymentOperation.findMany({ where: { workspaceId: s.workspaceId, creditAccountId: s.payer.accountId }, orderBy: { createdAt: 'desc' } }))[0]?.id ?? '';
      const [first, last] = [await entryOf(funding), await entryOf(second)];
      await backdate('ledger_entry', 'ledger_entry_immutable', [first], LAST_OF_29);
      await backdate('ledger_entry', 'ledger_entry_immutable', [last], FIRST_OF_30);
      const entries = (reply: Reply) => (reply.body['items'] as { entryId: string }[]).map((i) => i.entryId);
      expect(entries(await me.api('GET', '/accounts/me/statement'))).toEqual([last, first]);
      expect(entries(await me.api('GET', '/accounts/me/statement?to=2026-11-29'))).toEqual([first]);
      expect(entries(await me.api('GET', '/accounts/me/statement?from=2026-11-30&to=2026-11-30'))).toEqual([last]);
      const facilitator = await h.facilitator();
      await h.db.client.workspaceMembership.create({ data: { workspaceId: s.workspaceId, identityId: facilitator.id, role: 'FACILITATOR', status: 'ACTIVE' } });
      const desk = await signedIn(facilitator);
      const path = `/facilitator/workspaces/${s.workspaceId}/customers/${s.payer.person.id}/account/statement`;
      expect(entries(await desk.api('GET', `${path}?from=2026-11-30`))).toEqual([last]);
      problem(await me.api('GET', '/accounts/me/statement?from=2026-12-01&to=2026-11-30'), 400, 'VALIDATION_ERROR');
      problem(await desk.api('GET', `${path}?to=30-11-2026`), 400, 'VALIDATION_ERROR');
    });
  });
});
