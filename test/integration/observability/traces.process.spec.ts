// Traces (DEV-047) no build real: `node --import dist/telemetry.js dist/main.js` num processo filho, PostgreSQL real e um
// receptor OTLP mínimo em 127.0.0.1 aberto pelo teste. Prova instrumentação automática, spans de domínio, propagação,
// traceId nos logs, sigilo dos atributos e que a falha do exporter não muda operações.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { type AddressInfo, createServer as createNetServer } from 'node:net';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { SPAN_ATTRIBUTES } from '../../../src/observability/attribute-filter.js';
import { Browser, call } from '../authentication/http-support.js';
import { type AuthHarness, authHarness, PASSWORD } from '../authentication/support.js';
import { integrityKit } from '../reconciliation/support.js';

const OUT = resolve('node_modules/.cache/finbank-traces-test');
const JUSTIFICATION = 'Saldo inicial do exercício de traces';
const formatted = (cpf: string) => cpf.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');

interface OtlpSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind?: number;
  readonly attributes?: readonly { readonly key: string; readonly value: Readonly<Record<string, unknown>> }[];
}

const attr = (span: OtlpSpan, key: string): unknown => {
  const value = span.attributes?.find((a) => a.key === key)?.value;
  return value === undefined ? undefined : (value['stringValue'] ?? value['intValue'] ?? value['boolValue'] ?? value['doubleValue']);
};

/** Receptor OTLP/HTTP (JSON) local: guarda os spans, ou simula falha (500) e lentidão (nunca responde). */
class Receiver {
  readonly spans: OtlpSpan[] = [];
  readonly bodies: string[] = [];
  mode: 'ok' | 'error' | 'hang' = 'ok';
  private server: Server | undefined;

  async start(): Promise<string> {
    this.server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
      request.on('end', () => {
        if (this.mode === 'hang') {
          return;
        }
        if (this.mode === 'error') {
          response.writeHead(500).end();
          return;
        }
        this.bodies.push(body);
        const parsed = JSON.parse(body) as { resourceSpans?: { scopeSpans?: { spans?: OtlpSpan[] }[] }[] };
        for (const resource of parsed.resourceSpans ?? []) {
          for (const scope of resource.scopeSpans ?? []) {
            this.spans.push(...(scope.spans ?? []));
          }
        }
        response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      });
    });
    await new Promise<void>((done) => this.server?.listen(0, '127.0.0.1', done));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1/traces`;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((done) => this.server?.close(() => done()));
  }
}

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

interface RunningApi {
  readonly url: string;
  readonly output: string[];
  stop(): Promise<void>;
}

/** API real com o preload de telemetria, como no `npm start` e no Dockerfile. */
async function startApi(endpoint: string): Promise<RunningApi> {
  const port = await freePort();
  const child: ChildProcess = spawn(process.execPath, ['--import', `${OUT}/telemetry.js`, `${OUT}/main.js`], {
    env: {
      PATH: process.env['PATH'] ?? '', DATABASE_URL: inject('appDatabaseUrl'), PORT: String(port), COOKIE_TRANSPORT: 'local-http', LOG_LEVEL: 'info',
      FINBANK_ENVIRONMENT: 'ISOLATED', TRACE_EXPORTER: 'otlp', TRACE_OTLP_ENDPOINT: endpoint,
    },
  });
  const output: string[] = [];
  let errors = '';
  child.stdout?.on('data', (chunk: Buffer) => output.push(...chunk.toString('utf8').split('\n').filter((line) => line !== '')));
  child.stderr?.on('data', (chunk: Buffer) => (errors += chunk.toString('utf8')));
  const deadline = Date.now() + 30_000;
  while (!output.some((line) => line.includes('"event":"app.started"'))) {
    if (child.exitCode !== null || Date.now() > deadline) {
      throw new Error(`API não subiu: ${output.join('\n')} ${errors}`);
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  return {
    url: `http://127.0.0.1:${port}`,
    output,
    stop: async () => {
      const exited = new Promise((done) => child.once('exit', done));
      child.kill('SIGTERM');
      await exited;
    },
  };
}

async function until(check: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      return;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 200));
  }
}

