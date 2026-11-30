// Chaves PIX por HTTP: PactumJS, contrato OpenAPI conferido em cada resposta e PostgreSQL real.
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Browser, call, type Reply, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness, PASSWORD, type Person } from '../authentication/support.js';
import { approvedRequest, openAccount } from './support.js';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('chaves PIX por HTTP (PactumJS, PostgreSQL real)', () => {
  let h: AuthHarness;
  let server: { app: NestExpressApplication; url: string };
  let alice: Person;
  let me: Browser;
  let registration: { cpf: string; phone: string };

  const register = (type: unknown, options: { browser?: Browser; key?: string; body?: unknown } = {}) =>
    (options.browser ?? me).api('POST', '/pix/keys', options.body ?? { type }, { 'idempotency-key': options.key ?? `chave-${randomUUID()}` });
  const list = (browser: Browser = me) => browser.api('GET', '/pix/keys');
  const one = (id: string, browser: Browser = me) => browser.api('GET', `/pix/keys/${id}`);
  const remove = (id: string, browser: Browser = me) => browser.api('DELETE', `/pix/keys/${id}`);
  const keys = (p: Person = alice) => h.db.client.pixKey.findMany({ where: { identityId: p.id }, orderBy: { createdAt: 'asc' } });
  const audits = (p: Person = alice) => h.db.client.auditRecord.findMany({ where: { actorIdentityId: p.id, resourceType: 'PIX_KEY' }, orderBy: { occurredAt: 'asc' } });

  function problem(reply: Reply, status: number, code: string): void {
    expect({ status: reply.status, code: reply.body['code'] }).toEqual({ status, code });
  }

  async function signedIn(person: Person): Promise<Browser> {
    const browser = new Browser(server.url);
    expect((await browser.login(person, PASSWORD)).status).toBe(200);
    return browser;
  }

  /** Cliente com conta; com solicitação aprovada salvo `seeded` (como os clientes do seed e da linha de comando). */
  async function customer(options: { seeded?: boolean; cpf?: string; phone?: string } = {}): Promise<{ person: Person; browser: Browser; registration: { cpf: string; phone: string } | null }> {
    const person = await h.customer();
    await openAccount(h, person);
    const data = options.seeded === true ? null : await approvedRequest(h, person, { ...(options.cpf === undefined ? {} : { cpf: options.cpf }), ...(options.phone === undefined ? {} : { phone: options.phone }) });
    return { person, browser: await signedIn(person), registration: data };
  }

  async function facilitatorOf(person: Person): Promise<Browser> {
    const facilitator = await h.facilitator();
    await h.db.client.workspaceMembership.create({ data: { workspaceId: person.workspaceId ?? '', identityId: facilitator.id, role: 'FACILITATOR', status: 'ACTIVE' } });
    return signedIn(facilitator);
  }

  beforeAll(async () => {
    h = await authHarness();
    server = await startApp({ COOKIE_TRANSPORT: 'local-http' });
  });

  beforeEach(async () => {
    const created = await customer();
    alice = created.person;
    me = created.browser;
    registration = created.registration ?? { cpf: '', phone: '' };
  });

  afterAll(async () => {
    await server?.app.close();
    await h?.close();
  });

  describe('cadastro', () => {
    it('os quatro tipos com o valor do cadastro; aleatória gerada no servidor; auditoria sem valores', async () => {
      const cpf = await register('CPF');
      const phone = await register('PHONE');
      const email = await register('EMAIL');
      const random = await register('RANDOM');
      for (const reply of [cpf, phone, email, random]) {
        expect(reply.status).toBe(201);
        expect(reply.body).toMatchObject({ status: 'ACTIVE', deletedAt: null });
      }
      expect(cpf.body['value']).toBe(registration.cpf);
      expect(phone.body['value']).toBe(`+55${registration.phone}`);
      expect(email.body['value']).toBe(alice.email);
      expect(random.body['value']).toMatch(UUID_V4);
      const listed = await list();
      expect(listed.status).toBe(200);
      expect((listed.body['items'] as { type: string }[]).map((k) => k.type)).toEqual(['CPF', 'PHONE', 'EMAIL', 'RANDOM']);
      const records = await audits();
      expect(records).toHaveLength(4);
      expect(records.every((r) => r.operation === 'PIX_KEY_CREATE' && r.actorProfile === 'CUSTOMER' && r.workspaceId === alice.workspaceId && r.result === 'CHANGED')).toBe(true);
      expect(records.map((r) => r.resourceId).sort()).toEqual([cpf, phone, email, random].map((r) => r.body['id']).sort());
      const stored = JSON.stringify(records);
      for (const value of [registration.cpf, registration.phone, alice.email, random.body['value'] as string]) {
        expect(stored).not.toContain(value);
      }
    });

    it.each<[string, unknown, unknown[]]>([
      ['tipo desconhecido', { type: 'EVP' }, [{ field: 'type' }]],
      ['tipo ausente', {}, [{ field: 'type' }]],
      ['valor informado pelo cliente', { type: 'EMAIL', value: 'outra.pessoa@example.test' }, []],
      ['conta informada', { type: 'RANDOM', accountId: randomUUID() }, []],
    ])('%s: 400 sem eco nem efeito', async (_label, body, errors) => {
      const reply = await register(undefined, { body });
      problem(reply, 400, 'VALIDATION_ERROR');
      expect(reply.body['errors'] ?? []).toEqual(errors);
      expect(reply.text).not.toContain('outra.pessoa');
      expect(await keys()).toHaveLength(0);
    });

    it('Idempotency-Key ausente ou fora do formato: 400 sem efeito', async () => {
      for (const headers of [{}, { 'idempotency-key': 'curta' }] as Record<string, string>[]) {
        const reply = await me.api('POST', '/pix/keys', { type: 'RANDOM' }, headers);
        problem(reply, 400, 'VALIDATION_ERROR');
        expect(reply.body['errors']).toEqual([{ field: 'Idempotency-Key' }]);
      }
      expect(await keys()).toHaveLength(0);
    });

    it('cliente sem solicitação aprovada (seed, linha de comando): CPF e telefone recusados, e-mail e aleatória aceitos', async () => {
      const { person, browser } = await customer({ seeded: true });
      problem(await register('CPF', { browser }), 422, 'PIX_KEY_DATA_UNAVAILABLE');
      problem(await register('PHONE', { browser }), 422, 'PIX_KEY_DATA_UNAVAILABLE');
      expect((await register('EMAIL', { browser })).body['value']).toBe(person.email);
      expect((await register('RANDOM', { browser })).status).toBe(201);
      expect(await keys(person)).toHaveLength(2);
    });

    it('telefone fixo no cadastro: chave de telefone recusada; CPF aceito', async () => {
      const { person, browser } = await customer({ phone: '1133334444' });
      const reply = await register('PHONE', { browser });
      problem(reply, 422, 'PIX_KEY_DATA_UNAVAILABLE');
      expect(reply.text).not.toContain('33334444');
      expect((await register('CPF', { browser })).status).toBe(201);
      expect(await keys(person)).toHaveLength(1);
    });
  });

  describe('unicidade e limite', () => {
    it('chave já ativa do próprio cliente: 409 sem novo vínculo', async () => {
      expect((await register('EMAIL')).status).toBe(201);
      const again = await register('EMAIL');
      problem(again, 409, 'PIX_KEY_ALREADY_REGISTERED');
      expect(again.text).not.toContain(alice.email);
      expect(await keys()).toHaveLength(1);
      expect(await audits()).toHaveLength(1);
    });

    it('o mesmo CPF em outro workspace é aceito', async () => {
      const other = await customer({ cpf: registration.cpf });
      expect((await register('CPF')).status).toBe(201);
      expect((await register('CPF', { browser: other.browser })).body['value']).toBe(registration.cpf);
    });

    it('cinco chaves ativas somando os tipos; a sexta 422; a exclusão libera a posição', async () => {
      const created: string[] = [];
      for (const type of ['CPF', 'PHONE', 'EMAIL', 'RANDOM', 'RANDOM']) {
        const reply = await register(type);
        expect(reply.status).toBe(201);
        created.push(reply.body['id'] as string);
      }
      problem(await register('RANDOM'), 422, 'PIX_KEY_LIMIT_EXCEEDED');
      expect(await keys()).toHaveLength(5);
      expect((await remove(created[0] ?? '')).status).toBe(200);
      expect((await register('RANDOM')).status).toBe(201);
      problem(await register('CPF'), 422, 'PIX_KEY_LIMIT_EXCEEDED');
      expect((await list()).body['items']).toHaveLength(5);
    });
  });

  describe('idempotência do cadastro', () => {
    it('mesma chave e mesmo corpo: 200 com a chave original, inclusive depois de excluída; outro corpo: 409', async () => {
      const first = await register('RANDOM', { key: 'intencao-aleatoria-01' });
      expect(first.status).toBe(201);
      const again = await register('RANDOM', { key: 'intencao-aleatoria-01' });
      expect(again.status).toBe(200);
      expect(again.body).toEqual(first.body);
      problem(await register('EMAIL', { key: 'intencao-aleatoria-01' }), 409, 'IDEMPOTENCY_CONFLICT');
      await remove(first.body['id'] as string);
      const afterDelete = await register('RANDOM', { key: 'intencao-aleatoria-01' });
      expect(afterDelete.status).toBe(200);
      expect(afterDelete.body).toMatchObject({ id: first.body['id'], status: 'DELETED' });
      expect(await keys()).toHaveLength(1);
      expect((await audits()).map((r) => r.operation)).toEqual(['PIX_KEY_CREATE', 'PIX_KEY_DELETE']);
    });

    it('a mesma chave de idempotência de outro cliente é independente', async () => {
      const other = await customer();
      expect((await register('RANDOM', { key: 'chave-compartilhada-01' })).status).toBe(201);
      expect((await register('RANDOM', { key: 'chave-compartilhada-01', browser: other.browser })).status).toBe(201);
    });
  });

  describe('exclusão e consulta', () => {
    it('exclusão lógica: sai da listagem, consulta por id mostra DELETED, repetir devolve a mesma, um só registro de auditoria', async () => {
      const created = await register('EMAIL');
      const id = created.body['id'] as string;
      const deleted = await remove(id);
      expect(deleted.status).toBe(200);
      expect(deleted.body).toMatchObject({ id, status: 'DELETED', value: alice.email });
      expect(typeof deleted.body['deletedAt']).toBe('string');
      expect((await list()).body['items']).toEqual([]);
      expect((await one(id)).body).toEqual(deleted.body);
      const repeated = await remove(id);
      expect(repeated.status).toBe(200);
      expect(repeated.body).toEqual(deleted.body);
      expect((await audits()).filter((r) => r.operation === 'PIX_KEY_DELETE')).toHaveLength(1);
    });

    it('novo cadastro da mesma chave cria registro novo e preserva o anterior', async () => {
      const first = await register('CPF');
      await remove(first.body['id'] as string);
      const second = await register('CPF');
      expect(second.status).toBe(201);
      expect(second.body['id']).not.toBe(first.body['id']);
      const rows = await keys();
      expect(rows.map((k) => [k.id, k.status, k.value])).toEqual([
        [first.body['id'], 'DELETED', registration.cpf],
        [second.body['id'], 'ACTIVE', registration.cpf],
      ]);
    });

    it('chave de outro cliente, inexistente ou malformada: o mesmo 404, sem efeito', async () => {
      const other = await customer();
      const theirs = await register('EMAIL', { browser: other.browser });
      const id = theirs.body['id'] as string;
      for (const target of [id, randomUUID(), 'nao-e-uuid']) {
        const seen = await one(target);
        problem(seen, 404, 'RESOURCE_NOT_FOUND');
        expect(seen.text).not.toContain(other.person.email);
        problem(await remove(target), 404, 'RESOURCE_NOT_FOUND');
      }
      expect(await h.db.client.pixKey.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'ACTIVE' });
      expect((await list()).body['items']).toEqual([]);
    });

    it('parâmetros de consulta são recusados, em vez de mudar o cliente', async () => {
      const other = await customer();
      for (const query of [`customerId=${other.person.id}`, `workspaceId=${other.person.workspaceId}`]) {
        problem(await me.api('GET', `/pix/keys?${query}`), 400, 'VALIDATION_ERROR');
      }
    });
  });

  describe('estado da conta e da identidade', () => {
    it('conta bloqueada: cadastro recusado; consulta e exclusão funcionam (L8)', async () => {
      const kept = await register('EMAIL');
      const desk = await facilitatorOf(alice);
      const blocked = await desk.api('POST', `/facilitator/workspaces/${alice.workspaceId}/customers/${alice.id}/account/block`, { justification: 'Exercício de bloqueio da conta' });
      expect(blocked.status).toBe(200);
      problem(await register('RANDOM'), 409, 'ACCOUNT_BLOCKED');
      expect((await list()).body['items']).toHaveLength(1);
      expect((await one(kept.body['id'] as string)).status).toBe(200);
      expect((await remove(kept.body['id'] as string)).body['status']).toBe('DELETED');
      expect(await keys()).toHaveLength(1);
    });

    it('identidade desativada não usa nenhuma rota de chave', async () => {
      const created = await register('EMAIL');
      const id = created.body['id'] as string;
      const desk = await facilitatorOf(alice);
      expect((await desk.api('POST', `/facilitator/workspaces/${alice.workspaceId}/customers/${alice.id}/disable`)).status).toBe(200);
      for (const reply of [await list(), await one(id), await remove(id), await register('RANDOM')]) {
        expect([401, 404]).toContain(reply.status);
        expect(reply.text).not.toContain(alice.email);
      }
      expect(await h.db.client.pixKey.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'ACTIVE' });
    });
  });

  describe('facilitador', () => {
    const path = (p: Person) => `/facilitator/workspaces/${p.workspaceId}/customers/${p.id}/pix-keys`;

    it('vinculado: lê as chaves ativas do cliente da turma, somente leitura', async () => {
      const kept = await register('CPF');
      const gone = await register('RANDOM');
      await remove(gone.body['id'] as string);
      const desk = await facilitatorOf(alice);
      const reply = await desk.api('GET', path(alice));
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({ customerId: alice.id, items: [kept.body] });
      problem(await desk.api('GET', `${path(alice)}?status=DELETED`), 400, 'VALIDATION_ERROR');
    });

    it('sem vínculo, cliente de outro workspace ou inexistente: 404; rotas do cliente: 403', async () => {
      await register('EMAIL');
      const other = await customer();
      const outsider = await signedIn(await h.facilitator());
      problem(await outsider.api('GET', path(alice)), 404, 'RESOURCE_NOT_FOUND');
      const desk = await facilitatorOf(alice);
      for (const url of [
        `/facilitator/workspaces/${alice.workspaceId}/customers/${other.person.id}/pix-keys`,
        `/facilitator/workspaces/${alice.workspaceId}/customers/${randomUUID()}/pix-keys`,
        `/facilitator/workspaces/${alice.workspaceId}/customers/nao-e-uuid/pix-keys`,
      ]) {
        const reply = await desk.api('GET', url);
        problem(reply, 404, 'RESOURCE_NOT_FOUND');
        expect(reply.text).not.toContain(other.person.email);
      }
      problem(await desk.api('GET', '/pix/keys'), 403, 'ACCESS_DENIED');
      problem(await register('RANDOM', { browser: desk }), 403, 'ACCESS_DENIED');
      expect(await keys()).toHaveLength(1);
    });

    it('cliente não usa a rota do facilitador; sem sessão: 401', async () => {
      problem(await me.api('GET', path(alice)), 403, 'ACCESS_DENIED');
      problem(await call(server.url, 'GET', '/api/v1/pix/keys'), 401, 'AUTH_SESSION_REQUIRED');
    });
  });

  it('dados pessoais e valores de chave não vão para logs, erros nem auditoria', async () => {
    const spies = (['log', 'error', 'warn', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const out = vi.spyOn(process.stdout, 'write');
    const err = vi.spyOn(process.stderr, 'write');
    const errors: string[] = [];
    let random = '';
    try {
      for (const type of ['CPF', 'PHONE', 'EMAIL', 'RANDOM']) {
        const reply = await register(type);
        if (type === 'RANDOM') {
          random = reply.body['value'] as string;
        }
        errors.push((await register(type)).text);
      }
      errors.push((await register('EMAIL', { body: { type: 'EMAIL', value: alice.email } })).text);
      const written = JSON.stringify([...spies, out, err].flatMap((s) => s.mock.calls));
      const stored = JSON.stringify(await audits());
      for (const value of [registration.cpf, registration.phone, alice.email, random]) {
        expect(written).not.toContain(value);
        expect(stored).not.toContain(value);
        for (const text of errors) {
          expect(text).not.toContain(value);
        }
      }
    } finally {
      [...spies, out, err].forEach((s) => s.mockRestore());
    }
  });
});
