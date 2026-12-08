// PIX por chave por HTTP: PactumJS, contrato OpenAPI conferido em cada resposta e PostgreSQL real.
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFECT_CATALOG } from '../../../src/education/defect-catalog.js';
import { Browser, call, type Reply, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness, PASSWORD, type Person } from '../authentication/support.js';
import { paymentKit, type Scenario } from './support.js';

const formatted = (cpf: string) => cpf.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');

describe('PIX por chave por HTTP (PactumJS, PostgreSQL real)', () => {
  let h: AuthHarness;
  let server: { app: NestExpressApplication; url: string };
  let kit: ReturnType<typeof paymentKit>;
  let s: Scenario;
  let me: Browser;

  const preview = (body: unknown, browser: Browser = me) => browser.api('POST', '/pix/payments/preview', body);
  const confirm = (body: unknown, key = `pix-${randomUUID()}`, browser: Browser = me) => browser.api('POST', '/pix/payments', body, { 'idempotency-key': key });
  const order = (amount = '10.00', extra: Record<string, unknown> = {}) => ({ keyType: 'CPF', key: formatted(s.key.value), amount, ...extra });
  const confirmation = (amount = '10.00', extra: Record<string, unknown> = {}) => order(amount, { keyRef: s.key.id, ...extra });

  function problem(reply: Reply, status: number, code: string): void {
    expect({ status: reply.status, code: reply.body['code'] }).toEqual({ status, code });
  }

  async function signedIn(person: Person): Promise<Browser> {
    const browser = new Browser(server.url);
    expect((await browser.login(person, PASSWORD)).status).toBe(200);
    return browser;
  }

  async function facilitatorOf(workspaceId: string): Promise<Browser> {
    const facilitator = await h.facilitator();
    await h.db.client.workspaceMembership.create({ data: { workspaceId, identityId: facilitator.id, role: 'FACILITATOR', status: 'ACTIVE' } });
    return signedIn(facilitator);
  }

  beforeAll(async () => {
    h = await authHarness();
    // Ambiente que permite todo o catálogo: a configuração de outra turma pode ligar qualquer variante.
    server = await startApp({ COOKIE_TRANSPORT: 'local-http', FINBANK_ENVIRONMENT: 'ISOLATED' });
    kit = paymentKit(h);
  });

  beforeEach(async () => {
    s = await kit.scenario({ payerBalance: 10_000n });
    me = await signedIn(s.payer.person);
  });

  afterAll(async () => {
    await server?.app.close();
    await h?.close();
  });

  describe('configuração educacional', () => {
    const choose = async (browser: Browser, workspaceId: string, configuration: unknown) => {
      const flags = `/facilitator/workspaces/${workspaceId}/flags`;
      const base = (await browser.api('GET', flags)).body['revision'];
      expect((await browser.api('PATCH', flags, { baseRevision: base, configuration })).status).toBe(200);
    };

    it('formas equivalentes da chave resolvem e pagam com configuração de outra turma; voltar ao padrão vale na operação seguinte', async () => {
      const other = await kit.scenario();
      expect(other.workspaceId).not.toBe(s.workspaceId);
      await choose(await facilitatorOf(other.workspaceId), other.workspaceId, { mode: 'CONTROLLED', enabledDefectIds: DEFECT_CATALOG.defects.map((d) => d.id) });
      const email = `ana.${randomUUID().slice(0, 8)}@example.test`;
      const emailRef = await kit.keyOf(s.payee, 'EMAIL', email);
      const forms: [string, string, string][] = [
        ['CPF', formatted(s.key.value), s.key.id],
        ['CPF', s.key.value, s.key.id],
        ['EMAIL', `  ${email.toUpperCase()} `, emailRef],
        ['EMAIL', email, emailRef],
      ];
      const payAll = async () => {
        for (const [keyType, key, keyRef] of forms) {
          const seen = await preview({ keyType, key, amount: '1.00' });
          expect({ status: seen.status, keyRef: seen.body['keyRef'] }).toEqual({ status: 200, keyRef });
          const paid = await confirm({ keyType, key, amount: '1.00', keyRef });
          expect({ status: paid.status, result: paid.body['status'] }).toEqual({ status: 201, result: 'COMPLETED' });
        }
      };
      await payAll();
      expect(await kit.balance(s.payer.accountId)).toBe(9_600n);

      const desk = await facilitatorOf(s.workspaceId);
      await choose(desk, s.workspaceId, { mode: 'CONTROLLED', enabledDefectIds: DEFECT_CATALOG.defects.map((d) => d.id) });
      await choose(desk, s.workspaceId, { mode: 'STUDENT', preset: { kind: 'NONE' } });
      await payAll();
      expect(await kit.balance(s.payer.accountId)).toBe(9_200n);
      expect(await kit.balance(s.payee.accountId)).toBe(800n);
    });
  });

  describe('prévia', () => {
    it('resolve a chave digitada com máscara: nome, CPF mascarado e referência; nada gravado', async () => {
      const before = await kit.totals(s.workspaceId);
      const reply = await preview(order('150.07'));
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({
        keyType: 'CPF', keyRef: s.key.id, amount: '150.07', currency: 'BRL',
        recipient: { name: 'Pessoa Ficticia de Teste', document: `***.${s.key.value.slice(3, 6)}.${s.key.value.slice(6, 9)}-**` },
      });
      expect(reply.text).not.toContain(s.key.value);
      expect(reply.text).not.toContain(s.payee.person.email);
      expect(reply.text).not.toContain(s.payee.accountId);
      expect(await kit.totals(s.workspaceId)).toEqual(before);
      expect(await kit.balance(s.payer.accountId)).toBe(10_000n);
    });

    it('destinatário sem cadastro aprovado: e-mail mascarado no lugar do nome, sem documento', async () => {
      const seeded = await kit.scenario({ payeeRegistered: false });
      const browser = await signedIn(seeded.payer.person);
      const reply = await preview({ keyType: 'RANDOM', key: seeded.key.value.toUpperCase(), amount: '1.00' }, browser);
      expect(reply.body['recipient']).toEqual({ name: `${seeded.payee.person.email.slice(0, 2)}***@example.test`, document: null });
      expect(reply.text).not.toContain(seeded.payee.person.email);
    });

    it('chave inexistente, excluída, de outra turma ou de destinatário indisponível: o mesmo 404', async () => {
      const other = await kit.scenario();
      problem(await preview({ keyType: 'CPF', key: other.key.value, amount: '1.00' }), 404, 'PIX_KEY_NOT_FOUND');
      problem(await preview({ keyType: 'EMAIL', key: 'ninguem@example.test', amount: '1.00' }), 404, 'PIX_KEY_NOT_FOUND');
      await h.db.client.account.update({ where: { id: s.payee.accountId }, data: { status: 'BLOCKED' } });
      problem(await preview(order()), 404, 'PIX_KEY_NOT_FOUND');
      await h.db.client.account.update({ where: { id: s.payee.accountId }, data: { status: 'ACTIVE' } });
      await h.db.client.userIdentity.update({ where: { id: s.payee.person.id }, data: { status: 'DISABLED' } });
      problem(await preview(order()), 404, 'PIX_KEY_NOT_FOUND');
      await h.db.client.userIdentity.update({ where: { id: s.payee.person.id }, data: { status: 'ACTIVE' } });
      await h.db.client.pixKey.update({ where: { id: s.key.id }, data: { status: 'DELETED', deletedAt: new Date() } });
      problem(await preview(order()), 404, 'PIX_KEY_NOT_FOUND');
    });

    it('própria chave 422; conta do pagador bloqueada 409', async () => {
      const own = randomUUID();
      await kit.keyOf(s.payer, 'RANDOM', own);
      problem(await preview({ keyType: 'RANDOM', key: own, amount: '1.00' }), 422, 'PIX_SELF_TRANSFER_NOT_ALLOWED');
      await h.db.client.account.update({ where: { id: s.payer.accountId }, data: { status: 'BLOCKED' } });
      problem(await preview(order()), 409, 'ACCOUNT_BLOCKED');
    });

    it.each<[string, Record<string, unknown>, string[]]>([
      ['zero', { amount: '0.00' }, ['amount']],
      ['negativo', { amount: '-1.00' }, ['amount']],
      ['três casas', { amount: '1.505' }, ['amount']],
      ['vírgula', { amount: '1,00' }, ['amount']],
      ['notação científica', { amount: '1e3' }, ['amount']],
      ['número JSON', { amount: 10 }, ['amount']],
      ['tipo desconhecido', { keyType: 'EVP' }, ['key', 'keyType']],
      ['CPF inválido', { key: '123.456.789-00' }, ['key']],
      ['campo extra', { accountId: randomUUID() }, []],
    ])('%s: 400 sem eco nem efeito', async (_label, change, fields) => {
      const before = await kit.totals(s.workspaceId);
      const reply = await preview({ ...order(), ...change });
      problem(reply, 400, 'VALIDATION_ERROR');
      expect(reply.body['errors'] ?? []).toEqual(fields.map((field) => ({ field })));
      expect(await kit.totals(s.workspaceId)).toEqual(before);
    });
  });

  describe('confirmação', () => {
    it('concluída (201), repetição (200) igual e sem nova movimentação; outro conteúdo 409; consulta pelo id', async () => {
      const first = await confirm(confirmation('25.00'), 'pix-api-0001');
      expect(first.status).toBe(201);
      expect(first.body).toMatchObject({ status: 'COMPLETED', rejectionReason: null, modality: 'PIX_KEY', keyType: 'CPF', amount: '25.00', currency: 'BRL', recipient: { name: 'Pessoa Ficticia de Teste' } });
      const before = await kit.totals(s.workspaceId);
      const again = await confirm(confirmation('25.00'), 'pix-api-0001');
      expect(again.status).toBe(200);
      expect(again.body).toEqual(first.body);
      expect(await kit.totals(s.workspaceId)).toEqual(before);
      problem(await confirm(confirmation('26.00'), 'pix-api-0001'), 409, 'IDEMPOTENCY_CONFLICT');
      const found = await me.api('GET', `/pix/payments/${first.body['paymentId'] as string}`);
      expect(found.body).toEqual(first.body);
      expect([await kit.balance(s.payer.accountId), await kit.balance(s.payee.accountId)]).toEqual([7_500n, 2_500n]);
    });

    it('recusa de negócio volta como recurso REJECTED (201), recuperável pela repetição e pela consulta', async () => {
      const reply = await confirm(confirmation('100.01'), 'pix-api-sem-saldo');
      expect(reply.status).toBe(201);
      expect(reply.body).toMatchObject({ status: 'REJECTED', rejectionReason: 'INSUFFICIENT_FUNDS', amount: '100.01' });
      expect((await confirm(confirmation('100.01'), 'pix-api-sem-saldo')).body).toEqual(reply.body);
      expect((await me.api('GET', `/pix/payments/${reply.body['paymentId'] as string}`)).body).toEqual(reply.body);
      expect(await kit.balance(s.payer.accountId)).toBe(10_000n);
    });

    it('destinatário mudou entre a prévia e a confirmação: REJECTED RECIPIENT_CHANGED, sem lançamento', async () => {
      const seen = await preview(order());
      await h.db.client.pixKey.update({ where: { id: s.key.id }, data: { status: 'DELETED', deletedAt: new Date() } });
      await kit.keyOf(s.payer, 'CPF', s.key.value);
      const reply = await confirm(order('10.00', { keyRef: seen.body['keyRef'] }));
      expect(reply.body).toMatchObject({ status: 'REJECTED', rejectionReason: 'RECIPIENT_CHANGED', recipient: null });
      expect(await kit.balance(s.payee.accountId)).toBe(0n);
    });

    it('Idempotency-Key ausente ou inválida e keyRef ausente: 400 sem efeito', async () => {
      const before = await kit.totals(s.workspaceId);
      for (const headers of [{}, { 'idempotency-key': 'curta' }] as Record<string, string>[]) {
        const reply = await me.api('POST', '/pix/payments', confirmation(), headers);
        problem(reply, 400, 'VALIDATION_ERROR');
        expect(reply.body['errors']).toEqual([{ field: 'Idempotency-Key' }]);
      }
      const missing = await confirm(order());
      problem(missing, 400, 'VALIDATION_ERROR');
      expect(missing.body['errors']).toEqual([{ field: 'keyRef' }]);
      expect(await kit.totals(s.workspaceId)).toEqual(before);
    });

    it('extratos: débito do pagador e crédito do recebedor com TRANSFER e PIX_KEY; recusa fora do extrato', async () => {
      await confirm(confirmation('999.00'));
      await confirm(confirmation('12.34'));
      const payer = await me.api('GET', '/accounts/me/statement');
      expect((payer.body['items'] as Record<string, unknown>[]).filter((i) => i['type'] === 'TRANSFER')).toMatchObject([{ modality: 'PIX_KEY', direction: 'DEBIT', amount: '12.34' }]);
      const desk = await facilitatorOf(s.workspaceId);
      const payee = await desk.api('GET', `/facilitator/workspaces/${s.workspaceId}/customers/${s.payee.person.id}/account/statement`);
      expect(payee.body['items']).toMatchObject([{ type: 'TRANSFER', modality: 'PIX_KEY', direction: 'CREDIT', amount: '12.34' }]);
    });
  });

  describe('isolamento e papéis', () => {
    it('intenção de outro pagador ou malformada: o mesmo 404', async () => {
      const other = await kit.scenario();
      const browser = await signedIn(other.payer.person);
      const theirs = await browser.api('POST', '/pix/payments', { keyType: 'CPF', key: other.key.value, amount: '1.00', keyRef: other.key.id }, { 'idempotency-key': 'pix-outro-01' });
      for (const id of [theirs.body['paymentId'] as string, randomUUID(), 'nao-e-uuid']) {
        problem(await me.api('GET', `/pix/payments/${id}`), 404, 'RESOURCE_NOT_FOUND');
      }
      problem(await me.api('GET', `/pix/payments/${theirs.body['paymentId'] as string}?payerId=${other.payer.person.id}`), 400, 'VALIDATION_ERROR');
    });

    it('facilitador não usa as rotas de pagamento; sem sessão 401; cliente desativado perde o acesso', async () => {
      const desk = await facilitatorOf(s.workspaceId);
      problem(await preview(order(), desk), 403, 'ACCESS_DENIED');
      problem(await confirm(confirmation(), undefined, desk), 403, 'ACCESS_DENIED');
      problem(await call(server.url, 'POST', '/api/v1/pix/payments/preview', { json: order() }), 401, 'AUTH_SESSION_REQUIRED');
      await h.db.client.userIdentity.update({ where: { id: s.payer.person.id }, data: { status: 'DISABLED' } });
      expect([401, 404]).toContain((await confirm(confirmation())).status);
      expect(await kit.balance(s.payer.accountId)).toBe(10_000n);
    });
  });

  it('chave, CPF, e-mail e nome não vão para logs, erros nem auditoria', async () => {
    const spies = (['log', 'error', 'warn', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const out = vi.spyOn(process.stdout, 'write');
    const err = vi.spyOn(process.stderr, 'write');
    const texts: string[] = [];
    try {
      texts.push((await preview({ keyType: 'EMAIL', key: 'ninguem@example.test', amount: '1.00' })).text);
      texts.push((await preview({ ...order(), extra: 1 })).text);
      await confirm(confirmation('5.00'));
      await confirm(confirmation('99999.00'));
      texts.push((await confirm(confirmation('6.00'), 'pix-api-conflito')).text, (await confirm(confirmation('7.00'), 'pix-api-conflito')).text);
      const written = JSON.stringify([...spies, out, err].flatMap((spy) => spy.mock.calls));
      const audit = JSON.stringify(await h.db.client.auditRecord.findMany({ where: { workspaceId: s.workspaceId, operation: 'PIX_PAYMENT_CONFIRM' } }));
      for (const value of [s.key.value, formatted(s.key.value), s.payee.person.email, 'ninguem@example.test', 'Pessoa Ficticia']) {
        expect(written).not.toContain(value);
        expect(audit).not.toContain(value);
      }
      for (const text of texts.filter((t) => t.includes('"code"'))) {
        expect(text).not.toContain(s.key.value);
        expect(text).not.toContain('ninguem');
      }
    } finally {
      [...spies, out, err].forEach((spy) => spy.mockRestore());
    }
  });
});
