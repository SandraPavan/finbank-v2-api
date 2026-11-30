// Preparação de turma nova a partir de seed: PactumJS-like por HTTP real, PaymentExecution real e PostgreSQL real.
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaReconciliationReader } from '../../../src/reconciliation/adapters/prisma-reconciliation.reader.js';
import { ReconciliationService } from '../../../src/reconciliation/application/reconciliation.service.js';
import { Browser, type Reply, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness, PASSWORD, type Person } from '../authentication/support.js';

interface PreparedCustomer {
  reference: string;
  customerId: string;
  email: string;
  accountId: string;
  initialBalance: string;
  temporaryCredential?: string;
  credentialExpiresAt?: string;
}

const PATH = '/facilitator/workspace-preparations';
const body = (alias: string, extra: Record<string, unknown> = {}) => ({
  seedId: 'turma-basica', seedVersion: 1, alias, modality: 'ISOLATED', customers: 3, initialCredit: '100.00', ...extra,
});
const alias = (prefix = 'prep') => `${prefix}-${randomUUID().slice(0, 8)}`;

describe('preparação de turma nova (PostgreSQL real)', () => {
  let h: AuthHarness;
  let server: { app: NestExpressApplication; url: string };
  let facilitator: Person;
  let desk: Browser;
  let reconciliation: ReconciliationService;

  const customers = (reply: Reply) => reply.body['customers'] as PreparedCustomer[];
  const db = () => h.db.client;

  async function enter(person: Person): Promise<Browser> {
    const browser = new Browser(server.url);
    expect((await browser.login(person, PASSWORD)).status).toBe(200);
    return browser;
  }

  async function workspaceByAlias(value: string): Promise<{ id: string } | null> {
    return db().workspace.findUnique({ where: { alias: value }, select: { id: true } });
  }

  beforeAll(async () => {
    h = await authHarness();
    server = await startApp({ COOKIE_TRANSPORT: 'local-http' });
    reconciliation = new ReconciliationService(new PrismaReconciliationReader(h.app.client));
  });

  beforeEach(async () => {
    facilitator = await h.facilitator();
    desk = await enter(facilitator);
  });

  afterAll(async () => {
    await server?.app.close();
    await h?.close();
  });

  describe('catálogo', () => {
    it('lista turma-basica v1 com parâmetros e o limite do ambiente', async () => {
      const reply = await desk.api('GET', '/facilitator/seed-catalog');
      expect(reply.status).toBe(200);
      expect(reply.body['items']).toEqual([{
        seedId: 'turma-basica', version: 1, description: expect.any(String) as string,
        parameters: { customers: { min: 1, max: 10, default: 3 }, initialCredit: { min: '0.00', max: '1000.00', default: '100.00' } },
        creates: expect.any(Array) as unknown[],
      }]);
    });
  });

  describe('preparação', () => {
    it('cria turma, vínculo, clientes, credenciais, contas e créditos numa transação; relatório sem credenciais', async () => {
      const name = alias();
      const reply = await desk.api('POST', PATH, body(name), { 'x-correlation-id': 'corr-preparacao-1' });
      expect(reply.status).toBe(201);
      const workspaceId = reply.body['workspaceId'] as string;
      expect(reply.body).toMatchObject({ alias: name, modality: 'ISOLATED', seed: { seedId: 'turma-basica', version: 1 }, parameters: { customers: 3, initialCredit: '100.00' } });
      const prepared = customers(reply);
      expect(prepared.map((c) => [c.reference, c.email, c.initialBalance])).toEqual([
        ['customer:ana', 'ana@example.test', '100.00'], ['customer:bruno', 'bruno@example.test', '100.00'], ['customer:carla', 'carla@example.test', '100.00'],
      ]);
      expect(prepared.every((c) => /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){4}$/.test(c.temporaryCredential ?? ''))).toBe(true);

      // Turma ativa, sem configuração educacional (sem defeitos), relógio e política na revisão 0, vínculo do autor.
      const workspace = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId } });
      expect([workspace.status, workspace.modality, workspace.alias]).toEqual(['ACTIVE', 'ISOLATED', name]);
      expect(await db().educationalConfigRevision.count({ where: { workspaceId } })).toBe(0);
      expect(await db().simulationClockRevision.count({ where: { workspaceId } })).toBe(0);
      expect(await db().onboardingPolicyRevision.count({ where: { workspaceId } })).toBe(0);
      expect(await db().workspaceMembership.findMany({ where: { workspaceId }, select: { identityId: true, role: true, status: true } })).toEqual([
        { identityId: facilitator.id, role: 'FACILITATOR', status: 'ACTIVE' },
      ]);
      const list = await desk.api('GET', '/facilitator/workspaces');
      expect((list.body['items'] as { workspaceId: string }[]).map((w) => w.workspaceId)).toContain(workspaceId);

      // Clientes com senha permanente invalidada e uma credencial temporária ativa cada (só hash guardado).
      for (const customer of prepared) {
        const identity = await db().userIdentity.findUniqueOrThrow({ where: { id: customer.customerId } });
        expect([identity.profile, identity.status, identity.workspaceId, identity.email]).toEqual(['CUSTOMER', 'ACTIVE', workspaceId, customer.email]);
        const password = await db().passwordCredential.findUniqueOrThrow({ where: { identityId: customer.customerId } });
        expect(password.invalidatedAt).not.toBeNull();
        const temporary = await db().temporaryCredential.findMany({ where: { identityId: customer.customerId } });
        expect(temporary).toHaveLength(1);
        expect(temporary[0]?.hash).toMatch(/^\$argon2id\$/);
        expect(temporary[0]?.hash).not.toContain(customer.temporaryCredential ?? '');
        expect((await db().account.findUniqueOrThrow({ where: { id: customer.accountId } })).balanceCents).toBe(10_000n);
      }

      // O relatório consultado depois traz os mesmos dados, sem credenciais.
      const report = await desk.api('GET', `${PATH}/${reply.body['preparationId'] as string}`);
      expect(report.status).toBe(200);
      expect(JSON.stringify(report.body)).not.toMatch(/temporaryCredential|credentialExpiresAt/);
      expect(customers(report)).toEqual(prepared.map(({ temporaryCredential: _c, credentialExpiresAt: _e, ...rest }) => rest));
    });

    it('a credencial entra uma vez no login da turma e obriga a trocar a senha', async () => {
      const name = alias();
      const reply = await desk.api('POST', PATH, body(name, { customers: 1 }));
      const [ana] = customers(reply);
      const student = new Browser(server.url);
      const first = await student.login({ alias: name, email: ana?.email ?? '' }, ana?.temporaryCredential ?? '');
      expect(first.status).toBe(200);
      expect(first.body['passwordChangeRequired']).toBe(true);
      const again = new Browser(server.url);
      expect((await again.login({ alias: name, email: ana?.email ?? '' }, ana?.temporaryCredential ?? '')).status).toBe(401);
    });

    it('integridade financeira: saldos, equilíbrio, saldo materializado e reconciliação', async () => {
      const reply = await desk.api('POST', PATH, body(alias(), { customers: 4, initialCredit: '150.07' }));
      const workspaceId = reply.body['workspaceId'] as string;
      const operations = await db().paymentOperation.findMany({ where: { workspaceId } });
      expect(operations.map((o) => [o.type, o.amountCents])).toEqual(Array.from({ length: 4 }, () => ['EDUCATIONAL_CREDIT', 15_007n]));
      const unbalanced = await db().$queryRaw<unknown[]>`
        SELECT operation_id FROM ledger_entry WHERE workspace_id = ${workspaceId}::uuid GROUP BY operation_id HAVING sum(amount_cents) <> 0`;
      expect(unbalanced).toEqual([]);
      const mismatched = await db().$queryRaw<unknown[]>`
        SELECT a.id FROM account a LEFT JOIN (SELECT account_id, sum(amount_cents) s FROM ledger_entry GROUP BY account_id) e ON e.account_id = a.id
         WHERE a.workspace_id = ${workspaceId}::uuid AND a.balance_cents <> coalesce(e.s, 0)`;
      expect(mismatched).toEqual([]);
      const credits = await db().educationalCredit.findMany({ where: { workspaceId } });
      expect(credits.map((c) => [c.amountCents, c.createdBy, c.justification])).toEqual(
        Array.from({ length: 4 }, () => [15_007n, facilitator.id, 'Crédito inicial da preparação turma-basica v1']),
      );
      const report = await reconciliation.reconcile(workspaceId);
      expect(report.consistent).toBe(true);
    });

    it('limite do seed: dez clientes com o crédito máximo por crédito', async () => {
      const reply = await desk.api('POST', PATH, body(alias(), { customers: 10, initialCredit: '1000.00' }));
      expect(reply.status).toBe(201);
      expect(customers(reply).map((c) => c.reference)).toHaveLength(10);
      expect(new Set(customers(reply).map((c) => c.temporaryCredential)).size).toBe(10);
      expect(await db().paymentOperation.count({ where: { workspaceId: reply.body['workspaceId'] as string } })).toBe(10);
    });

    it('crédito R$ 0,00: contas com saldo zero e nenhuma operação', async () => {
      const reply = await desk.api('POST', PATH, body(alias(), { customers: 2, initialCredit: '0.00' }));
      expect(reply.status).toBe(201);
      const workspaceId = reply.body['workspaceId'] as string;
      expect(await db().paymentOperation.count({ where: { workspaceId } })).toBe(0);
      expect(customers(reply).map((c) => c.initialBalance)).toEqual(['0.00', '0.00']);
      expect(await db().workspacePreparationItem.findMany({ where: { workspaceId }, select: { operationId: true } })).toEqual([{ operationId: null }, { operationId: null }]);
    });

    it('determinismo: duas preparações iguais produzem o mesmo estado lógico com identificadores próprios', async () => {
      const shape = async (reply: Reply) => {
        const workspaceId = reply.body['workspaceId'] as string;
        const accounts = await db().account.findMany({ where: { workspaceId, kind: 'STANDARD' }, select: { id: true, balanceCents: true } });
        const balances = new Map(accounts.map((a) => [a.id, a.balanceCents]));
        return customers(reply).map((c) => [c.reference, c.email, balances.get(c.accountId)]);
      };
      const one = await desk.api('POST', PATH, body(alias(), { customers: 5 }));
      const two = await desk.api('POST', PATH, body(alias(), { customers: 5 }));
      expect(await shape(two)).toEqual(await shape(one));
      const ids = (reply: Reply) => customers(reply).flatMap((c) => [c.customerId, c.accountId]);
      expect(ids(one).filter((id) => ids(two).includes(id))).toEqual([]);
    });

    it('registro e auditoria com o facilitador como ator, sem e-mails nem credenciais', async () => {
      const reply = await desk.api('POST', PATH, body(alias(), { customers: 2 }), { 'x-correlation-id': 'corr-auditoria-prep' });
      const workspaceId = reply.body['workspaceId'] as string;
      const record = await db().workspacePreparation.findUniqueOrThrow({ where: { workspaceId } });
      expect(record).toMatchObject({ seedId: 'turma-basica', seedVersion: 1, customers: 2, initialCreditCents: 10_000n, createdBy: facilitator.id, correlationId: 'corr-auditoria-prep' });
      const audit = await db().$queryRaw<{ operation: string; row: string }[]>`
        SELECT operation, row_to_json(a)::text AS "row" FROM audit_record a WHERE workspace_id = ${workspaceId}::uuid ORDER BY occurred_at, operation`;
      expect(audit.map((a) => a.operation).sort()).toEqual(['CUSTOMER_CREATE', 'CUSTOMER_CREATE', 'EDUCATIONAL_CREDIT', 'EDUCATIONAL_CREDIT', 'MEMBERSHIP_GRANT', 'WORKSPACE_CREATE']);
      const secrets = customers(reply).flatMap((c) => [c.email, c.temporaryCredential ?? '']);
      for (const row of [...audit.map((a) => a.row), JSON.stringify(record, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))]) {
        for (const secret of secrets) {
          expect(row).not.toContain(secret);
        }
      }
      expect(audit.every((a) => a.row.includes(facilitator.id) && a.row.includes('corr-auditoria-prep'))).toBe(true);
    });
  });

  describe('recusas antes de criar qualquer coisa', () => {
    it.each<[string, Record<string, unknown>, number, string, string[] | undefined]>([
      ['seed desconhecido', { seedId: 'outro' }, 400, 'VALIDATION_ERROR', ['seedId']],
      ['versão desconhecida', { seedVersion: 2 }, 400, 'VALIDATION_ERROR', ['seedVersion']],
      ['onze clientes', { customers: 11 }, 400, 'VALIDATION_ERROR', ['customers']],
      ['clientes como texto', { customers: '3' }, 400, 'VALIDATION_ERROR', ['customers']],
      ['crédito mal formado', { initialCredit: '10' }, 400, 'VALIDATION_ERROR', ['initialCredit']],
      ['modalidade', { modality: 'OUTRA' }, 400, 'VALIDATION_ERROR', ['modality']],
      ['alias inválido', { alias: 'Turma Nova' }, 400, 'VALIDATION_ERROR', ['alias']],
      ['campo desconhecido', { workspaceId: randomUUID() }, 400, 'VALIDATION_ERROR', undefined],
      ['crédito acima do limite', { initialCredit: '1000.01' }, 422, 'CREDIT_LIMIT_EXCEEDED', ['initialCredit']],
    ])('%s', async (_label, change, status, code, fields) => {
      const name = alias('recusa');
      const before = await db().paymentOperation.count();
      const reply = await desk.api('POST', PATH, { ...body(name), ...change });
      expect([reply.status, reply.body['code']]).toEqual([status, code]);
      const errors = (reply.body['errors'] as { field: string }[] | undefined)?.map((e) => e.field);
      expect(errors).toEqual(fields);
      expect(JSON.stringify(reply.body)).not.toMatch(/Turma Nova|1000\.01|recusa-/);
      expect(await workspaceByAlias(name)).toBeNull();
      expect(await db().paymentOperation.count()).toBe(before);
    });

    it('alias já usado: 409 sem criar nada', async () => {
      const name = alias();
      expect((await desk.api('POST', PATH, body(name))).status).toBe(201);
      const identities = await db().userIdentity.count();
      const reply = await desk.api('POST', PATH, body(name));
      expect([reply.status, reply.body['code']]).toEqual([409, 'WORKSPACE_ALIAS_TAKEN']);
      expect(await db().userIdentity.count()).toBe(identities);
    });
  });

  describe('tudo ou nada', () => {
    const TABLES = ['user_identity', 'temporary_credential', 'customer_account', 'payment_operation', 'educational_credit', 'audit_record', 'workspace_preparation', 'workspace_preparation_item'];

    it.each(TABLES)('falha ao gravar em %s desfaz tudo', async (table) => {
      const name = alias('falha');
      const counts = async () => Promise.all([db().workspace.count(), db().userIdentity.count(), db().account.count(), db().paymentOperation.count(), db().workspaceMembership.count(), db().auditRecord.count()]);
      const before = await counts();
      await db().$executeRawUnsafe(`CREATE OR REPLACE FUNCTION "test_fail_insert"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'falha injetada'; END; $$`);
      await db().$executeRawUnsafe(`CREATE TRIGGER "test_fail_insert" BEFORE INSERT ON "${table}" FOR EACH ROW EXECUTE FUNCTION "test_fail_insert"()`);
      try {
        // Falha de banco tipada e sanitizada (mesmo mapeamento das demais rotas): 503, sem detalhe.
        const reply = await desk.api('POST', PATH, body(name, { customers: 2 }));
        expect([reply.status, reply.body['code']]).toEqual([503, 'TEMPORARY_UNAVAILABLE']);
        expect(JSON.stringify(reply.body)).not.toMatch(/example\.test|falha injetada|falha-/);
      } finally {
        await db().$executeRawUnsafe(`DROP TRIGGER "test_fail_insert" ON "${table}"`);
        await db().$executeRawUnsafe(`DROP FUNCTION "test_fail_insert"()`);
      }
      expect(await workspaceByAlias(name)).toBeNull();
      expect(await counts()).toEqual(before);
    });

    it('dez preparações simultâneas com o mesmo alias criam uma turma', async () => {
      const name = alias('disputa');
      const replies = await Promise.all(Array.from({ length: 10 }, () => desk.api('POST', PATH, body(name, { customers: 1 }))));
      expect(replies.map((r) => r.status).sort()).toEqual([201, ...Array.from({ length: 9 }, () => 409)]);
      const workspace = await workspaceByAlias(name);
      expect(await db().userIdentity.count({ where: { workspaceId: workspace?.id ?? '' } })).toBe(1);
    });
  });

  describe('acesso', () => {
    it('sem sessão 401; cliente 403; sem CSRF 403', async () => {
      const anonymous = new Browser(server.url);
      expect((await anonymous.api('GET', '/facilitator/seed-catalog')).status).toBe(401);
      const customer = await h.customer();
      const browser = await enter(customer);
      for (const [method, path] of [['GET', '/facilitator/seed-catalog'], ['POST', PATH]] as const) {
        expect((await browser.api(method, path, method === 'POST' ? body(alias()) : undefined)).status, path).toBe(403);
      }
      const name = alias();
      const reply = await desk.api('POST', PATH, body(name), { 'x-csrf-token': 'X'.repeat(43) });
      expect([reply.status, reply.body['code']]).toEqual([403, 'CSRF_VALIDATION_FAILED']);
      expect(await workspaceByAlias(name)).toBeNull();
    });

    it('relatório só para o autor com vínculo ativo; os demais 404', async () => {
      const reply = await desk.api('POST', PATH, body(alias(), { customers: 1 }));
      const id = reply.body['preparationId'] as string;
      const workspaceId = reply.body['workspaceId'] as string;
      const other = await enter(await h.facilitator());
      expect((await other.api('GET', `${PATH}/${id}`)).status).toBe(404);
      // Outro facilitador vinculado à turma também não vê o relatório de quem preparou.
      const colleague = await h.facilitator();
      await db().workspaceMembership.create({ data: { workspaceId, identityId: colleague.id, role: 'FACILITATOR', status: 'ACTIVE' } });
      expect((await (await enter(colleague)).api('GET', `${PATH}/${id}`)).status).toBe(404);
      for (const path of [`${PATH}/${randomUUID()}`, `${PATH}/nao-e-uuid`]) {
        expect((await desk.api('GET', path)).status, path).toBe(404);
      }
      await db().workspaceMembership.update({ where: { workspaceId_identityId: { workspaceId, identityId: facilitator.id } }, data: { status: 'REVOKED' } });
      expect((await desk.api('GET', `${PATH}/${id}`)).status).toBe(404);
    });

    it('a função de turma recusa identidade que não é facilitador ativo, mesmo chamada diretamente pela execução', async () => {
      const customer = await h.customer();
      const disabled = await h.facilitator();
      await db().userIdentity.update({ where: { id: disabled.id }, data: { status: 'DISABLED' } });
      for (const id of [customer.id, disabled.id, randomUUID()]) {
        await expect(h.app.client.$queryRaw`SELECT "create_prepared_workspace"(${alias('direta')}, 'ISOLATED'::"workspace_modality", ${id}::uuid)`).rejects.toMatchObject({
          meta: expect.objectContaining({}) as object,
        });
      }
      const denied = await h.app.client.$queryRaw`SELECT "create_prepared_workspace"(${alias('direta')}, 'ISOLATED'::"workspace_modality", ${customer.id}::uuid)`.then(
        () => null,
        (error: unknown) => String(error),
      );
      expect(denied).toMatch(/42501|preparação só por facilitador ativo/);
      // A execução não insere turma nem vínculo diretamente.
      await expect(h.app.client.$executeRaw`INSERT INTO "workspace" ("alias") VALUES (${alias('direta')})`).rejects.toThrow();
      await expect(h.app.client.$executeRaw`INSERT INTO "workspace_membership" ("workspace_id", "identity_id", "role", "status") SELECT id, ${facilitator.id}::uuid, 'FACILITATOR', 'ACTIVE' FROM "workspace" LIMIT 1`).rejects.toThrow();
    });
  });
});