describe('traces no build real (processo filho, PostgreSQL real)', () => {
  let h: AuthHarness;
  let kit: ReturnType<typeof integrityKit>;

  beforeAll(async () => {
    h = await authHarness();
    kit = integrityKit(h);
    rmSync(OUT, { recursive: true, force: true });
    await promisify(execFile)(resolve('node_modules/.bin/tsc'), ['-p', 'tsconfig.build.json', '--outDir', OUT]);
    mkdirSync(OUT, { recursive: true });
    writeFileSync(`${OUT}/package.json`, '{"type":"module"}');
  });

  afterAll(async () => {
    rmSync(OUT, { recursive: true, force: true });
    await h?.close();
  });

  it('instrumentação automática, spans de domínio, propagação, traceId nos logs e só atributos permitidos', async () => {
    const receiver = new Receiver();
    const api = await startApi(await receiver.start());
    try {
      const c = await kit.classroom();
      const desk = await kit.deskOf(c.workspaceId);
      const payer = new Browser(api.url);
      expect((await payer.login(c.payer.person, PASSWORD)).status).toBe(200);
      const facilitator = new Browser(api.url);
      expect((await facilitator.login(desk.person, PASSWORD)).status).toBe(200);

      const parentTrace = randomUUID().replace(/-/g, '');
      const parentSpan = randomUUID().replace(/-/g, '').slice(0, 16);
      const continued = await call(api.url, 'GET', '/api/v1/openapi.json', { headers: { traceparent: `00-${parentTrace}-${parentSpan}-01` } });
      const malformed = await call(api.url, 'GET', '/api/v1/openapi.json', { headers: { traceparent: 'nao-e-um-traceparent' } });
      expect([continued.status, malformed.status]).toEqual([200, 200]);

      const pix = (amount: string) =>
        payer.api('POST', '/pix/payments', { keyType: 'CPF', key: formatted(c.key.value), amount, keyRef: c.key.id }, { 'idempotency-key': `pix-${randomUUID()}` });
      const done = await pix('10.00');
      expect(done.body['status']).toBe('COMPLETED');
      await kit.shiftBalances([[c.payer.accountId, 7n], [c.payee.accountId, -7n]]);
      expect((await facilitator.api('POST', `/facilitator/workspaces/${c.workspaceId}/reconciliations`)).status).toBe(201);
      const held = await facilitator.api('POST', `/facilitator/workspaces/${c.workspaceId}/customers/${c.payer.person.id}/account/educational-credits`,
        { amount: '1.00', justification: JUSTIFICATION }, { 'idempotency-key': `chave-${randomUUID()}` });
      expect(held.body['code']).toBe('INTEGRITY_HOLD');
      expect((await pix('1.00')).body['rejectionReason']).toBe('INTEGRITY_HOLD');
      // Reinício da turma (DEV-075): span com o resultado; credenciais, e-mails, código e chave nunca exportados.
      const resetKey = `reset-${randomUUID()}`;
      const reset = await facilitator.api('POST', `/facilitator/workspaces/${c.workspaceId}/reset`,
        { confirmAlias: c.payer.person.alias, customers: 2, initialCredit: '10.00' }, { 'idempotency-key': resetKey });
      expect(reset.status, JSON.stringify(reset.body)).toBe(201);
      const resetSecrets = [resetKey, c.payer.person.alias ?? '', ...(reset.body['workspace'] as { customers: { email: string; temporaryCredential: string }[] }).customers.flatMap((x) => [x.email, x.temporaryCredential])];

      const names = () => new Set(receiver.spans.map((s) => s.name));
      await until(() => ['auth.login', 'access.authorize', 'payment.execute', 'pix.confirm', 'reconciliation.run', 'workspace.reset'].every((n) => names().has(n))
        && receiver.spans.some((s) => s.traceId === parentTrace));
      const spans = receiver.spans;

      // AC-02: servidor com rota declarada e status; filhos de persistência (pg) no mesmo trace.
      const server = spans.filter((s) => s.kind === 2);
      const pixServer = server.find((s) => attr(s, 'http.route') === '/api/v1/pix/payments' && String(attr(s, 'http.response.status_code')) === '201');
      expect(pixServer, JSON.stringify(server.map((s) => [s.name, s.attributes]))).toBeDefined();
      const persistence = spans.filter((s) => attr(s, 'db.system.name') === 'postgresql' || attr(s, 'db.system') === 'postgresql');
      expect(persistence.length, `spans: ${[...names()].join(', ')}`).toBeGreaterThan(0);
      expect(persistence.some((s) => s.traceId === pixServer?.traceId)).toBe(true);

      // AC-03: domínio com resultado e código, inclusive a recusa por bloqueio de integridade.
      expect(spans.some((s) => s.name === 'auth.login' && attr(s, 'finbank.result') === 'OPENED')).toBe(true);
      expect(spans.some((s) => s.name === 'access.authorize' && attr(s, 'finbank.result') === 'ALLOWED' && attr(s, 'finbank.workspace_id') === c.workspaceId)).toBe(true);
      expect(spans.some((s) => s.name === 'payment.execute' && attr(s, 'finbank.result') === 'EXECUTED' && attr(s, 'finbank.operation_type') === 'TRANSFER')).toBe(true);
      expect(spans.some((s) => s.name === 'payment.execute' && attr(s, 'finbank.code') === 'INTEGRITY_HOLD')).toBe(true);
      expect(spans.some((s) => s.name === 'pix.confirm' && attr(s, 'finbank.result') === 'REJECTED' && attr(s, 'finbank.code') === 'INTEGRITY_HOLD')).toBe(true);
      expect(spans.some((s) => s.name === 'reconciliation.run' && attr(s, 'finbank.result') === 'DIVERGENT' && attr(s, 'finbank.count') !== undefined)).toBe(true);
      expect(pixServer?.attributes?.some((a) => a.key === 'finbank.result')).toBe(true);
      expect(spans.some((s) => s.name === 'workspace.reset' && attr(s, 'finbank.result') === 'RESET' && attr(s, 'finbank.workspace_id') === (reset.body['workspace'] as { workspaceId: string }).workspaceId)).toBe(true);

      // AC-04: traceparent válido continua o trace; malformado é ignorado (trace novo), sem erro.
      const continuedServer = server.find((s) => s.traceId === parentTrace);
      expect(continuedServer?.parentSpanId).toBe(parentSpan);
      expect(spans.some((s) => s.traceId.includes('nao'))).toBe(false);

      // AC-05: o log de acesso traz o traceId do span de servidor.
      const logs = api.output.filter((line) => line.startsWith('{')).map((line) => JSON.parse(line) as Record<string, unknown>);
      const pixLog = logs.find((l) => l['event'] === 'http.request' && l['correlationId'] === done.headers['x-correlation-id']);
      expect(pixLog?.['traceId']).toBe(pixServer?.traceId);
      expect(typeof pixLog?.['spanId']).toBe('string');

      // AC-06: só atributos da lista; nada de segredo, dado pessoal, query, cabeçalho ou SQL.
      for (const span of spans) {
        for (const a of span.attributes ?? []) {
          expect(SPAN_ATTRIBUTES.has(a.key), `${span.name}: ${a.key}`).toBe(true);
        }
      }
      const exported = receiver.bodies.join('\n');
      for (const secret of [PASSWORD, JUSTIFICATION, c.payer.person.email, desk.person.email, c.key.value, formatted(c.key.value), payer.token, 'finbank_session', 'idempotency', 'db.query.text', 'db.statement', 'url.query', 'user_agent', ...resetSecrets]) {
        expect(exported, secret).not.toContain(secret);
      }
    } finally {
      await api.stop();
      await receiver.stop();
    }
  }, 120_000);

  it.each(['fora do ar', 'respondendo 500', 'sem responder'] as const)('exporter %s: crédito e PIX com o mesmo resultado, saldo e auditoria', async (mode) => {
    const receiver = new Receiver();
    let endpoint = await receiver.start();
    if (mode === 'fora do ar') {
      await receiver.stop();
      endpoint = `http://127.0.0.1:${await freePort()}/v1/traces`;
    } else {
      receiver.mode = mode === 'respondendo 500' ? 'error' : 'hang';
    }
    const api = await startApi(endpoint);
    try {
      const c = await kit.classroom();
      const desk = await kit.deskOf(c.workspaceId);
      const facilitator = new Browser(api.url);
      expect((await facilitator.login(desk.person, PASSWORD)).status).toBe(200);
      const payer = new Browser(api.url);
      expect((await payer.login(c.payer.person, PASSWORD)).status).toBe(200);
      const before = { payer: await kit.balance(c.payer.accountId), payee: await kit.balance(c.payee.accountId) };
      const started = Date.now();
      const credit = await facilitator.api('POST', `/facilitator/workspaces/${c.workspaceId}/customers/${c.payer.person.id}/account/educational-credits`,
        { amount: '1.00', justification: JUSTIFICATION }, { 'idempotency-key': `chave-${randomUUID()}` });
      const payment = await payer.api('POST', '/pix/payments', { keyType: 'CPF', key: formatted(c.key.value), amount: '10.00', keyRef: c.key.id }, { 'idempotency-key': `pix-${randomUUID()}` });
      expect([credit.status, payment.status, payment.body['status']]).toEqual([201, 201, 'COMPLETED']);
      // A exportação é em lote e assíncrona: as respostas não esperam o exporter (limite técnico de 2 s por envio).
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(await kit.balance(c.payer.accountId)).toBe(before.payer + 100n - 1_000n);
      expect(await kit.balance(c.payee.accountId)).toBe(before.payee + 1_000n);
      expect(await h.db.client.auditRecord.count({ where: { workspaceId: c.workspaceId, operation: { in: ['EDUCATIONAL_CREDIT', 'PIX_PAYMENT_CONFIRM'] } } })).toBe(2);
      expect(await kit.totals(c.workspaceId)).toMatchObject({ payments: 1 });
    } finally {
      await api.stop();
      if (mode !== 'fora do ar') {
        await receiver.stop();
      }
    }
  }, 120_000);
});
