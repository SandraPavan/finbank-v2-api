// Logs estruturados (DEV-046) com a API real e PostgreSQL real: formato, acesso HTTP, correlação, resultados de domínio,
// sigilo, cardinalidade e falha do destino sem efeito nas operações.
import { randomUUID } from 'node:crypto';
import { Controller, Get } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { PublicAccess } from '../../../src/http/access-policy.js';
import { JsonLog } from '../../../src/observability/json-log.js';
import { EVENT_LOG } from '../../../src/observability/log.js';
import { Browser, call, type Reply, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness, OTHER_PASSWORD, PASSWORD, type Person } from '../authentication/support.js';
import { type Classroom, integrityKit } from '../reconciliation/support.js';

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const JUSTIFICATION = 'Saldo inicial do exercício de logs';
const ONBOARDING_CPF = '529.982.247-25';
const formatted = (cpf: string) => cpf.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');

/** Só para provar o registro de falha inesperada sem detalhes. */
@Controller('api/v1/test-logs')
@PublicAccess()
class FailingController {
  @Get('boom')
  boom(): never {
    throw new Error('segredo-interno do teste');
  }
}

type Entry = Record<string, unknown>;

describe('logs estruturados (PactumJS, PostgreSQL real)', () => {
  let h: AuthHarness;
  let kit: ReturnType<typeof integrityKit>;
  let server: { app: NestExpressApplication; url: string };
  let output: string[] = [];

  beforeAll(async () => {
    h = await authHarness();
    kit = integrityKit(h);
    server = await startApp({ COOKIE_TRANSPORT: 'local-http', LOG_LEVEL: 'info', FINBANK_ENVIRONMENT: 'ISOLATED' }, [FailingController]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await server?.app.close();
    await h?.close();
  });

  /** Captura o que a API escreve na saída padrão durante `work`. */
  async function captured(work: () => Promise<void>): Promise<Entry[]> {
    output = [];
    const original = process.stdout.write.bind(process.stdout);
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      if (text.startsWith('{"timestamp"')) {
        output.push(text);
        return true;
      }
      return original(chunk, ...(rest as []));
    }));
    await work();
    // A linha de acesso sai ao terminar a resposta: dá tempo ao evento.
    await new Promise((resolve) => setTimeout(resolve, 50));
    vi.restoreAllMocks();
    return output.flatMap((chunk) => chunk.split('\n').filter((line) => line !== '')).map((line) => JSON.parse(line) as Entry);
  }

  async function signedIn(person: Person, password = PASSWORD): Promise<Browser> {
    const browser = new Browser(server.url);
    expect((await browser.login(person, password)).status).toBe(200);
    return browser;
  }

  const requests = (entries: Entry[]) => entries.filter((e) => e['event'] === 'http.request');
  const lineOf = (entries: Entry[], reply: Reply) => requests(entries).find((e) => e['correlationId'] === reply.headers['x-correlation-id']);

  it('jornada completa: formato, uma linha por requisição, resultados de domínio, sigilo e cardinalidade', async () => {
    let c: Classroom | undefined;
    const replies: Record<string, Reply> = {};
    const secrets: string[] = [PASSWORD, OTHER_PASSWORD, JUSTIFICATION, ONBOARDING_CPF, ONBOARDING_CPF.replace(/\D/g, ''), 'finbank_session=', 'finbank_preauth='];
    const entries = await captured(async () => {
      c = await kit.classroom();
      const desk = await kit.deskOf(c.workspaceId);
      secrets.push(c.payer.person.email, c.payee.person.email, desk.person.email, c.key.value, formatted(c.key.value));
      if (c.payer.cpf !== null) {
        secrets.push(c.payer.cpf);
      }

      const wrong = new Browser(server.url);
      replies['loginRefused'] = await wrong.login(c.payer.person, 'senha errada bem longa');
      const payer = await signedIn(c.payer.person);
      secrets.push(payer.token);
      replies['pixDone'] = await payer.api('POST', '/pix/payments', { keyType: 'CPF', key: formatted(c.key.value), amount: '10.00', keyRef: c.key.id }, { 'idempotency-key': `pix-${randomUUID()}` });

      const facilitator = await signedIn(desk.person);
      secrets.push(facilitator.token);
      await kit.shiftBalances([[c.payer.accountId, 7n], [c.payee.accountId, -7n]]);
      replies['reconcile'] = await facilitator.api('POST', `/facilitator/workspaces/${c.workspaceId}/reconciliations`);
      replies['creditHeld'] = await facilitator.api('POST', `/facilitator/workspaces/${c.workspaceId}/customers/${c.payer.person.id}/account/educational-credits`,
        { amount: '1.00', justification: JUSTIFICATION }, { 'idempotency-key': `chave-${randomUUID()}` });
      replies['creditDone'] = await facilitator.api('POST', `/facilitator/workspaces/${c.workspaceId}/customers/${c.bystander.person.id}/account/educational-credits`,
        { amount: '1.00', justification: JUSTIFICATION }, { 'idempotency-key': `chave-${randomUUID()}` });
      replies['pixHeld'] = await payer.api('POST', '/pix/payments', { keyType: 'CPF', key: formatted(c.key.value), amount: '1.00', keyRef: c.key.id }, { 'idempotency-key': `pix-${randomUUID()}` });
      replies['passwordChanged'] = await payer.send('POST', '/password/change', { currentPassword: PASSWORD, newPassword: OTHER_PASSWORD });

      const visitor = new Browser(server.url);
      await visitor.send('GET', '/csrf');
      replies['onboarding'] = await visitor.api('POST', '/onboarding/requests', {
        alias: c.payer.person.alias, name: 'Pessoa Fictícia dos Logs', cpf: ONBOARDING_CPF, birthDate: '1990-05-17', email: `logs-${randomUUID()}@example.test`,
        phone: '(11) 98765-4321', password: PASSWORD,
      });
      replies['unmatched'] = await call(server.url, 'GET', `/api/v1/rota-que-nao-existe/${randomUUID()}`);
      replies['unsupported'] = await call(server.url, 'POST', '/api/v1/auth/csrf', { raw: 'texto', headers: { 'content-type': 'text/plain' } });
      replies['boomInvalidCorrelation'] = await call(server.url, 'GET', '/api/v1/test-logs/boom', { headers: { 'x-correlation-id': 'x' } });
      replies['boomValidCorrelation'] = await call(server.url, 'GET', '/api/v1/test-logs/boom', { headers: { 'x-correlation-id': 'corr-dev046-recebida' } });
    });
    const classroom = c as Classroom;

    // AC-01: todas as linhas no formato, com os campos fixos.
    expect(entries.length).toBeGreaterThan(10);
    for (const entry of entries) {
      expect(entry).toMatchObject({ service: 'finbank-v2-api', environment: 'ISOLATED' });
      expect(String(entry['timestamp'])).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(['debug', 'info', 'warn', 'error']).toContain(entry['level']);
      expect(entry).not.toHaveProperty('traceId');
    }

    // AC-02 e AC-03: uma linha por requisição, com a correlação da resposta.
    for (const [name, reply] of Object.entries(replies)) {
      const line = lineOf(entries, reply);
      expect(line, name).toBeDefined();
      expect(line?.['status'], name).toBe(reply.status);
      expect(typeof line?.['durationMs'], name).toBe('number');
    }
    expect(replies['boomValidCorrelation']?.headers['x-correlation-id']).toBe('corr-dev046-recebida');
    expect(replies['boomInvalidCorrelation']?.headers['x-correlation-id']).not.toBe('x');
    expect(requests(entries).some((e) => e['correlationId'] === 'x')).toBe(false);

    // AC-04: resultados de domínio e recusas com código.
    expect(lineOf(entries, replies['loginRefused'] as Reply)).toMatchObject({ method: 'POST', route: '/api/v1/auth/customer/login', status: 401, code: 'AUTH_INVALID_CREDENTIALS' });
    expect(lineOf(entries, replies['pixDone'] as Reply)).toMatchObject({ route: '/api/v1/pix/payments', status: 201, result: 'COMPLETED', modality: 'PIX_KEY', workspaceId: classroom.workspaceId });
    expect(lineOf(entries, replies['pixHeld'] as Reply)).toMatchObject({ status: 201, result: 'REJECTED', code: 'INTEGRITY_HOLD' });
    expect(lineOf(entries, replies['reconcile'] as Reply)).toMatchObject({
      route: '/api/v1/facilitator/workspaces/:workspaceId/reconciliations', status: 201, result: 'DIVERGENT', count: 2, workspaceId: classroom.workspaceId,
    });
    expect(lineOf(entries, replies['creditHeld'] as Reply)).toMatchObject({ status: 409, code: 'INTEGRITY_HOLD', workspaceId: classroom.workspaceId });
    expect(lineOf(entries, replies['creditDone'] as Reply)).toMatchObject({ status: 201, result: 'CREDITED' });
    expect(lineOf(entries, replies['onboarding'] as Reply)).toMatchObject({ route: '/api/v1/onboarding/requests', status: 201 });
    expect(lineOf(entries, replies['unsupported'] as Reply)).toMatchObject({ status: 415, code: 'UNSUPPORTED_MEDIA_TYPE', route: 'unmatched' });
    expect(lineOf(entries, replies['boomValidCorrelation'] as Reply)).toMatchObject({ level: 'error', status: 500, code: 'INTERNAL_ERROR' });
    const unexpected = entries.filter((e) => e['event'] === 'http.unexpected_error');
    expect(unexpected).toHaveLength(2);
    expect(unexpected[1]).toMatchObject({ errorType: 'Error', correlationId: 'corr-dev046-recebida', level: 'error' });

    // AC-06: rota declarada, nunca a URL; identificadores só em campos próprios.
    expect(lineOf(entries, replies['unmatched'] as Reply)).toMatchObject({ route: 'unmatched', status: 404 });
    for (const entry of requests(entries)) {
      expect(String(entry['route'])).not.toMatch(UUID);
      expect(String(entry['event'])).toBe('http.request');
    }

    // AC-05: nada de segredo ou dado pessoal em nenhuma linha.
    const text = entries.map((e) => JSON.stringify(e)).join('\n');
    for (const secret of secrets) {
      expect(text, secret).not.toContain(secret);
    }
    expect(text).not.toContain('segredo-interno');
    expect(text).not.toMatch(/@example\.test|"password"|justification|"amount"|"cookie"|x-csrf-token/i);
  });
});

