// Métricas da API (DEV-063) no build real: `node --import dist/telemetry.js dist/main.js` num processo filho, PostgreSQL
// real e um receptor OTLP local em 127.0.0.1 aberto pelo teste. Prova os contadores contra operações reais (PIX concluído,
// recusado e repetido, crédito, preparação de turma, recusas por integridade), a duração HTTP pela rota declarada, só
// atributos da lista e nenhum identificador no que foi enviado, e que a falha do envio não muda as operações.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer as createNetServer } from 'node:net';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { Browser } from '../authentication/http-support.js';
import { type AuthHarness, authHarness, PASSWORD } from '../authentication/support.js';
import { integrityKit } from '../reconciliation/support.js';
import { ALLOWED_METRIC_ATTRIBUTES, MetricsReceiver } from './metrics-support.js';

const OUT = resolve('node_modules/.cache/finbank-metrics-test');
const JUSTIFICATION = 'Saldo inicial para a verificação das métricas';
const API = 'finbank-v2-api';
const formatted = (cpf: string) => cpf.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');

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

/** API real com o preload de telemetria e as métricas ligadas, como no arquivo Compose da stack. */
async function startApi(endpoint: string): Promise<RunningApi> {
  const port = await freePort();
  const child: ChildProcess = spawn(process.execPath, ['--import', `${OUT}/telemetry.js`, `${OUT}/main.js`], {
    env: {
      PATH: process.env['PATH'] ?? '', DATABASE_URL: inject('appDatabaseUrl'), PORT: String(port), COOKIE_TRANSPORT: 'local-http', LOG_LEVEL: 'info',
      FINBANK_ENVIRONMENT: 'ISOLATED', METRIC_EXPORTER: 'otlp', METRIC_OTLP_ENDPOINT: `${endpoint}/v1/metrics`,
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

async function until(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      return false;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  }
  return true;
}

describe('métricas da API no build real (processo filho, PostgreSQL real)', () => {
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

  it('contadores conferidos contra operações reais; só atributos da lista; nada de identificador', async () => {
    const receiver = new MetricsReceiver();
    const api = await startApi(await receiver.start());
    try {
      // Processo (DEV-064) e zeros (DEV-086): já no primeiro envio, antes de qualquer pedido, a memória e a CPU (sinal de
      // vida) e os contadores da API em zero, para a primeira operação já contar como aumento no Prometheus.
      expect(await until(() => receiver.bodies.length > 0, 25_000)).toBe(true);
      const first = receiver.points(API);
      const isProcess = (name: string) => name.startsWith('finbank.process.');
      expect(first.filter((p) => isProcess(p.name)).map((p) => p.name).sort()).toEqual(['finbank.process.cpu.time', 'finbank.process.memory']);
      expect(first.filter((p) => isProcess(p.name)).every((p) => Object.keys(p.attributes).length === 0 && p.value > 0)).toBe(true);
      const zeros = first.filter((p) => !isProcess(p.name));
      expect([...new Set(zeros.map((p) => p.name))].sort()).toEqual(['finbank.educational_credits', 'finbank.integrity.refusals', 'finbank.persistence.failures', 'finbank.pix.payments', 'finbank.workspace.preparations']);
      expect(zeros.every((p) => p.value === 0)).toBe(true);
      expect(zeros.filter((p) => p.name === 'finbank.pix.payments')).toHaveLength(21);
      const c = await kit.classroom();
      const desk = await kit.deskOf(c.workspaceId);
      const facilitator = new Browser(api.url);
      expect((await facilitator.login(desk.person, PASSWORD)).status).toBe(200);
      const payer = new Browser(api.url);
      expect((await payer.login(c.payer.person, PASSWORD)).status).toBe(200);
      const base = `/facilitator/workspaces/${c.workspaceId}`;
      const credit = (personId: string) => facilitator.api('POST', `${base}/customers/${personId}/account/educational-credits`, { amount: '1.00', justification: JUSTIFICATION }, { 'idempotency-key': `chave-${randomUUID()}` });
      const pix = (amount: string, idem = `pix-${randomUUID()}`) => payer.api('POST', '/pix/payments', { keyType: 'CPF', key: formatted(c.key.value), amount, keyRef: c.key.id }, { 'idempotency-key': idem });

      expect((await credit(c.bystander.person.id)).status).toBe(201);
      const idem = `pix-${randomUUID()}`;
      expect((await pix('10.00', idem)).body['status']).toBe('COMPLETED');
      // Repetição idempotente: mesmo resultado, sem contar de novo.
      expect((await pix('10.00', idem)).body['status']).toBe('COMPLETED');
      expect((await pix('50000.00')).body).toMatchObject({ status: 'REJECTED', rejectionReason: 'INSUFFICIENT_FUNDS' });
      const alias = `turma-metricas-${randomUUID().slice(0, 8)}`;
      expect((await facilitator.api('POST', '/facilitator/workspace-preparations', { seedId: 'turma-basica', seedVersion: 1, alias, modality: 'ISOLATED', customers: 1, initialCredit: '10.00' })).status).toBe(201);
      // Divergência no total da turma: congela; crédito e PIX barrados pela integridade.
      await kit.shiftBalances([[c.payee.accountId, 7n]]);
      expect((await facilitator.api('POST', `${base}/reconciliations`)).status).toBe(201);
      expect((await credit(c.bystander.person.id)).status).toBe(409);
      expect((await pix('1.00')).body).toMatchObject({ status: 'REJECTED', rejectionReason: 'INTEGRITY_HOLD' });

      // Envio periódico (15 s): espera o envio que já contém a última operação.
      expect(await until(() => receiver.value(API, 'finbank.integrity.refusals', { 'finbank.operation_type': 'PIX_PAYMENT' }) === 1, 25_000)).toBe(true);
      expect(receiver.paths.every((p) => p === '/v1/metrics')).toBe(true);
      expect(receiver.value(API, 'finbank.pix.payments', { 'finbank.result': 'COMPLETED', 'finbank.reason': 'NONE', 'finbank.modality': 'PIX_KEY' })).toBe(1);
      expect(receiver.value(API, 'finbank.pix.payments', { 'finbank.result': 'REJECTED', 'finbank.reason': 'INSUFFICIENT_FUNDS', 'finbank.modality': 'PIX_KEY' })).toBe(1);
      expect(receiver.value(API, 'finbank.pix.payments', { 'finbank.result': 'REJECTED', 'finbank.reason': 'INTEGRITY_HOLD', 'finbank.modality': 'PIX_KEY' })).toBe(1);
      expect(receiver.value(API, 'finbank.educational_credits', { 'finbank.result': 'CREDITED' })).toBe(1);
      expect(receiver.value(API, 'finbank.educational_credits', { 'finbank.result': 'INTEGRITY_HOLD' })).toBe(1);
      expect(receiver.value(API, 'finbank.integrity.refusals', { 'finbank.operation_type': 'EDUCATIONAL_CREDIT' })).toBe(1);
      expect(receiver.value(API, 'finbank.workspace.preparations', { 'finbank.result': 'PREPARED' })).toBe(1);
      // Duração HTTP: rota declarada e classe de status; quatro confirmações de PIX (uma repetida), todas 201.
      expect(receiver.value(API, 'finbank.http.server.request.duration', { 'http.request.method': 'POST', 'http.route': '/api/v1/pix/payments', 'http.response.status_class': '2xx' })).toBe(4);
      expect(receiver.points(API, 'finbank.http.server.request.duration').map((p) => p.attributes['http.route'])).not.toContain(`/api/v1/facilitator/workspaces/${c.workspaceId}/reconciliations`);

      const points = receiver.points(API);
      expect(points.every((p) => Object.keys(p.attributes).every((key) => ALLOWED_METRIC_ATTRIBUTES.has(key)))).toBe(true);
      expect(points.every((p) => p.name.startsWith('finbank.'))).toBe(true);
      expect(points[0]?.resource).toEqual({ 'service.name': API, 'deployment.environment.name': 'ISOLATED' });
      const exported = receiver.bodies.join('\n');
      for (const secret of [PASSWORD, c.workspaceId, c.payer.person.email, c.payer.person.id, c.key.value, formatted(c.key.value), c.key.id, alias, 'idempotency']) {
        expect(exported, secret).not.toContain(secret);
      }
    } finally {
      await api.stop();
      await receiver.stop();
    }
  }, 120_000);

  it.each(['fora do ar', 'respondendo 500', 'sem responder'] as const)('envio das métricas %s: crédito e PIX com o mesmo resultado', async (mode) => {
    const receiver = new MetricsReceiver();
    let base = await receiver.start();
    if (mode === 'fora do ar') {
      await receiver.stop();
      base = `http://127.0.0.1:${await freePort()}`;
    } else {
      receiver.mode = mode === 'respondendo 500' ? 'error' : 'hang';
    }
    const api = await startApi(base);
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
      expect(receiver.bodies).toEqual([]);
    } finally {
      await api.stop();
      if (mode !== 'fora do ar') {
        await receiver.stop();
      }
    }
  }, 120_000);
});
