// Verificação do contrato da interface web: API real, PostgreSQL real e sessões reais.
// Cookie e token são segredos de execução: o filtro troca os exemplos do pacto pelos do contexto preparado.
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Verifier } from '@pact-foundation/pact';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { Argon2PasswordHasher } from '../../src/authentication/adapters/argon2-password-hasher.js';
import { AuthenticationService } from '../../src/authentication/application/authentication.service.js';
import { AuthenticationError } from '../../src/authentication/domain/errors.js';
import { csrfToken } from '../../src/authentication/http/csrf.js';
import { RandomSessionSecrets } from '../../src/authentication/adapters/random-session-secrets.js';
import { issueTemporaryCredential } from '../../src/administration/adapters/temporary-credential-sql.js';
import { hashEnrollmentCode } from '../../src/enrollment/domain/enrollment-code.js';
import { hashStatusCredential } from '../../src/onboarding/domain/status-credential.js';
import { PrismaOutboxDeliveryStore } from '../../src/notifications/adapters/prisma-outbox-delivery.store.js';
import { OutboxDeliveryService } from '../../src/notifications/application/outbox-delivery.service.js';
import { PrismaPaymentExecutionStore } from '../../src/payment-execution/adapters/prisma-payment-execution.store.js';
import { PaymentExecutionService } from '../../src/payment-execution/application/payment-execution.service.js';
import { PrismaIntegrityStore } from '../../src/reconciliation/adapters/prisma-integrity.store.js';
import { PrismaReconciliationReader } from '../../src/reconciliation/adapters/prisma-reconciliation.reader.js';
import { IntegrityService } from '../../src/reconciliation/application/integrity.service.js';
import { DEFECT_CATALOG } from '../../src/education/defect-catalog.js';
import { startApp } from '../integration/authentication/http-support.js';
import { networkGuardActive } from '../support/network-guard.js';
import { type AuthHarness, authHarness } from '../integration/authentication/support.js';

// Identificadores e dados combinados com o consumidor.
const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const CUSTOMER = '22222222-2222-4222-8222-222222222222';
const FACILITATOR = '33333333-3333-4333-8333-333333333333';
const ALIAS = 'turma-contrato';
const PASSWORD = 'senha de contrato longa';
const WRONG_TOKEN = 'X'.repeat(43);
const CUSTOMER_WITHOUT_ACCOUNT = '55555555-5555-4555-8555-555555555555';
const customer = { alias: ALIAS, email: 'cliente@contrato.test' };
const customerWithoutAccount = { alias: ALIAS, email: 'sem-conta@contrato.test' };
const facilitator = { alias: null, email: 'facilitador@contrato.test' };
// Abertura de conta e consulta da solicitação.
const ONBOARDING_ALIAS = 'turma-abertura';
const APPLICANT_EMAIL = 'nova@contrato.test';
const REQUEST = '44444444-4444-4444-8444-444444444444';
const STATUS_CREDENTIAL = 'ABCD-EFGH-JKMN-PQRS-TVWX';
// Turma e solicitações: uma turma própria por escrita com revisão; solicitações com identificador fixo.
const WS_POLICY = '9a000000-0000-4000-8000-000000000001';
const WS_POLICY_CONFLICT = '9a000000-0000-4000-8000-000000000002';
const WS_ARCHIVED = '9a000000-0000-4000-8000-000000000003';
const WS_CLOCK = '9a000000-0000-4000-8000-000000000004';
const WS_CLOCK_CONFLICT = '9a000000-0000-4000-8000-000000000005';
const WS_EDUCATION = ['9a000000-0000-4000-8000-000000000009', '9a000000-0000-4000-8000-00000000000a', '9a000000-0000-4000-8000-00000000000b', '9a000000-0000-4000-8000-00000000000c'];
const WS_EDUCATION_CONFLICT = '9a000000-0000-4000-8000-00000000000d';
const WS_ALL = '9a000000-0000-4000-8000-000000000006';
const R_LISTED = '9b000000-0000-4000-8000-000000000001';
const R_APPROVE = '9b000000-0000-4000-8000-000000000002';
const R_REJECT = '9b000000-0000-4000-8000-000000000003';
const R_DECIDED = '9b000000-0000-4000-8000-000000000004';
const R_TAKEN = '9b000000-0000-4000-8000-000000000005';
const TAKEN_EMAIL = 'ja-usado@contrato.test';
// Conta do cliente pelo facilitador.
const WS_ACCOUNT_ARCHIVED = '9a000000-0000-4000-8000-000000000007';
const CUSTOMER_ARCHIVED = '9c000000-0000-4000-8000-000000000001';
const REUSED_KEY = 'chave-contrato-repetida-1';
// Chaves PIX: clientes próprios para o que não pode ser limpo entre interações (idempotência, cadastro sem solicitação).
const CONTRACT_CPF = '39053344705';
const CUSTOMER_REQUEST = '9b000000-0000-4000-8000-000000000101';
const CUSTOMER_UNREGISTERED = '9c000000-0000-4000-8000-000000000002';
const CUSTOMER_REPLAY = '9c000000-0000-4000-8000-000000000003';
const customerUnregistered = { alias: ALIAS, email: 'sem-cadastro@contrato.test' };
const customerReplay = { alias: ALIAS, email: 'repeticao@contrato.test' };
const REUSED_PIX_KEY = 'chave-contrato-pix-repetida';
// PIX por chave: pagador e recebedor próprios (o extrato do cliente do contrato não recebe transferências).
const CUSTOMER_PAYER = '9c000000-0000-4000-8000-000000000004';
const CUSTOMER_PAYEE = '9c000000-0000-4000-8000-000000000005';
const PAYEE_REQUEST = '9b000000-0000-4000-8000-000000000102';
const PAYEE_CPF = '71460238001';
const customerPayer = { alias: ALIAS, email: 'pagador@contrato.test' };
const REUSED_PAYMENT_KEY = 'chave-contrato-pix-pagamento-repetida';
// PIX Automático: o recebedor do contrato pede ao pagador do contrato (chave de e-mail); termos combinados com o consumidor.
const customerPayee = { alias: ALIAS, email: 'recebedor@contrato.test' };
const AUTO_TERMS = { payerKeyType: 'EMAIL', payerKey: customerPayer.email, description: 'Assinatura de contrato', defaultAmount: '10.00', suggestedLimit: '20.00', dueDay: 5, startDate: '2090-01-10' };
// Integridade: turma própria, porque bloqueios não são apagáveis; dois saldos alterados que se compensam (só no teste).
const WS_HELD = '9a000000-0000-4000-8000-000000000008';
const HELD_ALIAS = 'turma-integridade';
const CUSTOMER_HELD = '9c000000-0000-4000-8000-000000000006';
const CUSTOMER_HELD_PAYEE = '9c000000-0000-4000-8000-000000000007';
const HELD_PAYEE_REQUEST = '9b000000-0000-4000-8000-000000000103';
const customerHeld = { alias: HELD_ALIAS, email: 'integridade@contrato.test' };
/** Lançamentos da conta do cliente: mais de duas páginas de 20. */
const STATEMENT_ENTRIES = 45;
// Processamento do PIX Automático da turma (DEV-061): uma turma por interação que muda estado.
// Reiniciar turma (DEV-076): cada estado prepara uma turma nova com o alias do reinício, por HTTP.
const RESET_ALIAS = 'turma-reinicio-contrato';
const RESET_KEY = 'chave-contrato-reinicio-1';
const RESET_REQUEST = { confirmAlias: RESET_ALIAS, customers: 2, initialCredit: '100.00' };
const WS_SCHED_READ = '9a000000-0000-4000-8000-00000000000e';
const WS_SCHED_PAUSE = '9a000000-0000-4000-8000-00000000000f';
const WS_SCHED_RESUME = '9a000000-0000-4000-8000-000000000010';
const WS_SCHED_RESCAN = '9a000000-0000-4000-8000-000000000011';

