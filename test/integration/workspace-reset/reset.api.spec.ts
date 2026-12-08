// Reiniciar turma (DEV-075) por HTTP real, PaymentExecution real e PostgreSQL real: turma nova com o mesmo código e a
// massa do seed, a anterior arquivada e preservada, atomicidade, concorrência, idempotência, sessões, só leitura da
// anterior (rotas e worker; avisos já confirmados ainda entregues), bloqueios, isolamento e privilégios do usuário de execução.
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaOutboxDeliveryStore } from '../../../src/notifications/adapters/prisma-outbox-delivery.store.js';
import { OutboxDeliveryService } from '../../../src/notifications/application/outbox-delivery.service.js';
import { PrismaPixAutomaticExecutor } from '../../../src/pix-automatic/adapters/prisma-pix-automatic-execution.store.js';
import { PrismaPixAutomaticProcessingStore } from '../../../src/pix-automatic/adapters/prisma-pix-automatic-processing.store.js';
import { PixAutomaticProcessingService } from '../../../src/pix-automatic/application/pix-automatic-processing.service.js';
import { PrismaReconciliationReader } from '../../../src/reconciliation/adapters/prisma-reconciliation.reader.js';
import { ReconciliationService } from '../../../src/reconciliation/application/reconciliation.service.js';
import { Browser, type Reply, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness, PASSWORD, type Person } from '../authentication/support.js';
import { authorizationKit, formattedCpf, problem } from '../pix-automatic/support.js';

interface Customer {
  reference: string;
  customerId: string;
  email: string;
  accountId: string;
  initialBalance: string;
  temporaryCredential?: string;
  credentialExpiresAt?: string;
}

interface Prepared {
  workspaceId: string;
  alias: string;
  preparationId: string;
  customers: Customer[];
}

const resetPath = (workspaceId: string) => `/facilitator/workspaces/${workspaceId}/reset`;
const newKey = () => `reset-${randomUUID()}`;
const aliasOf = (prefix = 'reset') => `${prefix}-${randomUUID().slice(0, 8)}`;
const body = (confirmAlias: string, extra: Record<string, unknown> = {}) => ({ confirmAlias, customers: 3, initialCredit: '100.00', ...extra });

