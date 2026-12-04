// Cópia dos logs por OTLP (DEV-062) no build real: `node --import dist/telemetry.js dist/main.js` num processo filho,
// PostgreSQL real e um receptor OTLP mínimo em 127.0.0.1 aberto pelo teste. Prova que o registro enviado é a mesma linha
// da saída padrão, correlacionado ao trace, sem segredos, e que a falha do envio não muda operações nem a saída padrão.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { type AddressInfo, createServer as createNetServer } from 'node:net';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { Browser } from '../authentication/http-support.js';
import { type AuthHarness, authHarness, PASSWORD } from '../authentication/support.js';
import { integrityKit } from '../reconciliation/support.js';

const OUT = resolve('node_modules/.cache/finbank-logs-test');
const JUSTIFICATION = 'Saldo inicial para a verificação dos logs';
const formatted = (cpf: string) => cpf.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');

interface OtlpValue {
  readonly stringValue?: string;
}
interface OtlpLog {
  readonly body?: OtlpValue;
  readonly severityText?: string;
  readonly traceId?: string;
  readonly attributes?: readonly { readonly key: string; readonly value: OtlpValue }[];
}
interface Received {
  readonly path: string;
  readonly resource: Record<string, string>;
  readonly record: OtlpLog;
}

/** Receptor OTLP/HTTP (JSON) local: guarda logs e spans por caminho, ou simula falha (500) e lentidão (nunca responde). */
class Receiver {
  readonly logs: Received[] = [];
  readonly traceIds = new Set<string>();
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
        const parsed = JSON.parse(body) as {
          resourceLogs?: { resource?: { attributes?: { key: string; value: OtlpValue }[] }; scopeLogs?: { logRecords?: OtlpLog[] }[] }[];
          resourceSpans?: { scopeSpans?: { spans?: { traceId: string }[] }[] }[];
        };
        for (const resource of parsed.resourceLogs ?? []) {
          const attributes = Object.fromEntries((resource.resource?.attributes ?? []).map((a) => [a.key, a.value.stringValue ?? '']));
          for (const scope of resource.scopeLogs ?? []) {
            for (const record of scope.logRecords ?? []) {
              this.logs.push({ path: request.url ?? '', resource: attributes, record });
            }
          }
        }
        for (const resource of parsed.resourceSpans ?? []) {
          for (const scope of resource.scopeSpans ?? []) {
            for (const span of scope.spans ?? []) {
              this.traceIds.add(span.traceId);
            }
          }
        }
        response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      });
    });
    await new Promise<void>((done) => this.server?.listen(0, '127.0.0.1', done));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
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

/** API real com o preload de telemetria e a cópia dos logs ligada, como no arquivo Compose da stack. */
async function startApi(base: string, withTraces: boolean): Promise<RunningApi> {
  const port = await freePort();
  const child: ChildProcess = spawn(process.execPath, ['--import', `${OUT}/telemetry.js`, `${OUT}/main.js`], {
    env: {
      PATH: process.env['PATH'] ?? '', DATABASE_URL: inject('appDatabaseUrl'), PORT: String(port), COOKIE_TRANSPORT: 'local-http', LOG_LEVEL: 'info',
      FINBANK_ENVIRONMENT: 'ISOLATED', LOG_EXPORTER: 'otlp', LOG_OTLP_ENDPOINT: `${base}/v1/logs`,
      ...(withTraces ? { TRACE_EXPORTER: 'otlp', TRACE_OTLP_ENDPOINT: `${base}/v1/traces` } : {}),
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

describe('cópia dos logs por OTLP no build real (processo filho, PostgreSQL real)', () => {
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

  it('mesma linha da saída padrão, com o trace, o serviço e só o nível como atributo; nada de segredo', async () => {
    const receiver = new Receiver();
    const api = await startApi(await receiver.start(), true);
    try {
      const c = await kit.classroom();
      const payer = new Browser(api.url);
      expect((await payer.login(c.payer.person, PASSWORD)).status).toBe(200);
      const done = await payer.api('POST', '/pix/payments', { keyType: 'CPF', key: formatted(c.key.value), amount: '10.00', keyRef: c.key.id }, { 'idempotency-key': `pix-${randomUUID()}` });
      expect(done.body['status']).toBe('COMPLETED');
      const correlation = String(done.headers['x-correlation-id']);
      const pixRecord = (): Received | undefined => receiver.logs.find((l) => String(l.record.body?.stringValue).includes(`"correlationId":"${correlation}"`));
      await until(() => pixRecord() !== undefined && receiver.logs.some((l) => String(l.record.body?.stringValue).includes('"event":"app.started"')));

      const record = pixRecord();
      expect(record?.path).toBe('/v1/logs');
      // O corpo é exatamente a linha da saída padrão.
      expect(api.output).toContain(record?.record.body?.stringValue);
      for (const received of receiver.logs) {
        expect(api.output).toContain(received.record.body?.stringValue);
        expect(received.record.attributes?.map((a) => a.key)).toEqual(['level']);
        expect(received.resource).toMatchObject({ 'service.name': 'finbank-v2-api', 'deployment.environment.name': 'ISOLATED' });
      }
      expect(record?.record.severityText).toBe('info');
      // Correlação: o traceId do registro é o do span de servidor exportado e o mesmo do campo no corpo.
      const line = JSON.parse(String(record?.record.body?.stringValue)) as Record<string, unknown>;
      expect(record?.record.traceId).toBe(line['traceId']);
      await until(() => receiver.traceIds.has(String(line['traceId'])));
      expect(receiver.traceIds.has(String(line['traceId']))).toBe(true);

      const exported = receiver.bodies.join('\n');
      for (const secret of [PASSWORD, c.payer.person.email, c.key.value, formatted(c.key.value), payer.token, 'finbank_session', 'idempotency']) {
        expect(exported, secret).not.toContain(secret);
      }
    } finally {
      await api.stop();
      await receiver.stop();
    }
  }, 120_000);

  it.each(['fora do ar', 'respondendo 500', 'sem responder'] as const)('envio dos logs %s: crédito e PIX com o mesmo resultado; saída padrão inalterada', async (mode) => {
    const receiver = new Receiver();
    let base = await receiver.start();
    if (mode === 'fora do ar') {
      await receiver.stop();
      base = `http://127.0.0.1:${await freePort()}`;
    } else {
      receiver.mode = mode === 'respondendo 500' ? 'error' : 'hang';
    }
    const api = await startApi(base, false);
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
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(await kit.balance(c.payer.accountId)).toBe(before.payer + 100n - 1_000n);
      expect(await kit.balance(c.payee.accountId)).toBe(before.payee + 1_000n);
      expect(await h.db.client.auditRecord.count({ where: { workspaceId: c.workspaceId, operation: { in: ['EDUCATIONAL_CREDIT', 'PIX_PAYMENT_CONFIRM'] } } })).toBe(2);
      // A saída padrão continua com os registros de sempre.
      const correlation = String(payment.headers['x-correlation-id']);
      await until(() => api.output.some((l) => l.includes(`"correlationId":"${correlation}"`)), 5_000);
      expect(api.output.some((l) => l.includes(`"correlationId":"${correlation}"`) && l.includes('"event":"http.request"'))).toBe(true);
      expect(receiver.logs).toEqual([]);
    } finally {
      await api.stop();
      if (mode !== 'fora do ar') {
        await receiver.stop();
      }
    }
  }, 120_000);
});