interface ProxiedRequest {
  readonly method: string;
  readonly headers: Record<string, string | undefined>;
}

describe('contrato finbank-v2-web → finbank-v2-api', () => {
  let h: AuthHarness;
  let server: { app: NestExpressApplication; url: string };
  let hash: string;
  let context: { cookie: string | null; secret: string };
  let pe: PaymentExecutionService;

  beforeAll(async () => {
    h = await authHarness();
    server = await startApp({ COOKIE_TRANSPORT: 'local-http' });
    hash = await new Argon2PasswordHasher().hash(PASSWORD);
    pe = new PaymentExecutionService(new PrismaPaymentExecutionStore(h.app.client));
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await server?.app.close();
    await h?.close();
  });

  /** Mesmos registros a cada interação, devolvidos ao estado inicial (auditoria e vínculos não são apagados). */
  async function reset(): Promise<void> {
    vi.restoreAllMocks();
    const db = h.db.client;
    await db.workspace.upsert({ where: { id: WORKSPACE }, create: { id: WORKSPACE, alias: ALIAS }, update: {} });
    const people = [
      { id: CUSTOMER, profile: 'CUSTOMER' as const, email: customer.email, workspaceId: WORKSPACE },
      { id: CUSTOMER_WITHOUT_ACCOUNT, profile: 'CUSTOMER' as const, email: customerWithoutAccount.email, workspaceId: WORKSPACE },
      { id: FACILITATOR, profile: 'FACILITATOR' as const, email: facilitator.email, workspaceId: null },
    ];
    for (const person of people) {
      await db.userIdentity.upsert({ where: { id: person.id }, create: { ...person, status: 'ACTIVE' }, update: { status: 'ACTIVE' } });
      await db.passwordCredential.upsert({ where: { identityId: person.id }, create: { identityId: person.id, hash }, update: { hash, invalidatedAt: null } });
      await db.userSession.updateMany({ where: { identityId: person.id, revokedAt: null }, data: { revokedAt: new Date() } });
      await db.temporaryCredential.updateMany({ where: { identityId: person.id, consumedAt: null, revokedAt: null }, data: { revokedAt: new Date() } });
    }
    await db.workspaceMembership.updateMany({ where: { identityId: FACILITATOR }, data: { status: 'REVOKED' } });
    await link(WORKSPACE);
    await db.authenticationControl.deleteMany();
    // Solicitações, clientes e contas não são apagáveis: a turma de abertura é sempre nova, e a anterior perde o alias.
    await db.workspace.updateMany({ where: { alias: ONBOARDING_ALIAS }, data: { alias: null } });
    // Contexto pré-autenticado, para login.
    const secret = new RandomSessionSecrets().generate();
    context = { cookie: `finbank_preauth=${secret}`, secret };
  }

  async function link(workspaceId: string): Promise<void> {
    const key = { workspaceId_identityId: { workspaceId, identityId: FACILITATOR } };
    const create = { workspaceId, identityId: FACILITATOR, role: 'FACILITATOR' as const, status: 'ACTIVE' as const };
    await h.db.client.workspaceMembership.upsert({ where: key, create, update: { status: 'ACTIVE' } });
  }

  async function enter(person: typeof customer | typeof facilitator, password = PASSWORD): Promise<string> {
    const { secret, session } = await h.login({ id: '', workspaceId: null, ...person }, password);
    context = { cookie: `finbank_session=${secret}`, secret };
    return session.sessionId;
  }

  async function issue(identityId: string): Promise<void> {
    await h.db.client.$transaction((tx) => issueTemporaryCredential(tx, identityId, hash, 1));
  }

  /** Turma nova com o alias da abertura (por padrão `ISOLATED`, sem código e com aprovação automática). */
  async function onboardingWorkspace(data: { modality?: 'SHARED' | 'ISOLATED'; status?: 'ACTIVE' | 'ARCHIVED' } = {}): Promise<string> {
    return (await h.db.client.workspace.create({ data: { alias: ONBOARDING_ALIAS, ...data }, select: { id: true } })).id;
  }

  /** Conta do cliente aberta pelo PaymentExecution, com créditos educacionais reais. */
  async function customerAccountWithEntries(status: 'ACTIVE' | 'BLOCKED' = 'ACTIVE'): Promise<string> {
    const db = h.db.client;
    let link = await db.customerAccount.findUnique({ where: { identityId: CUSTOMER } });
    if (link === null) {
      if ((await db.account.count({ where: { workspaceId: WORKSPACE, kind: 'CONTRA' } })) === 0) {
        await pe.openAccount(WORKSPACE, 'CONTRA');
      }
      const opened = await pe.openAccount(WORKSPACE, 'STANDARD');
      link = await db.customerAccount.create({ data: { identityId: CUSTOMER, workspaceId: WORKSPACE, accountId: opened.id } });
    }
    // Cada estado define a situação da conta: as interações não dependem da ordem.
    await db.account.update({ where: { id: link.accountId }, data: { status: 'ACTIVE' } });
    const existing = await db.ledgerEntry.count({ where: { accountId: link.accountId } });
    for (let i = existing; i < STATEMENT_ENTRIES; i += 1) {
      await pe.credit({ workspaceId: WORKSPACE, operationKey: `contrato-extrato-${i}`, accountId: link.accountId, amountCents: 100n });
    }
    if (status === 'BLOCKED') {
      await db.account.update({ where: { id: link.accountId }, data: { status } });
    }
    return link.accountId;
  }

  /** Turma vinculada ao facilitador, criada uma vez por execução (banco novo a cada verificação). */
  async function linkedWorkspace(id: string, status: 'ACTIVE' | 'ARCHIVED' = 'ACTIVE'): Promise<void> {
    await h.db.client.workspace.upsert({ where: { id }, create: { id, status }, update: {} });
    await link(id);
  }

  /** CPF sintético válido a partir de nove dígitos. */
  function cpf(base: string): string {
    const digits = base.split('').map(Number);
    const check = (numbers: number[]): number => {
      const rest = (numbers.reduce((sum, n, i) => sum + n * (numbers.length + 1 - i), 0) * 10) % 11;
      return rest === 10 ? 0 : rest;
    };
    const first = check(digits);
    return [...digits, first, check([...digits, first])].join('');
  }

  /** Solicitação gravada pelo dono (a execução não decide por aqui), por padrão no workspace do contrato. */
  async function onboardingRequest(id: string, email: string, cpfBase: string, status: 'PENDING' | 'REJECTED' = 'PENDING', workspaceId = WORKSPACE): Promise<void> {
    await h.db.client.onboardingRequest.createMany({
      skipDuplicates: true,
      data: [{
        id, workspaceId, status, name: 'Pessoa Listada', cpf: cpf(cpfBase), birthDate: new Date('2000-01-31'), email, phone: '11987654321',
        passwordHash: hash, businessDate: new Date('2026-11-29'), clockRevision: 0, ...(status === 'PENDING' ? {} : { decidedAt: new Date() }),
      }],
    });
  }

  /** Cliente extra da turma do contrato, com senha e conta comum, criado uma vez por execução. */
  async function extraCustomer(id: string, email: string): Promise<void> {
    const db = h.db.client;
    await db.userIdentity.upsert({ where: { id }, create: { id, profile: 'CUSTOMER', status: 'ACTIVE', email, workspaceId: WORKSPACE }, update: { status: 'ACTIVE' } });
    await db.passwordCredential.upsert({ where: { identityId: id }, create: { identityId: id, hash }, update: { hash, invalidatedAt: null } });
    if ((await db.customerAccount.findUnique({ where: { identityId: id } })) === null) {
      const opened = await pe.openAccount(WORKSPACE, 'STANDARD');
      await db.customerAccount.create({ data: { identityId: id, workspaceId: WORKSPACE, accountId: opened.id } });
    }
  }

  /** Cliente do contrato com conta e solicitação aprovada (CPF e celular do cadastro), sem chaves ativas. */
  async function customerWithRegistration(status: 'ACTIVE' | 'BLOCKED' = 'ACTIVE'): Promise<string> {
    const accountId = await customerAccountWithEntries(status);
    await h.db.client.onboardingRequest.createMany({
      skipDuplicates: true,
      data: [{
        id: CUSTOMER_REQUEST, workspaceId: WORKSPACE, status: 'APPROVED', name: 'Pessoa do Contrato', cpf: CONTRACT_CPF, birthDate: new Date('1990-01-31'),
        email: customer.email, phone: '11987654321', passwordHash: hash, businessDate: new Date('2026-11-29'), clockRevision: 0, identityId: CUSTOMER, decidedAt: new Date(),
      }],
    });
    // Chaves não são apagáveis: as ativas de interações anteriores passam a excluídas (a única transição permitida).
    await h.db.client.pixKey.updateMany({ where: { identityId: CUSTOMER, status: 'ACTIVE' }, data: { status: 'DELETED', deletedAt: new Date() } });
    return accountId;
  }

  /** Chave ativa gravada pelo dono para o cliente do contrato; devolve o identificador. */
  async function pixKeyOf(accountId: string, type: 'CPF' | 'EMAIL' | 'RANDOM', value: string): Promise<string> {
    const created = await h.db.client.pixKey.create({
      data: { workspaceId: WORKSPACE, identityId: CUSTOMER, accountId, type, value, status: 'ACTIVE', idempotencyKey: `estado-${randomUUID()}`, requestFingerprint: 'a'.repeat(64) },
      select: { id: true },
    });
    return created.id;
  }

  /** Pagador com saldo e sessão; recebedor com cadastro aprovado e chave CPF ativa. Devolve a referência da chave. */
  async function payerAndPayee(): Promise<string> {
    const db = h.db.client;
    if ((await db.account.count({ where: { workspaceId: WORKSPACE, kind: 'CONTRA' } })) === 0) {
      await pe.openAccount(WORKSPACE, 'CONTRA');
    }
    await extraCustomer(CUSTOMER_PAYER, customerPayer.email);
    await extraCustomer(CUSTOMER_PAYEE, 'recebedor@contrato.test');
    const payer = await db.customerAccount.findUniqueOrThrow({ where: { identityId: CUSTOMER_PAYER } });
    const payee = await db.customerAccount.findUniqueOrThrow({ where: { identityId: CUSTOMER_PAYEE } });
    await db.account.updateMany({ where: { id: { in: [payer.accountId, payee.accountId] } }, data: { status: 'ACTIVE' } });
    const { balanceCents } = await db.account.findUniqueOrThrow({ where: { id: payer.accountId } });
    if (balanceCents < 5_000n) {
      await pe.credit({ workspaceId: WORKSPACE, operationKey: `contrato-pagador-${randomUUID()}`, accountId: payer.accountId, amountCents: 10_000n });
    }
    await db.onboardingRequest.createMany({
      skipDuplicates: true,
      data: [{
        id: PAYEE_REQUEST, workspaceId: WORKSPACE, status: 'APPROVED', name: 'Pessoa Recebedora', cpf: PAYEE_CPF, birthDate: new Date('1992-04-10'),
        email: 'recebedor@contrato.test', phone: '11912345678', passwordHash: hash, businessDate: new Date('2026-11-29'), clockRevision: 0, identityId: CUSTOMER_PAYEE, decidedAt: new Date(),
      }],
    });
    const active = await db.pixKey.findFirst({ where: { identityId: CUSTOMER_PAYEE, status: 'ACTIVE' } });
    const keyRef = active?.id ?? (await db.pixKey.create({
      data: { workspaceId: WORKSPACE, identityId: CUSTOMER_PAYEE, accountId: payee.accountId, type: 'CPF', value: PAYEE_CPF, status: 'ACTIVE', idempotencyKey: `estado-${randomUUID()}`, requestFingerprint: 'a'.repeat(64) },
      select: { id: true },
    })).id;
    await enter(customerPayer);
    return keyRef;
  }

  /** Escrita real por HTTP com a sessão atual (cookie e CSRF); devolve o corpo. */
  async function call(method: string, path: string, body?: unknown, idempotencyKey?: string): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = { cookie: context.cookie ?? '', 'x-csrf-token': csrfToken(context.secret) };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    if (idempotencyKey !== undefined) {
      headers['idempotency-key'] = idempotencyKey;
    }
    const response = await fetch(`${server.url}/api/v1${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    expect(response.status, `${method} ${path}`).toBeLessThan(300);
    return (await response.json()) as Record<string, unknown>;
  }

  /** Pagador e recebedor do PIX por chave, e o pagador com chave de e-mail ativa (a chave que o recebedor informa). */
  async function autoParties(): Promise<void> {
    await payerAndPayee();
    const db = h.db.client;
    if ((await db.pixKey.count({ where: { identityId: CUSTOMER_PAYER, status: 'ACTIVE', type: 'EMAIL' } })) === 0) {
      const payer = await db.customerAccount.findUniqueOrThrow({ where: { identityId: CUSTOMER_PAYER } });
      await db.pixKey.create({
        data: { workspaceId: WORKSPACE, identityId: CUSTOMER_PAYER, accountId: payer.accountId, type: 'EMAIL', value: customerPayer.email, status: 'ACTIVE', idempotencyKey: `estado-${randomUUID()}`, requestFingerprint: 'a'.repeat(64) },
      });
    }
  }

  /** Solicitação nova pedida pelo recebedor por HTTP; a sessão fica com o recebedor. */
  async function requestedAuthorization(): Promise<string> {
    await autoParties();
    await enter(customerPayee);
    const body = await call('POST', '/pix/automatic/authorizations', AUTO_TERMS, `estado-auto-${randomUUID()}`);
    return body['authorizationId'] as string;
  }

  /** Autorização aprovada pelo pagador (limite 15,00), com a primeira competência agendada; a sessão fica com o recebedor. */
  async function activeAuthorization(): Promise<{ authorizationId: string; occurrenceId: string }> {
    const authorizationId = await requestedAuthorization();
    await enter(customerPayer);
    await call('POST', `/pix/automatic/authorizations/${authorizationId}/approve`, { approvedLimit: '15.00' });
    const occurrence = await h.db.client.pixAutomaticOccurrence.findFirstOrThrow({ where: { authorizationId, status: 'SCHEDULED' }, select: { id: true } });
    await enter(customerPayee);
    return { authorizationId, occurrenceId: occurrence.id };
  }

  /**
   * Competência agendada da turma do contrato levada a DUE e com série suspensa por falha permanente, escrita pelo dono
   * do banco só neste teste (o worker não roda aqui); as demais competências DUE da turma, de execuções anteriores,
   * voltam a ficar suspensas para a lista ter uma forma só. Devolve a competência; a sessão fica com o facilitador.
   */
  async function suspendedOccurrence(): Promise<string> {
    const { occurrenceId } = await activeAuthorization();
    const db = h.db.client;
    await db.$executeRaw`UPDATE "pix_automatic_retry" r SET "attempts" = r."attempts" + 1, "next_attempt_at" = NULL, "suspended_at" = clock_timestamp(), "suspension_reason" = 'EXHAUSTED'
      FROM "pix_automatic_occurrence" o WHERE o."id" = r."occurrence_id" AND o."status" = 'DUE' AND r."workspace_id" = ${WORKSPACE}::uuid AND r."suspended_at" IS NULL`;
    await db.pixAutomaticOccurrence.update({ where: { id: occurrenceId }, data: { status: 'DUE' } });
    await db.pixAutomaticRetry.create({
      data: { occurrenceId, workspaceId: WORKSPACE, attempts: 1, lastFailureAt: new Date(), lastFailureClass: 'CONSTRAINT_VIOLATION', suspendedAt: new Date(), suspensionReason: 'PERMANENT' },
    });
    await enter(facilitator);
    return occurrenceId;
  }

  /** Entrega a outbox da turma do contrato como o worker faria. */
  async function deliverOutbox(): Promise<void> {
    const delivery = new OutboxDeliveryService(new PrismaOutboxDeliveryStore(h.app.client), { batch: 500, policy: { attempts: 5, retrySeconds: 1 } });
    for (let round = 0; round < 50; round += 1) {
      const pending = await h.db.client.outboxEvent.count({ where: { workspaceId: WORKSPACE, status: { in: ['PENDING', 'RETRY_WAIT'] } } });
      if (pending === 0) {
        return;
      }
      await delivery.deliver();
    }
    throw new Error('outbox do contrato não esvaziou');
  }

  /**
   * Turma com duas contas bloqueadas por integridade (saldos alterados pelo dono, só no teste, que se compensam: a turma
   * não congela) e a reconciliação do operador já registrada. Recebedor com chave CPF. Devolve a referência da chave.
   */
  async function heldWorkspace(): Promise<string> {
    const db = h.db.client;
    await db.workspace.upsert({ where: { id: WS_HELD }, create: { id: WS_HELD, alias: HELD_ALIAS }, update: {} });
    await link(WS_HELD);
    if ((await db.account.count({ where: { workspaceId: WS_HELD, kind: 'CONTRA' } })) === 0) {
      await pe.openAccount(WS_HELD, 'CONTRA');
    }
    const accounts: string[] = [];
    for (const [id, email] of [[CUSTOMER_HELD, customerHeld.email], [CUSTOMER_HELD_PAYEE, 'recebedor-integridade@contrato.test']] as const) {
      await db.userIdentity.upsert({ where: { id }, create: { id, profile: 'CUSTOMER', status: 'ACTIVE', email, workspaceId: WS_HELD }, update: { status: 'ACTIVE' } });
      await db.passwordCredential.upsert({ where: { identityId: id }, create: { identityId: id, hash }, update: { hash, invalidatedAt: null } });
      let linked = await db.customerAccount.findUnique({ where: { identityId: id } });
      if (linked === null) {
        const opened = await pe.openAccount(WS_HELD, 'STANDARD');
        linked = await db.customerAccount.create({ data: { identityId: id, workspaceId: WS_HELD, accountId: opened.id } });
        await pe.credit({ workspaceId: WS_HELD, operationKey: `contrato-integridade-${id}`, accountId: opened.id, amountCents: 5_000n });
      }
      accounts.push(linked.accountId);
    }
    const [held = '', payee = ''] = accounts;
    await db.onboardingRequest.createMany({
      skipDuplicates: true,
      data: [{
        id: HELD_PAYEE_REQUEST, workspaceId: WS_HELD, status: 'APPROVED', name: 'Pessoa Recebedora', cpf: PAYEE_CPF, birthDate: new Date('1992-04-10'),
        email: 'recebedor-integridade@contrato.test', phone: '11912345678', passwordHash: hash, businessDate: new Date('2026-11-29'), clockRevision: 0,
        identityId: CUSTOMER_HELD_PAYEE, decidedAt: new Date(),
      }],
    });
    const active = await db.pixKey.findFirst({ where: { identityId: CUSTOMER_HELD_PAYEE, status: 'ACTIVE' } });
    const keyRef = active?.id ?? (await db.pixKey.create({
      data: { workspaceId: WS_HELD, identityId: CUSTOMER_HELD_PAYEE, accountId: payee, type: 'CPF', value: PAYEE_CPF, status: 'ACTIVE', idempotencyKey: `estado-${randomUUID()}`, requestFingerprint: 'a'.repeat(64) },
      select: { id: true },
    })).id;
    if ((await db.integrityHold.count({ where: { workspaceId: WS_HELD, releasedAt: null } })) === 0) {
      await db.$transaction(async (tx) => {
        await tx.$executeRaw`UPDATE "account" SET "balance_cents" = "balance_cents" + 7 WHERE "id" = ${held}::uuid`;
        await tx.$executeRaw`UPDATE "account" SET "balance_cents" = "balance_cents" - 7 WHERE "id" = ${payee}::uuid`;
      });
      const operator = new IntegrityService(new PrismaReconciliationReader(db), new PrismaIntegrityStore(db));
      await operator.reconcileAsOperator(HELD_ALIAS, `corr-contrato-${randomUUID()}`);
    }
    return keyRef;
  }

  /** Turma preparada por HTTP com o alias do reinício; a sucessora de um estado anterior perde o alias (nada é apagável). */
  async function resettableWorkspace(): Promise<string> {
    await h.db.client.workspace.updateMany({ where: { alias: RESET_ALIAS }, data: { alias: null } });
    await enter(facilitator);
    const prepared = await call('POST', '/facilitator/workspace-preparations', {
      seedId: 'turma-basica', seedVersion: 1, alias: RESET_ALIAS, modality: 'ISOLATED', customers: 2, initialCredit: '100.00',
    });
    return String(prepared['workspaceId']);
  }

  const state = (prepare: () => Promise<unknown>) => async (): Promise<unknown> => {
    await reset();
    return prepare();
  };

  const STATES: Record<string, () => Promise<unknown>> = {
    'sem sessão': state(() => Promise.resolve((context = { cookie: null, secret: '' }))),
    'cliente com senha': state(() => Promise.resolve()),
    'facilitador com senha': state(() => Promise.resolve()),
    'cliente com outra senha': state(async () =>
      h.db.client.passwordCredential.update({ where: { identityId: CUSTOMER }, data: { hash: await new Argon2PasswordHasher().hash('senha diferente longa') } }),
    ),
    'cliente com login restrito': state(async () => {
      for (let i = 0; i < 5; i += 1) {
        const secret = new RandomSessionSecrets().generate();
        const response = await fetch(`${server.url}/api/v1/auth/customer/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: `finbank_preauth=${secret}`, 'x-csrf-token': csrfToken(secret) },
          body: JSON.stringify({ ...customer, password: 'senha errada longa' }),
        });
        expect(response.status).toBe(401);
      }
    }),
    'cliente cuja credencial temporária é a senha informada': state(() => issue(CUSTOMER)),
    'sessão de cliente': state(() => enter(customer)),
    'sessão de facilitador': state(() => enter(facilitator)),
    'sessão restrita de cliente': state(async () => {
      await issue(CUSTOMER);
      await enter(customer);
    }),
    'sessão restrita de facilitador': state(async () => {
      await issue(FACILITATOR);
      await enter(facilitator);
    }),
    'sessão expirada de cliente': state(async () => {
      const id = await enter(customer);
      await h.db.client.$executeRaw`UPDATE "user_session" SET "idle_expires_at" = clock_timestamp() WHERE "id" = ${id}::uuid`;
    }),
    'sessão de cliente com banco indisponível': state(async () => {
      await enter(customer);
      vi.spyOn(AuthenticationService.prototype, 'validate').mockRejectedValueOnce(new AuthenticationError('AUTHENTICATION_FAILED', '08006'));
    }),
    'sessão de facilitador com muitos workspaces': state(async () => {
      await h.db.client.workspaceMembership.updateMany({ where: { identityId: FACILITATOR }, data: { status: 'REVOKED' } });
      for (let i = 0; i < 21; i += 1) {
        await link((await h.db.client.workspace.create({ data: {}, select: { id: true } })).id);
      }
      await enter(facilitator);
    }),
    'sessão de facilitador sem vínculo': state(async () => {
      await h.db.client.workspaceMembership.updateMany({ where: { identityId: FACILITATOR }, data: { status: 'REVOKED' } });
      await enter(facilitator);
    }),
    'sem turma de abertura': state(() => Promise.resolve()),
    'turma de abertura com aprovação automática': state(() => onboardingWorkspace()),
    'turma de abertura com aprovação manual': state(async () => {
      const workspaceId = await onboardingWorkspace();
      await h.db.client.onboardingPolicyRevision.create({ data: { workspaceId, revision: 1, mode: 'MANUAL', createdBy: FACILITATOR } });
    }),
    'turma de abertura que exige código': state(() => onboardingWorkspace({ modality: 'SHARED' })),
    'turma de abertura arquivada': state(() => onboardingWorkspace({ status: 'ARCHIVED' })),
    'turma de abertura com e-mail já usado': state(async () => {
      const workspaceId = await onboardingWorkspace();
      await h.db.client.userIdentity.create({ data: { profile: 'CUSTOMER', status: 'ACTIVE', email: APPLICANT_EMAIL, workspaceId } });
    }),
    'solicitação pendente com credencial de consulta': state(async () => {
      await h.db.client.onboardingRequest.createMany({
        skipDuplicates: true,
        data: [{
          id: REQUEST, workspaceId: WORKSPACE, status: 'PENDING', name: 'Pessoa de Contrato', cpf: '52998224725', birthDate: new Date('2000-01-31'),
          email: 'pendente@contrato.test', phone: '11987654321', passwordHash: hash, businessDate: new Date('2026-11-29'), clockRevision: 0,
          statusCredentialHash: hashStatusCredential(STATUS_CREDENTIAL), statusCredentialExpiresAt: new Date(Date.now() + 3_600_000),
        }],
      });
    }),
    'sessão de cliente com conta e extrato': state(async () => {
      await customerAccountWithEntries();
      await enter(customer);
    }),
    'sessão de cliente sem conta': state(() => enter(customerWithoutAccount)),
    'sessão de facilitador com conta do cliente e histórico': state(async () => {
      const accountId = await customerAccountWithEntries();
      // Histórico só de inserção: um bloqueio e um desbloqueio, gravados uma vez por execução.
      if ((await h.db.client.accountStatusChange.count({ where: { accountId } })) === 0) {
        await h.db.client.accountStatusChange.create({ data: { workspaceId: WORKSPACE, accountId, fromStatus: 'ACTIVE', toStatus: 'BLOCKED', justification: 'Uso fora do combinado', changedBy: FACILITATOR } });
        await h.db.client.accountStatusChange.create({ data: { workspaceId: WORKSPACE, accountId, fromStatus: 'BLOCKED', toStatus: 'ACTIVE', justification: 'Liberada após conversa', changedBy: FACILITATOR } });
      }
      await enter(facilitator);
    }),
    'sessão de facilitador com conta do cliente ativa': state(async () => {
      await customerAccountWithEntries('ACTIVE');
      await enter(facilitator);
    }),
    'sessão de facilitador com conta do cliente bloqueada': state(async () => {
      await customerAccountWithEntries('BLOCKED');
      await enter(facilitator);
    }),
    'sessão de facilitador com conta em turma arquivada': state(async () => {
      const db = h.db.client;
      if ((await db.customerAccount.findUnique({ where: { identityId: CUSTOMER_ARCHIVED } })) === null) {
        await db.workspace.upsert({ where: { id: WS_ACCOUNT_ARCHIVED }, create: { id: WS_ACCOUNT_ARCHIVED }, update: { status: 'ACTIVE' } });
        await db.userIdentity.create({ data: { id: CUSTOMER_ARCHIVED, profile: 'CUSTOMER', status: 'ACTIVE', email: 'arquivada@contrato.test', workspaceId: WS_ACCOUNT_ARCHIVED } });
        const opened = await pe.openAccount(WS_ACCOUNT_ARCHIVED, 'STANDARD');
        await db.customerAccount.create({ data: { identityId: CUSTOMER_ARCHIVED, workspaceId: WS_ACCOUNT_ARCHIVED, accountId: opened.id } });
      }
      // Arquivada depois de a conta existir.
      await db.workspace.update({ where: { id: WS_ACCOUNT_ARCHIVED }, data: { status: 'ARCHIVED' } });
      await link(WS_ACCOUNT_ARCHIVED);
      await enter(facilitator);
    }),
    'sessão de facilitador com chave de crédito já usada': state(async () => {
      await customerAccountWithEntries('ACTIVE');
      await enter(facilitator);
      // Crédito real por HTTP com a mesma chave e outro valor; a interação repete a chave com 150.07.
      const response = await fetch(`${server.url}/api/v1/facilitator/workspaces/${WORKSPACE}/customers/${CUSTOMER}/account/educational-credits`, {
        method: 'POST',
        headers: { cookie: context.cookie ?? '', 'x-csrf-token': csrfToken(context.secret), 'content-type': 'application/json', 'idempotency-key': REUSED_KEY },
        body: JSON.stringify({ amount: '1.00', justification: 'Crédito anterior do contrato' }),
      });
      expect([200, 201]).toContain(response.status);
    }),
    'sessão de facilitador com turma preparada': state(async () => {
      await enter(facilitator);
      // Preparação real por HTTP; o identificador criado vai para o caminho da interação (fromProviderState).
      const response = await fetch(`${server.url}/api/v1/facilitator/workspace-preparations`, {
        method: 'POST',
        headers: { cookie: context.cookie ?? '', 'x-csrf-token': csrfToken(context.secret), 'content-type': 'application/json' },
        body: JSON.stringify({ seedId: 'turma-basica', seedVersion: 1, alias: 'turma-relatorio-contrato', modality: 'ISOLATED', customers: 2, initialCredit: '100.00' }),
      });
      expect(response.status).toBe(201);
      const prepared = (await response.json()) as { preparationId: string };
      return { preparationId: prepared.preparationId };
    }),
    'sessão de facilitador com turma reiniciável': state(async () => ({ workspaceId: await resettableWorkspace() })),
    'sessão de facilitador com turma já reiniciada': state(async () => {
      const workspaceId = await resettableWorkspace();
      // Reinício real com a chave do pacto: a interação repete o mesmo pedido.
      const reset = await call('POST', `/facilitator/workspaces/${workspaceId}/reset`, RESET_REQUEST, RESET_KEY);
      return { workspaceId, newWorkspaceId: String((reset['workspace'] as Record<string, unknown>)['workspaceId']) };
    }),
    'sessão de facilitador com turma na revisão inicial': state(async () => {
      await linkedWorkspace(WS_POLICY);
      await linkedWorkspace(WS_CLOCK);
      await enter(facilitator);
    }),
    'sessão de facilitador com política já alterada': state(async () => {
      await linkedWorkspace(WS_POLICY_CONFLICT);
      await h.db.client.onboardingPolicyRevision.createMany({ skipDuplicates: true, data: [{ workspaceId: WS_POLICY_CONFLICT, revision: 1, mode: 'MANUAL', createdBy: FACILITATOR }] });
      await enter(facilitator);
    }),
    'sessão de facilitador com turma arquivada': state(async () => {
      await linkedWorkspace(WS_ARCHIVED, 'ARCHIVED');
      await enter(facilitator);
    }),
    'sessão de facilitador com turmas na configuração educacional inicial': state(async () => {
      for (const id of WS_EDUCATION) {
        await linkedWorkspace(id);
      }
      await enter(facilitator);
    }),
    'sessão de facilitador com configuração educacional já alterada': state(async () => {
      await linkedWorkspace(WS_EDUCATION_CONFLICT);
      await h.db.client.educationalConfigRevision.createMany({
        skipDuplicates: true,
        data: [{ workspaceId: WS_EDUCATION_CONFLICT, revision: 1, catalogVersion: DEFECT_CATALOG.version, mode: 'CONTROLLED', enabledDefectIds: [], createdBy: FACILITATOR }],
      });
      await enter(facilitator);
    }),
    'sessão de facilitador com relógio já alterado': state(async () => {
      await linkedWorkspace(WS_CLOCK_CONFLICT);
      await h.db.client.simulationClockRevision.createMany({
        skipDuplicates: true, data: [{ workspaceId: WS_CLOCK_CONFLICT, revision: 1, businessDate: new Date('2030-01-01'), createdBy: FACILITATOR }],
      });
      await enter(facilitator);
    }),
    'sessão de facilitador com código de inscrição': state(async () => {
      const last = await h.db.client.workspaceEnrollmentCode.findFirst({ where: { workspaceId: WORKSPACE }, orderBy: { revision: 'desc' } });
      if (last?.codeHash == null) {
        await h.db.client.workspaceEnrollmentCode.create({
          data: { workspaceId: WORKSPACE, revision: (last?.revision ?? 0) + 1, codeHash: hashEnrollmentCode('ABCDEFGHJKMN'), createdBy: FACILITATOR },
        });
      }
      await enter(facilitator);
    }),
    'sessão de facilitador com solicitação pendente': state(async () => {
      await onboardingRequest(R_LISTED, 'listada@contrato.test', '111444777');
      await onboardingRequest(R_APPROVE, 'aprovar@contrato.test', '222555888');
      await onboardingRequest(R_REJECT, 'rejeitar@contrato.test', '333666999');
      await enter(facilitator);
    }),
    'sessão de facilitador com turma de uma solicitação': state(async () => {
      await linkedWorkspace(WS_ALL);
      await onboardingRequest('9b000000-0000-4000-8000-000000000006', 'unica@contrato.test', '666999333', 'PENDING', WS_ALL);
      await enter(facilitator);
    }),
    'sessão de facilitador com solicitação já decidida': state(async () => {
      await onboardingRequest(R_DECIDED, 'decidida@contrato.test', '444777111', 'REJECTED');
      await enter(facilitator);
    }),
    'sessão de facilitador com solicitação de e-mail já usado': state(async () => {
      await onboardingRequest(R_TAKEN, TAKEN_EMAIL, '555888222');
      if ((await h.db.client.userIdentity.count({ where: { workspaceId: WORKSPACE, email: TAKEN_EMAIL } })) === 0) {
        await h.db.client.userIdentity.create({ data: { profile: 'CUSTOMER', status: 'ACTIVE', email: TAKEN_EMAIL, workspaceId: WORKSPACE } });
      }
      await enter(facilitator);
    }),
    'sessão de cliente com cadastro aprovado e chaves': state(async () => {
      const keyId = await pixKeyOf(await customerWithRegistration(), 'CPF', CONTRACT_CPF);
      await enter(customer);
      return { keyId };
    }),
    'sessão de cliente sem chaves': state(async () => {
      await customerWithRegistration();
      await enter(customer);
    }),
    'sessão de cliente com chave de e-mail ativa': state(async () => {
      await pixKeyOf(await customerWithRegistration(), 'EMAIL', customer.email);
      await enter(customer);
    }),
    'sessão de cliente com cinco chaves': state(async () => {
      const accountId = await customerWithRegistration();
      for (let i = 0; i < 5; i += 1) {
        await pixKeyOf(accountId, 'RANDOM', randomUUID());
      }
      await enter(customer);
    }),
    'sessão de cliente com conta bloqueada e chave': state(async () => {
      const accountId = await customerWithRegistration();
      const keyId = await pixKeyOf(accountId, 'CPF', CONTRACT_CPF);
      await h.db.client.account.update({ where: { id: accountId }, data: { status: 'BLOCKED' } });
      await enter(customer);
      return { keyId };
    }),
    'sessão de cliente sem cadastro aprovado': state(async () => {
      await extraCustomer(CUSTOMER_UNREGISTERED, customerUnregistered.email);
      await enter(customerUnregistered);
    }),
    'sessão de cliente com chave de cadastro já usada': state(async () => {
      await extraCustomer(CUSTOMER_REPLAY, customerReplay.email);
      await enter(customerReplay);
      // Cadastro real por HTTP com a chave de idempotência; a interação repete a mesma intenção (ou outra, para o conflito).
      const response = await fetch(`${server.url}/api/v1/pix/keys`, {
        method: 'POST',
        headers: { cookie: context.cookie ?? '', 'x-csrf-token': csrfToken(context.secret), 'content-type': 'application/json', 'idempotency-key': REUSED_PIX_KEY },
        body: JSON.stringify({ type: 'RANDOM' }),
      });
      expect([200, 201]).toContain(response.status);
    }),
    'sessão de facilitador com chaves do cliente': state(async () => {
      await pixKeyOf(await customerWithRegistration(), 'CPF', CONTRACT_CPF);
      await enter(facilitator);
    }),
    'sessão de cliente com saldo e chave de destinatário': state(async () => ({ keyRef: await payerAndPayee() })),
    'sessão de cliente com PIX já confirmado': state(async () => {
      const keyRef = await payerAndPayee();
      // Confirmação real por HTTP com a chave de idempotência; a interação repete a mesma intenção (ou outra, para o conflito).
      const response = await fetch(`${server.url}/api/v1/pix/payments`, {
        method: 'POST',
        headers: { cookie: context.cookie ?? '', 'x-csrf-token': csrfToken(context.secret), 'content-type': 'application/json', 'idempotency-key': REUSED_PAYMENT_KEY },
        body: JSON.stringify({ keyType: 'CPF', key: PAYEE_CPF, amount: '2.00', keyRef }),
      });
      expect([200, 201]).toContain(response.status);
      const { paymentId } = (await response.json()) as { paymentId: string };
      return { keyRef, paymentId };
    }),
    'sessão de facilitador com turma de contas bloqueadas por integridade': state(async () => {
      await heldWorkspace();
      await enter(facilitator);
    }),
    'sessão de cliente com bloqueio de integridade': state(async () => {
      await heldWorkspace();
      await enter(customerHeld);
    }),
    'sessão de cliente com bloqueio de integridade e chave de destinatário': state(async () => {
      const keyRef = await heldWorkspace();
      await enter(customerHeld);
      return { keyRef };
    }),
    'sessão de cliente recebedor com chave do pagador': state(async () => {
      await autoParties();
      await enter(customerPayee);
    }),
    'sessão de cliente pagador com solicitação pendente': state(async () => {
      const authorizationId = await requestedAuthorization();
      await enter(customerPayer);
      return { authorizationId };
    }),
    'sessão de cliente recebedor com autorização ativa e competência agendada': state(() => activeAuthorization()),
    'sessão de cliente pagador com notificações entregues': state(async () => {
      // As anteriores ficam lidas: a lista de não lidas tem só a solicitação nova.
      await autoParties();
      await deliverOutbox();
      await call('POST', '/notifications/read-all');
      const authorizationId = await requestedAuthorization();
      await deliverOutbox();
      await enter(customerPayer);
      const notification = await h.db.client.notification.findFirstOrThrow({ where: { identityId: CUSTOMER_PAYER, authorizationId }, select: { id: true } });
      return { notificationId: notification.id };
    }),
    'sessão de facilitador com turmas de processamento': state(async () => {
      for (const id of [WS_SCHED_READ, WS_SCHED_PAUSE, WS_SCHED_RESUME, WS_SCHED_RESCAN]) {
        await linkedWorkspace(id);
      }
      await enter(facilitator);
      await call('POST', `/facilitator/workspaces/${WS_SCHED_PAUSE}/scheduler/resume`);
      await call('POST', `/facilitator/workspaces/${WS_SCHED_RESUME}/scheduler/pause`);
    }),
    'sessão de facilitador com competência suspensa': state(async () => ({ occurrenceId: await suspendedOccurrence() })),
    'sessão de facilitador com competência agendada': state(async () => {
      const { occurrenceId } = await activeAuthorization();
      await enter(facilitator);
      return { occurrenceId };
    }),
    'sessão de facilitador com cliente desativado': state(async () => {
      await h.db.client.userIdentity.update({ where: { id: CUSTOMER }, data: { status: 'DISABLED' } });
      await enter(facilitator);
    }),
  };

  it('a API cumpre o que a interface espera', async () => {
    const verifier = new Verifier({
      provider: 'finbank-v2-api',
      providerBaseUrl: server.url,
      pactUrls: [resolve('test/contract/pacts/finbank-v2-web-finbank-v2-api.json')],
      logLevel: 'error',
      // Só estados que criam identificador devolvem valores para o pacto; os demais não devolvem nada.
      stateHandlers: Object.fromEntries(Object.entries(STATES).map(([name, prepare]) => [name, async (): Promise<Record<string, string> | undefined> => {
        const value = await prepare();
        // Só identificadores criados pelo estado (texto) seguem para o pacto.
        const ids = typeof value === 'object' && value !== null ? Object.entries(value).filter(([, v]) => typeof v === 'string') : [];
        return ids.length === 0 ? undefined : Object.fromEntries(ids);
      }])),
      requestFilter: (request: ProxiedRequest, _response: unknown, next: () => void) => {
        // Escrita sem corpo: o navegador envia tamanho zero; o proxy do Pact, transferência em blocos.
        if (request.headers['content-type'] === undefined) {
          delete request.headers['transfer-encoding'];
          if (request.method === 'POST' || request.method === 'DELETE') {
            request.headers['content-length'] = '0';
          }
        }
        if (request.headers.cookie !== undefined && context.cookie !== null) {
          request.headers.cookie = context.cookie;
        }
        if (request.headers['x-csrf-token'] !== undefined && request.headers['x-csrf-token'] !== WRONG_TOKEN) {
          request.headers['x-csrf-token'] = csrfToken(context.secret);
        }
        next();
      },
    });
    await verifier.verifyProvider();
  }, 120_000);
});

// Sanidade: sem banco de testes a verificação não tem sentido.
it('usa PostgreSQL real', () => {
  expect(inject('databaseUrl')).toMatch(/^postgres/);
});

// Simulação integral: a verificação roda com a guarda de rede dos testes carregada.
it('roda com a guarda de rede ativa', () => {
  expect(networkGuardActive()).toBe(true);
});