describe('falha do destino dos logs (PostgreSQL real)', () => {
  let h: AuthHarness;
  let kit: ReturnType<typeof integrityKit>;
  let server: { app: NestExpressApplication; url: string };
  const sink = vi.fn((): void => {
    throw new Error('EPIPE');
  });

  beforeAll(async () => {
    h = await authHarness();
    kit = integrityKit(h);
    const broken = new JsonLog({ level: 'info', environment: 'ISOLATED', sink });
    server = await startApp({ COOKIE_TRANSPORT: 'local-http' }, [FailingController], [[EVENT_LOG, broken]]);
  });

  afterAll(async () => {
    await server?.app.close();
    await h?.close();
  });

  it('crédito e PIX terminam com o mesmo resultado, saldo e auditoria, e a API segue respondendo', async () => {
    const c = await kit.classroom();
    const desk = await kit.deskOf(c.workspaceId);
    const facilitator = new Browser(server.url);
    expect((await facilitator.login(desk.person, PASSWORD)).status).toBe(200);
    const payer = new Browser(server.url);
    expect((await payer.login(c.payer.person, PASSWORD)).status).toBe(200);
    const before = { payer: await kit.balance(c.payer.accountId), payee: await kit.balance(c.payee.accountId) };

    const credit = await facilitator.api('POST', `/facilitator/workspaces/${c.workspaceId}/customers/${c.payer.person.id}/account/educational-credits`,
      { amount: '1.00', justification: JUSTIFICATION }, { 'idempotency-key': `chave-${randomUUID()}` });
    const pix = await payer.api('POST', '/pix/payments', { keyType: 'CPF', key: formatted(c.key.value), amount: '10.00', keyRef: c.key.id }, { 'idempotency-key': `pix-${randomUUID()}` });

    expect(credit.status).toBe(201);
    expect(pix.status).toBe(201);
    expect(pix.body['status']).toBe('COMPLETED');
    expect(await kit.balance(c.payer.accountId)).toBe(before.payer + 100n - 1_000n);
    expect(await kit.balance(c.payee.accountId)).toBe(before.payee + 1_000n);
    expect(await h.db.client.auditRecord.count({ where: { workspaceId: c.workspaceId, operation: { in: ['EDUCATIONAL_CREDIT', 'PIX_PAYMENT_CONFIRM'] } } })).toBe(2);
    expect(await kit.totals(c.workspaceId)).toMatchObject({ payments: 1 });
    expect(sink).toHaveBeenCalled();
    expect((await call(server.url, 'GET', '/api/v1/openapi.json')).status).toBe(200);
    // O registro de falha inesperada acontece antes da resposta: mesmo com o destino falhando, sai o Problem Details.
    const boom = await call(server.url, 'GET', '/api/v1/test-logs/boom');
    expect([boom.status, boom.body['code']]).toEqual([500, 'INTERNAL_ERROR']);
  });
});
