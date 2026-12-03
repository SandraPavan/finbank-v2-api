// Autorização de PIX Automático por HTTP (DEV-054): PactumJS, contrato OpenAPI conferido em cada resposta e PostgreSQL real.
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Browser, call, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness } from '../authentication/support.js';
import { authorizationKit, formattedCpf, problem, type Scenario } from './support.js';

// Datas longe do relógio inicial (data de criação do workspace), para não depender do dia em que o teste roda.
const START = '2090-01-10';

describe('autorização de PIX Automático por HTTP (PactumJS, PostgreSQL real)', () => {
  let h: AuthHarness;
  let server: { app: NestExpressApplication; url: string };
  let kit: ReturnType<typeof authorizationKit>;
  let s: Scenario;
  let receiver: Browser;
  let payer: Browser;

  const order = (change: Record<string, unknown> = {}) => ({
    payerKeyType: 'CPF', payerKey: formattedCpf(s.payerKey.value), description: 'Mensalidade da academia', defaultAmount: '89.90',
    suggestedLimit: '120.00', dueDay: 31, startDate: START, ...change,
  });
  const create = (body: unknown = order(), key = `auto-${randomUUID()}`, browser: Browser = receiver) =>
    browser.api('POST', '/pix/automatic/authorizations', body, { 'idempotency-key': key });
  const act = (id: string, action: 'approve' | 'reject' | 'cancel', body: unknown = action === 'approve' ? { approvedLimit: '100.00' } : {}, browser: Browser = payer) =>
    browser.api('POST', `/pix/automatic/authorizations/${id}/${action}`, body);
  async function pending(change: Record<string, unknown> = {}): Promise<string> {
    const reply = await create(order(change));
    expect(reply.status).toBe(201);
    return reply.body['authorizationId'] as string;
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
  });

  afterAll(async () => {
    await server?.app.close();
    await h?.close();
  });

  describe('solicitação pelo recebedor', () => {
    it('201 PENDING com o pagador mascarado; repetição 200 igual; outro conteúdo 409; outra chave cria outra (D43); nenhum dinheiro', async () => {
      const before = await kit.money(s.workspaceId);
      const first = await create(order({ endDate: '2090-12-31' }), 'auto-api-0001');
      expect(first.status).toBe(201);
      expect(first.body).toMatchObject({
        role: 'RECEIVER', status: 'PENDING', statusChangedBy: null, frequency: 'MONTHLY', description: 'Mensalidade da academia', defaultAmount: '89.90',
        suggestedLimit: '120.00', approvedLimit: null, currency: 'BRL', dueDay: 31, startDate: START, endDate: '2090-12-31', statusChangedAt: null,
        counterpart: { name: 'Pessoa Ficticia de Teste', document: `***.${s.payer.cpf.slice(3, 6)}.${s.payer.cpf.slice(6, 9)}-**` },
      });
      expect(first.text).not.toContain(s.payer.cpf);
      expect(first.text).not.toContain(s.payer.person.email);
      expect(first.text).not.toContain(s.payer.accountId);
      const again = await create(order({ endDate: '2090-12-31' }), 'auto-api-0001');
      expect(again.status).toBe(200);
      expect(again.body).toEqual(first.body);
      problem(await create(order({ endDate: '2090-12-30' }), 'auto-api-0001'), 409, 'IDEMPOTENCY_CONFLICT');
      const second = await create(order({ endDate: '2090-12-31' }), 'auto-api-0002');
      expect(second.status).toBe(201);
      expect(second.body['authorizationId']).not.toBe(first.body['authorizationId']);
      expect(await h.db.client.pixAutomaticAuthorization.count({ where: { workspaceId: s.workspaceId } })).toBe(2);
      expect((await kit.audits(s.workspaceId)).map((a) => [a.operation, a.result, a.actorType])).toEqual([
        ['PIX_AUTOMATIC_AUTHORIZATION_REQUEST', 'CHANGED', 'IDENTITY'], ['PIX_AUTOMATIC_AUTHORIZATION_REQUEST', 'CHANGED', 'IDENTITY'],
      ]);
      expect(await kit.money(s.workspaceId)).toEqual(before);
      const row = await h.db.client.pixAutomaticAuthorization.findUniqueOrThrow({ where: { id: first.body['authorizationId'] as string } });
      expect(row).toMatchObject({ payerKeyId: s.payerKey.id, defaultAmountCents: 8_990n, suggestedLimitCents: 12_000n, createdClockRevision: 0 });
    });

    it('chave inexistente, de outra turma, excluída ou de pagador indisponível: o mesmo 404', async () => {
      const other = await kit.scenario();
      const keyOf = (value: string) => order({ payerKey: value });
      problem(await create(keyOf(other.payerKey.value)), 404, 'PIX_KEY_NOT_FOUND');
      problem(await create(order({ payerKeyType: 'EMAIL', payerKey: 'ninguem@example.test' })), 404, 'PIX_KEY_NOT_FOUND');
      await h.db.client.account.update({ where: { id: s.payer.accountId }, data: { status: 'BLOCKED' } });
      problem(await create(), 404, 'PIX_KEY_NOT_FOUND');
      await h.db.client.account.update({ where: { id: s.payer.accountId }, data: { status: 'ACTIVE' } });
      await h.db.client.userIdentity.update({ where: { id: s.payer.person.id }, data: { status: 'DISABLED' } });
      problem(await create(), 404, 'PIX_KEY_NOT_FOUND');
      await h.db.client.userIdentity.update({ where: { id: s.payer.person.id }, data: { status: 'ACTIVE' } });
      await h.db.client.pixKey.update({ where: { id: s.payerKey.id }, data: { status: 'DELETED', deletedAt: new Date() } });
      problem(await create(), 404, 'PIX_KEY_NOT_FOUND');
      expect(await h.db.client.pixAutomaticAuthorization.count({ where: { workspaceId: s.workspaceId } })).toBe(0);
    });

    it('própria chave 422; conta do recebedor bloqueada 409', async () => {
      const own = randomUUID();
      await kit.keyOf(s.receiver, 'RANDOM', own);
      problem(await create(order({ payerKeyType: 'RANDOM', payerKey: own })), 422, 'PIX_AUTOMATIC_SELF_AUTHORIZATION');
      await h.db.client.account.update({ where: { id: s.receiver.accountId }, data: { status: 'BLOCKED' } });
      problem(await create(), 409, 'ACCOUNT_BLOCKED');
    });

    it('termos recusados (422) com os campos: valor acima do limite, início antes da data simulada, fim antes do início', async () => {
      const cases: [Record<string, unknown>, string[]][] = [
        [{ defaultAmount: '120.01' }, ['suggestedLimit']],
        [{ startDate: '2000-01-01' }, ['startDate']],
        [{ endDate: '2090-01-09' }, ['endDate']],
      ];
      for (const [change, fields] of cases) {
        const reply = await create(order(change));
        problem(reply, 422, 'PIX_AUTOMATIC_TERMS_INVALID');
        expect(reply.body['errors']).toEqual(fields.map((field) => ({ field })));
      }
      expect(await h.db.client.pixAutomaticAuthorization.count({ where: { workspaceId: s.workspaceId } })).toBe(0);
    });

    it.each<[string, Record<string, unknown>, string[]]>([
      ['valor zero', { defaultAmount: '0.00' }, ['defaultAmount']],
      ['número JSON', { suggestedLimit: 120 }, ['suggestedLimit']],
      ['dia 32', { dueDay: 32 }, ['dueDay']],
      ['data inexistente', { startDate: '2090-02-30' }, ['startDate']],
      ['descrição vazia', { description: '' }, ['description']],
      ['periodicidade semanal', { frequency: 'WEEKLY' }, []],
      ['campo extra', { payerId: randomUUID() }, []],
    ])('%s: 400 sem eco nem efeito', async (_label, change, fields) => {
      const reply = await create(order(change));
      problem(reply, 400, 'VALIDATION_ERROR');
      expect(reply.body['errors'] ?? []).toEqual(fields.map((field) => ({ field })));
      expect(await h.db.client.pixAutomaticAuthorization.count({ where: { workspaceId: s.workspaceId } })).toBe(0);
    });

    it('Idempotency-Key ausente ou inválida: 400', async () => {
      for (const headers of [{}, { 'idempotency-key': 'curta' }] as Record<string, string>[]) {
        const reply = await receiver.api('POST', '/pix/automatic/authorizations', order(), headers);
        problem(reply, 400, 'VALIDATION_ERROR');
        expect(reply.body['errors']).toEqual([{ field: 'Idempotency-Key' }]);
      }
    });
  });

  describe('decisão pelo pagador', () => {
    it('aprovação com limite na faixa: ACTIVE; repetição igual 200 sem nova auditoria; outro limite 409; nenhum dinheiro', async () => {
      const id = await pending();
      const before = await kit.money(s.workspaceId);
      const seen = await payer.api('GET', `/pix/automatic/authorizations/${id}`);
      expect(seen.body).toMatchObject({ role: 'PAYER', status: 'PENDING', counterpart: { name: 'Pessoa Ficticia de Teste' }, suggestedLimit: '120.00' });
      const approved = await act(id, 'approve', { approvedLimit: '100.00' });
      expect(approved.status).toBe(200);
      expect(approved.body).toMatchObject({ role: 'PAYER', status: 'ACTIVE', statusChangedBy: 'PAYER', approvedLimit: '100.00' });
      expect(approved.body['statusChangedAt']).toEqual(expect.any(String));
      const again = await act(id, 'approve', { approvedLimit: '100.00' });
      expect(again.status).toBe(200);
      expect(again.body).toEqual(approved.body);
      problem(await act(id, 'approve', { approvedLimit: '110.00' }), 409, 'INVALID_STATE_TRANSITION');
      expect((await kit.audits(s.workspaceId, 'PIX_AUTOMATIC_AUTHORIZATION_APPROVE'))).toHaveLength(1);
      expect(await kit.money(s.workspaceId)).toEqual(before);
      expect((await receiver.api('GET', `/pix/automatic/authorizations/${id}`)).body).toMatchObject({ role: 'RECEIVER', status: 'ACTIVE', approvedLimit: '100.00' });
    });

    it('limite fora da faixa: 422 e continua PENDING', async () => {
      const id = await pending();
      for (const approvedLimit of ['89.89', '120.01']) {
        problem(await act(id, 'approve', { approvedLimit }), 422, 'PIX_AUTOMATIC_LIMIT_OUT_OF_RANGE');
      }
      expect((await payer.api('GET', `/pix/automatic/authorizations/${id}`)).body['status']).toBe('PENDING');
      expect((await act(id, 'approve', { approvedLimit: '89.90' })).body['approvedLimit']).toBe('89.90');
    });

    it('só o pagador aprova ou rejeita; o recebedor nunca muda o limite', async () => {
      const id = await pending();
      problem(await act(id, 'approve', { approvedLimit: '120.00' }, receiver), 403, 'ACCESS_DENIED');
      problem(await act(id, 'reject', {}, receiver), 403, 'ACCESS_DENIED');
      expect((await payer.api('GET', `/pix/automatic/authorizations/${id}`)).body['status']).toBe('PENDING');
      problem(await receiver.api('PATCH', `/pix/automatic/authorizations/${id}`, { suggestedLimit: '999.00' }), 404, 'RESOURCE_NOT_FOUND');
    });

    it('conta do pagador bloqueada depois da solicitação: não aprova (409), mas rejeita', async () => {
      const id = await pending();
      await h.db.client.account.update({ where: { id: s.payer.accountId }, data: { status: 'BLOCKED' } });
      problem(await act(id, 'approve'), 409, 'ACCOUNT_BLOCKED');
      expect((await act(id, 'reject')).body).toMatchObject({ status: 'REJECTED', statusChangedBy: 'PAYER', approvedLimit: null });
    });

    it('rejeição: REJECTED, terminal; aprovar e cancelar depois são 409', async () => {
      const id = await pending();
      expect((await act(id, 'reject')).body).toMatchObject({ status: 'REJECTED', statusChangedBy: 'PAYER' });
      problem(await act(id, 'approve'), 409, 'INVALID_STATE_TRANSITION');
      problem(await act(id, 'cancel', {}, receiver), 409, 'INVALID_STATE_TRANSITION');
      expect((await act(id, 'reject')).status).toBe(200);
      expect(await kit.audits(s.workspaceId, 'PIX_AUTOMATIC_AUTHORIZATION_REJECT')).toHaveLength(1);
    });
  });

  describe('cancelamento', () => {
    it('recebedor cancela PENDING (D37); o pagador não cancela PENDING (rejeita)', async () => {
      const id = await pending();
      problem(await act(id, 'cancel', {}, payer), 409, 'INVALID_STATE_TRANSITION');
      expect((await act(id, 'cancel', {}, receiver)).body).toMatchObject({ status: 'CANCELLED', statusChangedBy: 'RECEIVER', approvedLimit: null });
      problem(await act(id, 'approve'), 409, 'INVALID_STATE_TRANSITION');
    });

    it('pagador ou recebedor cancelam ACTIVE; o limite aprovado fica registrado; corpo com dados é 400', async () => {
      const byPayer = await pending();
      await act(byPayer, 'approve', { approvedLimit: '95.00' });
      problem(await act(byPayer, 'cancel', { reason: 'x' }), 400, 'VALIDATION_ERROR');
      expect((await act(byPayer, 'cancel')).body).toMatchObject({ status: 'CANCELLED', statusChangedBy: 'PAYER', approvedLimit: '95.00' });
      const byReceiver = await pending();
      await act(byReceiver, 'approve');
      expect((await act(byReceiver, 'cancel', {}, receiver)).body).toMatchObject({ status: 'CANCELLED', statusChangedBy: 'RECEIVER' });
      expect(await kit.audits(s.workspaceId, 'PIX_AUTOMATIC_AUTHORIZATION_CANCEL')).toHaveLength(2);
    });
  });

  describe('consulta, isolamento e papéis', () => {
    it('lista por papel, estado e cursor; cada parte vê o próprio papel', async () => {
      const ids = [await pending(), await pending(), await pending()];
      await act(ids[0] ?? '', 'approve');
      const all = await receiver.api('GET', '/pix/automatic/authorizations');
      expect((all.body['items'] as Record<string, unknown>[]).map((i) => i['authorizationId'])).toEqual([...ids].reverse());
      expect(all.body['nextCursor']).toBeNull();
      const firstPage = await receiver.api('GET', '/pix/automatic/authorizations?limit=2');
      expect((firstPage.body['items'] as unknown[]).length).toBe(2);
      const rest = await receiver.api('GET', `/pix/automatic/authorizations?limit=2&cursor=${firstPage.body['nextCursor'] as string}`);
      expect((rest.body['items'] as Record<string, unknown>[]).map((i) => i['authorizationId'])).toEqual([ids[0]]);
      const active = await payer.api('GET', '/pix/automatic/authorizations?role=PAYER&status=ACTIVE');
      expect(active.body['items']).toMatchObject([{ authorizationId: ids[0], role: 'PAYER', status: 'ACTIVE' }]);
      expect((await payer.api('GET', '/pix/automatic/authorizations?role=RECEIVER')).body['items']).toEqual([]);
      problem(await receiver.api('GET', '/pix/automatic/authorizations?role=OWNER'), 400, 'VALIDATION_ERROR');
      problem(await receiver.api('GET', '/pix/automatic/authorizations?payerId=x'), 400, 'VALIDATION_ERROR');
    });

    it('terceiro cliente da turma, cliente de outra turma, id inexistente ou malformado: o mesmo 404, também nas decisões', async () => {
      const id = await pending();
      const third = await kit.signedIn((await kit.customerBeside(s.receiver.person)).person);
      const outsider = await kit.scenario();
      const foreign = await kit.signedIn(outsider.receiver.person);
      for (const browser of [third, foreign]) {
        problem(await browser.api('GET', `/pix/automatic/authorizations/${id}`), 404, 'RESOURCE_NOT_FOUND');
        problem(await act(id, 'approve', { approvedLimit: '100.00' }, browser), 404, 'RESOURCE_NOT_FOUND');
        problem(await act(id, 'cancel', {}, browser), 404, 'RESOURCE_NOT_FOUND');
        expect((await browser.api('GET', '/pix/automatic/authorizations')).body['items']).toEqual([]);
      }
      for (const bad of [randomUUID(), 'nao-e-uuid']) {
        problem(await receiver.api('GET', `/pix/automatic/authorizations/${bad}`), 404, 'RESOURCE_NOT_FOUND');
      }
      problem(await receiver.api('GET', `/pix/automatic/authorizations/${id}?x=1`), 400, 'VALIDATION_ERROR');
      expect((await payer.api('GET', `/pix/automatic/authorizations/${id}`)).body['status']).toBe('PENDING');
    });

    it('facilitador não usa as rotas de cliente; sem sessão 401; cliente desativado perde o acesso', async () => {
      const id = await pending();
      const desk = await kit.facilitatorOf(s.workspaceId);
      problem(await create(order(), undefined, desk), 403, 'ACCESS_DENIED');
      problem(await act(id, 'approve', { approvedLimit: '100.00' }, desk), 403, 'ACCESS_DENIED');
      problem(await desk.api('GET', '/pix/automatic/authorizations'), 403, 'ACCESS_DENIED');
      problem(await call(server.url, 'GET', '/api/v1/pix/automatic/authorizations'), 401, 'AUTH_SESSION_REQUIRED');
      await h.db.client.userIdentity.update({ where: { id: s.payer.person.id }, data: { status: 'DISABLED' } });
      expect([401, 404]).toContain((await act(id, 'approve')).status);
      expect((await h.db.client.pixAutomaticAuthorization.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');
    });

    it('mudar o relógio não afeta sessões nem o login (tempo real)', async () => {
      const desk = await kit.facilitatorOf(s.workspaceId);
      expect((await kit.setClock(desk, s.workspaceId, '2099-12-31')).status).toBe(200);
      expect((await receiver.api('GET', '/pix/automatic/authorizations')).status).toBe(200);
      expect((await kit.setClock(desk, s.workspaceId, '2000-01-01')).status).toBe(200);
      const fresh = await kit.signedIn(s.payer.person);
      expect((await fresh.api('GET', '/pix/automatic/authorizations')).status).toBe(200);
    });
  });

  describe('restrições no banco (também para o dono)', () => {
    it('terminal não volta, termos não mudam, limite só na aprovação, nada é removido, nasce PENDING com chave do pagador', async () => {
      const id = await pending();
      const db = h.db.client;
      await expect(db.$executeRaw`UPDATE "pix_automatic_authorization" SET "description" = 'outra' WHERE "id" = ${id}::uuid`).rejects.toThrow(/imutáveis/);
      await expect(db.$executeRaw`UPDATE "pix_automatic_authorization" SET "status" = 'CANCELLED', "status_changed_by" = 'RECEIVER', "approved_limit_cents" = 9000 WHERE "id" = ${id}::uuid`).rejects.toThrow(/limite aprovado/);
      await expect(db.$executeRaw`DELETE FROM "pix_automatic_authorization" WHERE "id" = ${id}::uuid`).rejects.toThrow(/não é removida/);
      await act(id, 'reject');
      await expect(db.$executeRaw`UPDATE "pix_automatic_authorization" SET "status" = 'PENDING', "status_changed_by" = NULL WHERE "id" = ${id}::uuid`).rejects.toThrow(/transição/);
      // Desde a DEV-055, a chave estrangeira das ocorrências também recusa antes do gatilho.
      await expect(db.$executeRaw`TRUNCATE "pix_automatic_authorization"`).rejects.toThrow(/não é removida|foreign key|chave estrangeira/);
      const base = await db.pixAutomaticAuthorization.findUniqueOrThrow({ where: { id } });
      const copy = {
        workspaceId: base.workspaceId, receiverIdentityId: base.receiverIdentityId, receiverAccountId: base.receiverAccountId, payerIdentityId: base.payerIdentityId,
        payerAccountId: base.payerAccountId, payerKeyId: base.payerKeyId, requestFingerprint: base.requestFingerprint, description: base.description,
        defaultAmountCents: base.defaultAmountCents, suggestedLimitCents: base.suggestedLimitCents, dueDay: base.dueDay, startDate: base.startDate,
        endDate: base.endDate, createdClockRevision: base.createdClockRevision,
      };
      await expect(db.pixAutomaticAuthorization.create({ data: { ...copy, idempotencyKey: 'dono-ativa-01', status: 'ACTIVE', statusChangedBy: 'PAYER', approvedLimitCents: 9_000n } }))
        .rejects.toThrow();
      await expect(db.pixAutomaticAuthorization.create({ data: { ...copy, idempotencyKey: 'dono-chave-01', status: 'PENDING', statusChangedBy: null, payerKeyId: (await kit.keyOf(s.receiver, 'RANDOM', randomUUID())) } }))
        .rejects.toThrow();
    });
  });

  it('chave, CPF, e-mail, nome, descrição e valores não vão para logs, erros nem auditoria', async () => {
    const spies = (['log', 'error', 'warn', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const out = vi.spyOn(process.stdout, 'write');
    const err = vi.spyOn(process.stderr, 'write');
    const texts: string[] = [];
    try {
      texts.push((await create(order({ payerKeyType: 'EMAIL', payerKey: 'ninguem@example.test' }))).text);
      texts.push((await create(order({ extra: 1 }))).text);
      texts.push((await create(order({ description: 'Segredo da turma', defaultAmount: '777.77', suggestedLimit: '777.77', startDate: '2000-01-01' }))).text);
      const id = await pending({ description: 'Segredo da turma', defaultAmount: '777.77', suggestedLimit: '777.77' });
      texts.push((await act(id, 'approve', { approvedLimit: '1.00' })).text);
      await act(id, 'approve', { approvedLimit: '777.77' });
      await act(id, 'cancel');
      const written = JSON.stringify([...spies, out, err].flatMap((spy) => spy.mock.calls));
      const audit = JSON.stringify(await kit.audits(s.workspaceId));
      for (const value of [s.payerKey.value, formattedCpf(s.payerKey.value), s.payer.person.email, 'ninguem@example.test', 'Pessoa Ficticia', 'Segredo da turma', '777.77', '77777']) {
        expect(written).not.toContain(value);
        expect(audit).not.toContain(value);
      }
      for (const text of texts) {
        expect(text).not.toContain(s.payerKey.value);
        expect(text).not.toContain('ninguem');
        expect(text).not.toContain('Segredo');
      }
    } finally {
      [...spies, out, err].forEach((spy) => spy.mockRestore());
    }
  });
});