describe('reiniciar turma (PostgreSQL real)', () => {
  let h: AuthHarness;
  let server: { app: NestExpressApplication; url: string };
  let kit: ReturnType<typeof authorizationKit>;
  let reconciliation: ReconciliationService;

  const db = () => h.db.client;
  const customersOf = (reply: Reply) => (reply.body['workspace'] as { customers: Customer[] }).customers;
  const newWorkspaceOf = (reply: Reply) => (reply.body['workspace'] as { workspaceId: string }).workspaceId;

  async function enter(person: Person): Promise<Browser> {
    const browser = new Browser(server.url);
    expect((await browser.login(person, PASSWORD)).status).toBe(200);
    return browser;
  }

  async function prepare(desk: Browser, customers = 2, initialCredit = '50.00'): Promise<Prepared> {
    const alias = aliasOf();
    const reply = await desk.api('POST', '/facilitator/workspace-preparations', {
      seedId: 'turma-basica', seedVersion: 1, alias, modality: 'ISOLATED', customers, initialCredit,
    });
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    return { workspaceId: reply.body['workspaceId'] as string, alias, preparationId: reply.body['preparationId'] as string, customers: reply.body['customers'] as Customer[] };
  }

  async function facilitatorDesk(): Promise<{ person: Person; desk: Browser }> {
    const person = await h.facilitator();
    return { person, desk: await enter(person) };
  }

  const reset = (desk: Browser, workspaceId: string, json: unknown, key = newKey(), headers: Record<string, string> = {}) =>
    desk.api('POST', resetPath(workspaceId), json, { 'idempotency-key': key, ...headers });

  /** Linhas por tabela com `workspace_id` daquela turma: qualquer escrita aparece aqui. */
  async function footprint(workspaceId: string): Promise<Record<string, number>> {
    const tables = await db().$queryRaw<{ table: string }[]>`
      SELECT c.table_name AS "table" FROM information_schema.columns c
        JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
       WHERE c.table_schema = 'public' AND c.column_name = 'workspace_id' ORDER BY 1`;
    const counts: Record<string, number> = {};
    for (const { table } of tables) {
      const [row] = await db().$queryRawUnsafe<{ total: number }[]>(`SELECT count(*)::int AS "total" FROM "${table}" WHERE "workspace_id" = $1::uuid`, workspaceId);
      counts[table] = row?.total ?? -1;
    }
    const [workspace] = await db().$queryRaw<{ row: string }[]>`SELECT row_to_json(w)::text AS "row" FROM "workspace" w WHERE "id" = ${workspaceId}::uuid`;
    counts[`workspace:${workspace?.row ?? ''}`] = 1;
    const [accounts] = await db().$queryRaw<{ row: string }[]>`
      SELECT coalesce(string_agg("id"::text || ':' || "status"::text || ':' || "balance_cents"::text, ',' ORDER BY "id"), '') AS "row" FROM "account" WHERE "workspace_id" = ${workspaceId}::uuid`;
    counts[`accounts:${accounts?.row ?? ''}`] = 1;
    return counts;
  }

  async function expectBalanced(workspaceId: string): Promise<void> {
    const unbalanced = await db().$queryRaw<unknown[]>`
      SELECT operation_id FROM ledger_entry WHERE workspace_id = ${workspaceId}::uuid GROUP BY operation_id HAVING sum(amount_cents) <> 0`;
    expect(unbalanced).toEqual([]);
    expect((await reconciliation.reconcile(workspaceId)).consistent).toBe(true);
  }

  beforeAll(async () => {
    h = await authHarness();
    server = await startApp({ COOKIE_TRANSPORT: 'local-http' });
    kit = authorizationKit(h, () => server);
    reconciliation = new ReconciliationService(new PrismaReconciliationReader(h.app.client));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await server?.app.close();
    await h?.close();
  });

  describe('reinício (AC-01, AC-05, AC-07)', () => {
    it('turma nova com o código, a massa, os créditos e as credenciais; a anterior arquivada, preservada e referenciada', async () => {
      const { person: facilitator, desk } = await facilitatorDesk();
      const old = await prepare(desk, 2);
      // Colega com vínculo ativo é copiado; vínculo revogado não.
      const colleague = await h.facilitator();
      const former = await h.facilitator();
      await db().workspaceMembership.createMany({ data: [
        { workspaceId: old.workspaceId, identityId: colleague.id, role: 'FACILITATOR', status: 'ACTIVE' },
        { workspaceId: old.workspaceId, identityId: former.id, role: 'FACILITATOR', status: 'REVOKED' },
      ] });
      const colleagueDesk = await enter(colleague);
      // Ana entra com a credencial (sessão aberta); Bruno nunca entrou (credencial temporária pendente).
      const [ana, bruno] = old.customers;
      const student = new Browser(server.url);
      expect((await student.login({ alias: old.alias, email: ana?.email ?? '' }, ana?.temporaryCredential ?? '')).status).toBe(200);
      expect(await h.activeCount(ana?.customerId ?? '')).toBe(1);
      expect((await desk.api('POST', `/facilitator/workspaces/${old.workspaceId}/enrollment-code`)).status).toBe(200);
      const ledgerBefore = { operations: await db().paymentOperation.count({ where: { workspaceId: old.workspaceId } }), entries: await db().ledgerEntry.count({ where: { workspaceId: old.workspaceId } }) };

      const reply = await reset(desk, old.workspaceId, body(old.alias, { customers: 3, initialCredit: '150.07' }), newKey(), { 'x-correlation-id': 'corr-reinicio-01' });
      expect(reply.status, JSON.stringify(reply.body)).toBe(201);
      const workspaceId = newWorkspaceOf(reply);
      expect(reply.body).toMatchObject({
        previousWorkspace: { workspaceId: old.workspaceId, archivedAlias: old.alias },
        workspace: { alias: old.alias, modality: 'ISOLATED', seed: { seedId: 'turma-basica', version: 1 }, parameters: { customers: 3, initialCredit: '150.07' } },
      });
      const fresh = customersOf(reply);
      expect(fresh.map((c) => [c.reference, c.email, c.initialBalance])).toEqual([
        ['customer:ana', 'ana@example.test', '150.07'], ['customer:bruno', 'bruno@example.test', '150.07'], ['customer:carla', 'carla@example.test', '150.07'],
      ]);
      expect(fresh.every((c) => /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){4}$/.test(c.temporaryCredential ?? ''))).toBe(true);
      expect(fresh.map((c) => c.customerId).filter((id) => old.customers.some((o) => o.customerId === id))).toEqual([]);

      // Estado das duas turmas e ligação.
      const previous = await db().workspace.findUniqueOrThrow({ where: { id: old.workspaceId } });
      expect([previous.status, previous.alias, previous.archivedAlias, previous.archivedAt === null]).toEqual(['ARCHIVED', null, old.alias, false]);
      const current = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId } });
      expect([current.status, current.alias, current.archivedAlias, current.archivedAt, current.previousWorkspaceId, current.modality]).toEqual(['ACTIVE', old.alias, null, null, old.workspaceId, 'ISOLATED']);
      const record = await db().workspaceReset.findUniqueOrThrow({ where: { oldWorkspaceId: old.workspaceId } });
      expect(record).toMatchObject({ newWorkspaceId: workspaceId, createdBy: facilitator.id, correlationId: 'corr-reinicio-01', id: reply.body['resetId'] });

      // Vínculos: ativos copiados, nas duas turmas; o revogado fica de fora.
      const members = await db().workspaceMembership.findMany({ where: { workspaceId }, select: { identityId: true, role: true, status: true } });
      expect(members.sort((a, b) => a.identityId.localeCompare(b.identityId))).toEqual(
        [facilitator.id, colleague.id].sort().map((identityId) => ({ identityId, role: 'FACILITATOR', status: 'ACTIVE' })),
      );
      expect(await db().workspaceMembership.count({ where: { workspaceId: old.workspaceId, status: 'ACTIVE' } })).toBe(2);

      // Sessões: cliente da anterior perde a sessão; credencial pendente revogada; facilitadores seguem.
      expect(await h.activeCount(ana?.customerId ?? '')).toBe(0);
      expect((await student.send('GET', '/me')).status).toBe(401);
      expect((await db().temporaryCredential.findFirstOrThrow({ where: { identityId: bruno?.customerId ?? '' } })).revokedAt).not.toBeNull();
      expect(await h.activeCount(facilitator.id)).toBeGreaterThan(0);
      for (const browser of [desk, colleagueDesk]) {
        const list = await browser.api('GET', '/facilitator/workspaces');
        expect(list.status).toBe(200);
        const items = list.body['items'] as { workspaceId: string; alias: string | null; archivedAlias: string | null; previousWorkspaceId: string | null; status: string }[];
        expect(items.find((w) => w.workspaceId === old.workspaceId)).toMatchObject({ status: 'ARCHIVED', alias: null, archivedAlias: old.alias, previousWorkspaceId: null });
        expect(items.find((w) => w.workspaceId === workspaceId)).toMatchObject({ status: 'ACTIVE', alias: old.alias, archivedAlias: null, previousWorkspaceId: old.workspaceId });
      }

      // Código de inscrição da anterior revogado; a nova sem código, sem configuração, relógio ou política gravados.
      const code = await db().workspaceEnrollmentCode.findFirstOrThrow({ where: { workspaceId: old.workspaceId }, orderBy: { revision: 'desc' } });
      expect([code.revision, code.codeHash]).toEqual([2, null]);
      for (const count of [
        db().workspaceEnrollmentCode.count({ where: { workspaceId } }), db().educationalConfigRevision.count({ where: { workspaceId } }),
        db().simulationClockRevision.count({ where: { workspaceId } }), db().onboardingPolicyRevision.count({ where: { workspaceId } }),
        db().integrityHold.count({ where: { workspaceId } }),
      ]) {
        expect(await count).toBe(0);
      }

      // Ledger: anterior intacto e equilibrado; nova com os créditos pelo PaymentExecution.
      expect({ operations: await db().paymentOperation.count({ where: { workspaceId: old.workspaceId } }), entries: await db().ledgerEntry.count({ where: { workspaceId: old.workspaceId } }) }).toEqual(ledgerBefore);
      await expectBalanced(old.workspaceId);
      const operations = await db().paymentOperation.findMany({ where: { workspaceId } });
      expect(operations.map((o) => [o.type, o.amountCents])).toEqual(Array.from({ length: 3 }, () => ['EDUCATIONAL_CREDIT', 15_007n]));
      await expectBalanced(workspaceId);

      // Auditoria nas duas, com o autor e a correlação, sem e-mails nem credenciais.
      const audit = (id: string) => db().$queryRaw<{ operation: string; row: string }[]>`
        SELECT operation, row_to_json(a)::text AS "row" FROM audit_record a WHERE workspace_id = ${id}::uuid AND correlation_id = 'corr-reinicio-01'`;
      expect((await audit(old.workspaceId)).map((a) => a.operation).sort()).toEqual(['ENROLLMENT_CODE_REVOKE', 'WORKSPACE_RESET']);
      const created = await audit(workspaceId);
      expect(created.map((a) => a.operation).sort()).toEqual([
        'CUSTOMER_CREATE', 'CUSTOMER_CREATE', 'CUSTOMER_CREATE', 'EDUCATIONAL_CREDIT', 'EDUCATIONAL_CREDIT', 'EDUCATIONAL_CREDIT',
        'MEMBERSHIP_GRANT', 'MEMBERSHIP_GRANT', 'WORKSPACE_CREATE', 'WORKSPACE_RESET',
      ]);
      const secrets = fresh.flatMap((c) => [c.email, c.temporaryCredential ?? '']);
      for (const row of [...created, ...(await audit(old.workspaceId))].map((a) => a.row)) {
        expect(row).toContain(facilitator.id);
        for (const secret of secrets) {
          expect(row).not.toContain(secret);
        }
      }

      // A turma nova funciona: a credencial entra pelo código, e o relatório da preparação serve para ela.
      const newcomer = new Browser(server.url);
      const first = await newcomer.login({ alias: old.alias, email: fresh[0]?.email ?? '' }, fresh[0]?.temporaryCredential ?? '');
      expect([first.status, first.body['passwordChangeRequired']]).toEqual([200, true]);
      const report = await desk.api('GET', `/facilitator/workspace-preparations/${(reply.body['workspace'] as { preparationId: string }).preparationId}`);
      expect(report.status).toBe(200);
      expect(JSON.stringify(report.body)).not.toMatch(/temporaryCredential|credentialExpiresAt/);
    });

    it('a turma nova pode ser reiniciada de novo, formando uma cadeia', async () => {
      const { desk } = await facilitatorDesk();
      const first = await prepare(desk, 1);
      const second = await reset(desk, first.workspaceId, body(first.alias, { customers: 1 }));
      const third = await reset(desk, newWorkspaceOf(second), body(first.alias, { customers: 1, initialCredit: '0.00' }));
      expect([second.status, third.status]).toEqual([201, 201]);
      const last = await db().workspace.findUniqueOrThrow({ where: { id: newWorkspaceOf(third) } });
      expect([last.alias, last.previousWorkspaceId]).toEqual([first.alias, newWorkspaceOf(second)]);
      expect(await db().paymentOperation.count({ where: { workspaceId: last.id } })).toBe(0);
    });
  });

  describe('recusas sem efeito (AC-04, P11)', () => {
    it.each<[string, (alias: string) => unknown, number, string, string[] | undefined]>([
      ['confirmação diferente', () => body('outro-codigo'), 422, 'CONFIRMATION_MISMATCH', ['confirmAlias']],
      ['confirmação malformada', () => body('Outro Codigo'), 400, 'VALIDATION_ERROR', ['confirmAlias']],
      ['onze clientes', (alias) => body(alias, { customers: 11 }), 400, 'VALIDATION_ERROR', ['customers']],
      ['crédito mal formado', (alias) => body(alias, { initialCredit: '10' }), 400, 'VALIDATION_ERROR', ['initialCredit']],
      ['campo desconhecido', (alias) => ({ ...body(alias), workspaceId: randomUUID() }), 400, 'VALIDATION_ERROR', undefined],
      ['crédito acima do limite', (alias) => body(alias, { initialCredit: '1000.01' }), 422, 'CREDIT_LIMIT_EXCEEDED', ['initialCredit']],
    ])('%s', async (_label, make, status, code, fields) => {
      const { desk } = await facilitatorDesk();
      const old = await prepare(desk, 1);
      const before = await footprint(old.workspaceId);
      const reply = await reset(desk, old.workspaceId, make(old.alias));
      expect([reply.status, reply.body['code']]).toEqual([status, code]);
      expect((reply.body['errors'] as { field: string }[] | undefined)?.map((e) => e.field)).toEqual(fields);
      expect(JSON.stringify(reply.body)).not.toContain(old.alias);
      expect(JSON.stringify(reply.body)).not.toMatch(/outro-codigo|Outro Codigo|1000\.01|example\.test/);
      expect(await footprint(old.workspaceId)).toEqual(before);
      expect(await db().workspace.count({ where: { previousWorkspaceId: old.workspaceId } })).toBe(0);
    });

    it('sem chave de idempotência ou com chave malformada: 400 sem efeito', async () => {
      const { desk } = await facilitatorDesk();
      const old = await prepare(desk, 1);
      for (const headers of [{}, { 'idempotency-key': 'curta' }] as Record<string, string>[]) {
        const reply = await desk.api('POST', resetPath(old.workspaceId), body(old.alias), headers);
        expect([reply.status, reply.body['code']]).toEqual([400, 'VALIDATION_ERROR']);
      }
      expect((await db().workspace.findUniqueOrThrow({ where: { id: old.workspaceId } })).status).toBe('ACTIVE');
    });

    it('idempotência: mesma chave e conteúdo devolvem o resultado gravado sem credenciais; outro conteúdo é conflito; outra chave, arquivada', async () => {
      const { desk } = await facilitatorDesk();
      const old = await prepare(desk, 1);
      const key = newKey();
      const done = await reset(desk, old.workspaceId, body(old.alias, { customers: 2 }), key);
      expect(done.status).toBe(201);
      const replay = await reset(desk, old.workspaceId, { initialCredit: '100.00', customers: 2, confirmAlias: old.alias }, key);
      expect(replay.status).toBe(200);
      expect(JSON.stringify(replay.body)).not.toMatch(/temporaryCredential|credentialExpiresAt/);
      const strip = (customers: Customer[]) => customers.map(({ temporaryCredential: _t, credentialExpiresAt: _e, ...rest }) => rest);
      expect({ ...replay.body, workspace: { ...(replay.body['workspace'] as object), customers: strip(customersOf(replay)) } })
        .toEqual({ ...done.body, workspace: { ...(done.body['workspace'] as object), customers: strip(customersOf(done)) } });
      problem(await reset(desk, old.workspaceId, body(old.alias, { customers: 3 }), key), 409, 'IDEMPOTENCY_CONFLICT');
      problem(await reset(desk, old.workspaceId, body(old.alias, { customers: 2 })), 409, 'WORKSPACE_ARCHIVED');
      // A mesma chave por outro facilitador vinculado não repete o resultado de quem reiniciou.
      const colleague = await h.facilitator();
      await db().workspaceMembership.create({ data: { workspaceId: old.workspaceId, identityId: colleague.id, role: 'FACILITATOR', status: 'ACTIVE' } });
      problem(await reset(await enter(colleague), old.workspaceId, body(old.alias, { customers: 2 }), key), 409, 'WORKSPACE_ARCHIVED');
      expect(await db().workspace.count({ where: { previousWorkspaceId: old.workspaceId } })).toBe(1);
      expect(await db().userIdentity.count({ where: { workspaceId: newWorkspaceOf(done) } })).toBe(2);
    });
  });

  describe('tudo ou nada (AC-02)', () => {
    const TABLES = ['workspace_enrollment_code', 'workspace_membership', 'workspace_reset', 'user_identity', 'payment_operation', 'audit_record', 'workspace_preparation_item'];

    it.each(TABLES)('falha ao gravar em %s desfaz tudo, inclusive o arquivamento e a revogação das sessões', async (table) => {
      const { desk } = await facilitatorDesk();
      const old = await prepare(desk, 2);
      const [ana] = old.customers;
      const student = new Browser(server.url);
      expect((await student.login({ alias: old.alias, email: ana?.email ?? '' }, ana?.temporaryCredential ?? '')).status).toBe(200);
      expect((await desk.api('POST', `/facilitator/workspaces/${old.workspaceId}/enrollment-code`)).status).toBe(200);
      const counts = async () => Promise.all([db().workspace.count(), db().userIdentity.count(), db().account.count(), db().paymentOperation.count(), db().workspaceMembership.count(), db().auditRecord.count(), db().workspaceReset.count()]);
      const before = { counts: await counts(), old: await footprint(old.workspaceId) };
      await db().$executeRawUnsafe(`CREATE OR REPLACE FUNCTION "test_fail_insert"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'falha injetada'; END; $$`);
      await db().$executeRawUnsafe(`CREATE TRIGGER "test_fail_insert" BEFORE INSERT ON "${table}" FOR EACH ROW EXECUTE FUNCTION "test_fail_insert"()`);
      try {
        const reply = await reset(desk, old.workspaceId, body(old.alias, { customers: 2 }));
        expect([reply.status, reply.body['code']]).toEqual([503, 'TEMPORARY_UNAVAILABLE']);
        expect(JSON.stringify(reply.body)).not.toMatch(/example\.test|falha injetada|reset-/);
      } finally {
        await db().$executeRawUnsafe(`DROP TRIGGER "test_fail_insert" ON "${table}"`);
        await db().$executeRawUnsafe(`DROP FUNCTION "test_fail_insert"()`);
      }
      expect(await counts()).toEqual(before.counts);
      expect(await footprint(old.workspaceId)).toEqual(before.old);
      expect(await h.activeCount(ana?.customerId ?? '')).toBe(1);
      const workspace = await db().workspace.findUniqueOrThrow({ where: { id: old.workspaceId } });
      expect([workspace.status, workspace.alias, workspace.archivedAlias, workspace.archivedAt]).toEqual(['ACTIVE', old.alias, null, null]);
      // Depois da falha, o reinício funciona.
      expect((await reset(desk, old.workspaceId, body(old.alias, { customers: 2 }))).status).toBe(201);
    });
  });

  describe('concorrência (AC-03)', () => {
    it('dez rodadas de dois reinícios simultâneos: uma turma nova e uma recusa por rodada', async () => {
      const { desk } = await facilitatorDesk();
      for (let round = 0; round < 10; round += 1) {
        const old = await prepare(desk, 1);
        const replies = await Promise.all([reset(desk, old.workspaceId, body(old.alias, { customers: 1 })), reset(desk, old.workspaceId, body(old.alias, { customers: 1 }))]);
        expect(replies.map((r) => [r.status, r.body['code']]).sort(), `rodada ${round}`).toEqual([[201, undefined], [409, 'WORKSPACE_ARCHIVED']]);
        expect(await db().workspace.count({ where: { previousWorkspaceId: old.workspaceId } })).toBe(1);
        expect(await db().workspace.count({ where: { alias: old.alias } })).toBe(1);
      }
    });

    it('a mesma chave em paralelo: um reinício e uma repetição', async () => {
      const { desk } = await facilitatorDesk();
      const old = await prepare(desk, 1);
      const key = newKey();
      const replies = await Promise.all([reset(desk, old.workspaceId, body(old.alias, { customers: 1 }), key), reset(desk, old.workspaceId, body(old.alias, { customers: 1 }), key)]);
      expect(replies.map((r) => r.status).sort()).toEqual([200, 201]);
      expect(replies[0]?.body['resetId']).toBe(replies[1]?.body['resetId']);
    });

    it('crédito na anterior durante o reinício: entra antes, no ledger da anterior, ou é recusado; nunca depois do arquivamento', async () => {
      const { desk } = await facilitatorDesk();
      for (let round = 0; round < 5; round += 1) {
        const old = await prepare(desk, 1, '0.00');
        const [ana] = old.customers;
        const [credit, done] = await Promise.all([
          desk.api('POST', `/facilitator/workspaces/${old.workspaceId}/customers/${ana?.customerId ?? ''}/account/educational-credits`,
            { amount: '10.00', justification: 'Crédito durante o reinício' }, { 'idempotency-key': newKey() }),
          reset(desk, old.workspaceId, body(old.alias, { customers: 1 })),
        ]);
        expect(done.status).toBe(201);
        expect([[201, undefined], [409, 'WORKSPACE_ARCHIVED']]).toContainEqual([credit.status, credit.body['code']]);
        const operations = await db().paymentOperation.findMany({ where: { workspaceId: old.workspaceId }, select: { createdAt: true } });
        const archivedAt = (await db().workspace.findUniqueOrThrow({ where: { id: old.workspaceId } })).archivedAt ?? new Date(0);
        expect(operations.every((o) => o.createdAt <= archivedAt)).toBe(true);
        expect(operations).toHaveLength(credit.status === 201 ? 1 : 0);
        await expectBalanced(old.workspaceId);
      }
    });
  });

  describe('anterior só para consulta (AC-06)', () => {
    it('nenhuma escrita por HTTP nem pelo worker; avisos já confirmados entregues; o facilitador consulta; o cliente antigo não entra', async () => {
      const s = await kit.scenario();
      const alias = s.receiver.person.alias ?? '';
      const receiver = await kit.signedIn(s.receiver.person);
      const payer = await kit.signedIn(s.payer.person);
      const desk = await kit.facilitatorOf(s.workspaceId);
      expect((await kit.setClock(desk, s.workspaceId, '2027-01-01')).status).toBe(200);
      await kit.credit(desk, s.workspaceId, s.payer, '50.00');
      // Autorização aprovada com ocorrência vencida (DUE) e eventos na outbox ainda não entregues.
      const created = await receiver.api('POST', '/pix/automatic/authorizations', {
        payerKeyType: 'CPF', payerKey: formattedCpf(s.payerKey.value), description: 'Assinatura', defaultAmount: '10.00', suggestedLimit: '20.00', dueDay: 5, startDate: '2027-01-10',
      }, { 'idempotency-key': `aut-${randomUUID()}` });
      const authorizationId = created.body['authorizationId'] as string;
      expect((await payer.api('POST', `/pix/automatic/authorizations/${authorizationId}/approve`, { approvedLimit: '15.00' })).status).toBe(200);
      expect((await kit.setClock(desk, s.workspaceId, '2027-02-05')).status).toBe(200);
      const occurrence = await db().pixAutomaticOccurrence.findFirstOrThrow({ where: { workspaceId: s.workspaceId, status: 'DUE' } });
      expect(await db().outboxEvent.count({ where: { workspaceId: s.workspaceId, status: 'PENDING' } })).toBeGreaterThan(0);
      const pending = await db().onboardingRequest.create({
        data: {
          workspaceId: s.workspaceId, status: 'PENDING', name: 'Pessoa Ficticia Pendente', cpf: '52998224725', birthDate: new Date('1990-01-01'),
          email: `pendente-${randomUUID()}@example.test`, phone: '11987654321', passwordHash: `$argon2id$v=19$m=19456,t=2,p=1$${'A'.repeat(22)}$${'A'.repeat(43)}`,
          businessDate: new Date('2027-01-01'), clockRevision: 0,
        },
        select: { id: true },
      });

      const done = await reset(desk, s.workspaceId, body(alias, { customers: 1 }));
      expect(done.status, JSON.stringify(done.body)).toBe(201);

      // Avisos de fatos já confirmados são entregues mesmo com a turma arquivada (registro histórico, DEV-059 G2).
      const delivery = new OutboxDeliveryService(new PrismaOutboxDeliveryStore(h.app.client, { lockTimeoutMs: 200 }), { batch: 500, policy: { attempts: 5, retrySeconds: 1 } });
      const waiting = () => db().outboxEvent.count({ where: { workspaceId: s.workspaceId, status: { in: ['PENDING', 'RETRY_WAIT'] } } });
      for (let round = 0; round < 50 && (await waiting()) > 0; round += 1) {
        await delivery.deliver();
      }
      expect(await waiting()).toBe(0);
      expect(await db().outboxEvent.count({ where: { workspaceId: s.workspaceId, status: { not: 'PROCESSED' } } })).toBe(0);
      expect(await db().notification.count({ where: { workspaceId: s.workspaceId } })).toBeGreaterThan(0);
      const before = await footprint(s.workspaceId);
      const base = `/facilitator/workspaces/${s.workspaceId}`;
      const customer = `${base}/customers/${s.payer.person.id}`;
      const current = async (path: string) => (await desk.api('GET', `${base}/${path}`)).body['revision'] as number;

      // Escritas do facilitador na anterior: todas recusadas com 409, sem gravar nada.
      const writes: [string, () => Promise<Reply>][] = [
        ['reset', () => reset(desk, s.workspaceId, body(alias, { customers: 1 }))],
        ['enrollment-code POST', () => desk.api('POST', `${base}/enrollment-code`)],
        ['enrollment-code DELETE', () => desk.api('DELETE', `${base}/enrollment-code`)],
        ['flags', async () => desk.api('PATCH', `${base}/flags`, { baseRevision: await current('flags'), configuration: { mode: 'STUDENT', preset: { kind: 'NONE' } } })],
        ['clock', async () => desk.api('PATCH', `${base}/clock`, { baseRevision: await current('clock'), date: '2027-02-06' })],
        ['onboarding-policy', async () => desk.api('PATCH', `${base}/onboarding-policy`, { baseRevision: await current('onboarding-policy'), mode: 'MANUAL' })],
        ['onboarding approve', () => desk.api('POST', `${base}/onboarding-requests/${pending.id}/approve`)],
        ['onboarding reject', () => desk.api('POST', `${base}/onboarding-requests/${pending.id}/reject`)],
        ['block', () => desk.api('POST', `${customer}/account/block`, { justification: 'Bloqueio na turma arquivada' })],
        ['unblock', () => desk.api('POST', `${customer}/account/unblock`, { justification: 'Desbloqueio na turma arquivada' })],
        ['educational-credits', () => desk.api('POST', `${customer}/account/educational-credits`, { amount: '1.00', justification: 'Crédito na arquivada' }, { 'idempotency-key': newKey() })],
        ['disable', () => desk.api('POST', `${customer}/disable`)],
        ['enable', () => desk.api('POST', `${customer}/enable`)],
        ['password-reset', () => desk.api('POST', `${customer}/password-reset`)],
        ['reconciliations', () => desk.api('POST', `${base}/reconciliations`)],
        ['retry', () => desk.api('POST', `${base}/pix/automatic/occurrences/${occurrence.id}/retry`, {})],
        ['rescan', () => desk.api('POST', `${base}/scheduler/rescan`, {})],
        ['pause', () => desk.api('POST', `${base}/scheduler/pause`, {})],
        ['resume', () => desk.api('POST', `${base}/scheduler/resume`, {})],
      ];
      for (const [label, write] of writes) {
        const reply = await write();
        expect([label, reply.status, reply.body['code']]).toEqual([label, 409, 'WORKSPACE_ARCHIVED']);
      }

      // Clientes da anterior: sessões revogadas em todas as rotas de escrita, e sem nova entrada pelo código.
      const customerWrites: [Browser, 'POST' | 'PATCH' | 'DELETE', string, unknown][] = [
        [payer, 'POST', '/pix/keys', { type: 'RANDOM' }],
        [payer, 'DELETE', `/pix/keys/${s.payerKey.id}`, undefined],
        [payer, 'POST', '/pix/payments/preview', { keyType: 'CPF', key: formattedCpf(s.payerKey.value), amount: '1.00' }],
        [payer, 'POST', '/pix/payments', { keyType: 'CPF', key: formattedCpf(s.payerKey.value), amount: '1.00' }],
        [payer, 'POST', '/pix/br-codes/generate', { keyId: s.payerKey.id }],
        [payer, 'POST', '/pix/br-codes/interpret', { payload: '000201' }],
        [payer, 'POST', `/pix/automatic/authorizations/${authorizationId}/cancel`, {}],
        [receiver, 'POST', '/pix/automatic/authorizations', {}],
        [receiver, 'PATCH', `/pix/automatic/occurrences/${occurrence.id}/amount`, { amount: '12.00' }],
        [payer, 'POST', '/notifications/read-all', {}],
        [payer, 'POST', '/auth/password/change', { currentPassword: PASSWORD, newPassword: 'outra senha muito longa' }],
      ];
      for (const [browser, method, path, json] of customerWrites) {
        expect([path, (await browser.api(method, path, json, { 'idempotency-key': newKey() })).status]).toEqual([path, 401]);
      }
      for (const person of [s.payer.person, s.receiver.person]) {
        expect((await new Browser(server.url).login(person, PASSWORD)).status).toBe(401);
      }

      // Worker: a anterior não é processada nem reivindicada.
      const processing = new PixAutomaticProcessingService(new PrismaPixAutomaticProcessingStore(h.app.client), new PrismaPixAutomaticExecutor(h.app.client, { attempts: 3, firstDelaySeconds: 1, nextDelaySeconds: 1, windowSeconds: 86_400 }, { lockTimeoutMs: 200 }), {
        workerId: 'worker-reset-0001', batch: 50, leaseSeconds: 60, windowSeconds: 86_400,
      }, { isActive: () => Promise.resolve(false) });
      const report = await processing.runCycle([s.workspaceId], 'corr-reinicio-worker');
      expect(report.workspaces[0]?.result).toBe('ARCHIVED');
      expect(await footprint(s.workspaceId)).toEqual(before);
      expect((await db().pixAutomaticOccurrence.findUniqueOrThrow({ where: { id: occurrence.id } })).status).toBe('DUE');

      // Leituras do facilitador na anterior (alias nulo): todas respondem.
      const reads = [
        base, `${base}/flags`, `${base}/clock`, `${base}/onboarding-policy`, `${base}/onboarding-requests`, `${base}/customers`,
        `${customer}/account`, `${customer}/account/statement`, `${customer}/pix-keys`, `${base}/reconciliations`, `${base}/integrity-holds`,
        `${base}/pix/automatic/occurrences`, `${base}/scheduler`,
      ];
      for (const path of reads) {
        const reply = await desk.api('GET', path);
        expect([path, reply.status], JSON.stringify(reply.body)).toEqual([path, 200]);
      }
      expect((await desk.api('GET', base)).body).toMatchObject({ status: 'ARCHIVED', alias: null, archivedAlias: alias });
    }, 60_000);
  });

  describe('bloqueada e congelada (AC-08)', () => {
    it('reinicia com conta bloqueada e bloqueios ACCOUNT e WORKSPACE; os bloqueios ficam na anterior', async () => {
      const s = await kit.scenario();
      const alias = s.receiver.person.alias ?? '';
      const desk = await kit.facilitatorOf(s.workspaceId);
      await kit.credit(desk, s.workspaceId, s.payer, '50.00');
      expect((await desk.api('POST', `/facilitator/workspaces/${s.workspaceId}/customers/${s.payer.person.id}/account/block`, { justification: 'Bloqueio antes do reinício' })).status).toBe(200);
      await db().$executeRaw`UPDATE "account" SET "balance_cents" = "balance_cents" + 7 WHERE "id" = ${s.receiver.accountId}::uuid`;
      expect((await desk.api('POST', `/facilitator/workspaces/${s.workspaceId}/reconciliations`)).status).toBe(201);
      const holds = () => db().integrityHold.findMany({ where: { workspaceId: s.workspaceId, releasedAt: null }, select: { id: true, scope: true }, orderBy: { scope: 'asc' } });
      const held = await holds();
      expect(held.map((x) => x.scope)).toEqual(['ACCOUNT', 'WORKSPACE']);

      const done = await reset(desk, s.workspaceId, body(alias, { customers: 2, initialCredit: '20.00' }));
      expect(done.status, JSON.stringify(done.body)).toBe(201);
      expect(await holds()).toEqual(held);
      expect((await db().account.findUniqueOrThrow({ where: { id: s.payer.accountId } })).status).toBe('BLOCKED');
      const workspaceId = newWorkspaceOf(done);
      expect(await db().integrityHold.count({ where: { workspaceId } })).toBe(0);
      expect(await db().account.count({ where: { workspaceId, status: 'BLOCKED' } })).toBe(0);
      expect(await db().paymentOperation.count({ where: { workspaceId } })).toBe(2);
      await expectBalanced(workspaceId);
    });
  });

  describe('isolamento e acesso (AC-09)', () => {
    it('facilitador de outra turma não reinicia nem consulta; cliente 403; sem sessão 401; sem CSRF 403', async () => {
      const a = await facilitatorDesk();
      const b = await facilitatorDesk();
      const mine = await prepare(a.desk, 1);
      const theirs = await prepare(b.desk, 1);
      const before = { mine: await footprint(mine.workspaceId), theirs: await footprint(theirs.workspaceId) };
      for (const [desk, target] of [[a.desk, theirs], [b.desk, mine]] as const) {
        problem(await reset(desk, target.workspaceId, body(target.alias, { customers: 1 })), 404, 'RESOURCE_NOT_FOUND');
        expect((await desk.api('GET', `/facilitator/workspaces/${target.workspaceId}`)).status).toBe(404);
      }
      // O código de outra turma no corpo não muda o alvo, que vem da autorização.
      problem(await reset(a.desk, mine.workspaceId, body(theirs.alias, { customers: 1 })), 422, 'CONFIRMATION_MISMATCH');
      for (const id of [randomUUID(), 'nao-e-uuid']) {
        expect((await reset(a.desk, id, body(mine.alias))).status).toBe(404);
      }
      const customer = await enter(await h.customer());
      expect((await reset(customer, mine.workspaceId, body(mine.alias))).status).toBe(403);
      expect((await reset(new Browser(server.url), mine.workspaceId, body(mine.alias))).status).toBe(401);
      problem(await reset(a.desk, mine.workspaceId, body(mine.alias), newKey(), { 'x-csrf-token': 'X'.repeat(43) }), 403, 'CSRF_VALIDATION_FAILED');
      expect({ mine: await footprint(mine.workspaceId), theirs: await footprint(theirs.workspaceId) }).toEqual(before);
      // Vínculo revogado perde o reinício.
      await db().workspaceMembership.update({ where: { workspaceId_identityId: { workspaceId: mine.workspaceId, identityId: a.person.id } }, data: { status: 'REVOKED' } });
      expect((await reset(a.desk, mine.workspaceId, body(mine.alias))).status).toBe(404);
      expect((await db().workspace.findUniqueOrThrow({ where: { id: mine.workspaceId } })).status).toBe('ACTIVE');
    });
  });

  describe('privilégios e sigilo (AC-10)', () => {
    it('a execução não arquiva, não cria vínculo nem grava o registro diretamente; a função recusa quem não é facilitador vinculado', async () => {
      const { person, desk } = await facilitatorDesk();
      const old = await prepare(desk, 1);
      const app = h.app.client;
      await expect(app.$executeRaw`UPDATE "workspace" SET "status" = 'ARCHIVED' WHERE "id" = ${old.workspaceId}::uuid`).rejects.toThrow();
      await expect(app.$executeRaw`INSERT INTO "workspace_membership" ("workspace_id", "identity_id", "role", "status") VALUES (${old.workspaceId}::uuid, ${person.id}::uuid, 'FACILITATOR', 'ACTIVE')`).rejects.toThrow();
      await expect(app.$executeRaw`INSERT INTO "workspace_reset" ("old_workspace_id", "new_workspace_id", "idempotency_key", "fingerprint", "created_by", "correlation_id")
        VALUES (${old.workspaceId}::uuid, ${old.workspaceId}::uuid, 'chave-direta', ${'a'.repeat(64)}, ${person.id}::uuid, 'corr-direta')`).rejects.toThrow();
      const call = (facilitatorId: string) => app.$queryRaw`SELECT "reset_workspace"(${old.workspaceId}::uuid, ${facilitatorId}::uuid, 'chave-direta-01', ${'a'.repeat(64)}, 'corr-direta')`.then(() => 'ok', (error: unknown) => String(error));
      const outsider = await h.facilitator();
      const student = old.customers[0]?.customerId ?? '';
      for (const id of [outsider.id, student, randomUUID()]) {
        expect(await call(id)).toMatch(/42501|reinício só por facilitador vinculado/);
      }
      expect((await db().workspace.findUniqueOrThrow({ where: { id: old.workspaceId } })).status).toBe('ACTIVE');
      // Arquivada: a função recusa de novo, e o registro não muda nem some, nem para o dono.
      expect((await reset(desk, old.workspaceId, body(old.alias, { customers: 1 }))).status).toBe(201);
      expect(await call(person.id)).toMatch(/55000|turma não está ativa/);
      await expect(db().$executeRaw`UPDATE "workspace_reset" SET "correlation_id" = 'outra' WHERE "old_workspace_id" = ${old.workspaceId}::uuid`).rejects.toThrow(/imutável/);
      await expect(db().$executeRaw`DELETE FROM "workspace_reset" WHERE "old_workspace_id" = ${old.workspaceId}::uuid`).rejects.toThrow(/imutável/);
    });

    it('logs do reinício sem credenciais, e-mails, código da turma ou chave de idempotência', async () => {
      const logged = await startApp({ COOKIE_TRANSPORT: 'local-http', LOG_LEVEL: 'info' });
      try {
        const person = await h.facilitator();
        const desk = new Browser(logged.url);
        expect((await desk.login(person, PASSWORD)).status).toBe(200);
        const old = await prepare(desk, 2);
        const key = newKey();
        const output: string[] = [];
        const original = process.stdout.write.bind(process.stdout);
        vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
          const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
          if (text.startsWith('{"timestamp"')) {
            output.push(text);
            return true;
          }
          return original(chunk, ...(rest as []));
        }));
        const reply = await desk.api('POST', resetPath(old.workspaceId), body(old.alias, { customers: 2 }), { 'idempotency-key': key, 'x-correlation-id': 'corr-reinicio-log' });
        const refused = await desk.api('POST', resetPath(old.workspaceId), body(old.alias, { customers: 2 }), { 'idempotency-key': newKey() });
        await new Promise((done) => setTimeout(done, 50));
        vi.restoreAllMocks();
        expect([reply.status, refused.status]).toEqual([201, 409]);
        const lines = output.flatMap((chunk) => chunk.split('\n').filter((line) => line !== ''));
        const entries = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
        const access = entries.find((e) => e['event'] === 'http.request' && e['correlationId'] === 'corr-reinicio-log');
        expect(access).toMatchObject({ status: 201, result: 'RESET', operationId: reply.body['resetId'] });
        expect(entries.some((e) => e['event'] === 'http.request' && e['status'] === 409 && e['code'] === 'WORKSPACE_ARCHIVED')).toBe(true);
        const text = lines.join('\n');
        for (const secret of [old.alias, key, person.email, ...customersOf(reply).flatMap((c) => [c.email, c.temporaryCredential ?? ''])]) {
          expect(text, secret).not.toContain(secret);
        }
      } finally {
        await logged.app.close();
      }
    });
  });
});
