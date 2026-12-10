// Worker no build real (DEV-056): `node --import dist/telemetry-worker.js dist/worker.js` num processo filho, pelo usuário
// de execução, com um receptor OTLP mínimo em 127.0.0.1 aberto pelo teste. Prova configuração recusada sem ecoar valores,
// batimento e healthcheck, pagamento da ocorrência DUE pelo PaymentExecution (DEV-057), ciclo imediato pedido pela
// varredura com a correlação dela nos spans e no log, falha do exportador sem mudar o processamento e encerramento
// ordenado por SIGTERM. Desde a DEV-063, as métricas do worker (ciclos, execuções, outbox, filas e idade do ciclo).
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness } from '../authentication/support.js';
import { ALLOWED_METRIC_ATTRIBUTES, MetricsReceiver } from '../observability/metrics-support.js';
import { authorizationKit, formattedCpf } from './support.js';

const OUT = resolve('node_modules/.cache/finbank-worker-test');
const run = promisify(execFile);

interface OtlpSpan {
  readonly name: string;
  readonly attributes?: readonly { readonly key: string; readonly value: Readonly<Record<string, unknown>> }[];
}
const attr = (span: OtlpSpan, key: string): unknown => {
  const value = span.attributes?.find((a) => a.key === key)?.value;
  return value === undefined ? undefined : (value['stringValue'] ?? value['intValue']);
};

/** Receptor OTLP/HTTP local: guarda spans ou responde 500. */
class Receiver {
  readonly spans: OtlpSpan[] = [];
  readonly services: string[] = [];
  mode: 'ok' | 'error' = 'ok';
  private server: Server | undefined;

  async start(): Promise<string> {
    this.server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
      request.on('end', () => {
        if (this.mode === 'error') {
          response.writeHead(500).end();
          return;
        }
        const parsed = JSON.parse(body) as { resourceSpans?: { resource?: { attributes?: OtlpSpan['attributes'] }; scopeSpans?: { spans?: OtlpSpan[] }[] }[] };
        for (const resource of parsed.resourceSpans ?? []) {
          const service = resource.resource?.attributes?.find((a) => a.key === 'service.name')?.value['stringValue'];
          if (typeof service === 'string') {
            this.services.push(service);
          }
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

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) {
      return false;
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  return true;
}

interface RunningWorker {
  readonly child: ChildProcess;
  readonly output: string[];
  readonly errors: () => string;
}

function startWorker(env: Record<string, string>, temp: string): RunningWorker {
  const child = spawn(process.execPath, ['--import', `${OUT}/telemetry-worker.js`, `${OUT}/worker.js`], {
    env: { PATH: process.env['PATH'] ?? '', TMPDIR: temp, ...env },
  });
  const output: string[] = [];
  let errors = '';
  child.stdout?.on('data', (chunk: Buffer) => output.push(...chunk.toString('utf8').split('\n').filter((line) => line !== '')));
  child.stderr?.on('data', (chunk: Buffer) => (errors += chunk.toString('utf8')));
  return { child, output, errors: () => errors };
}

describe('worker no build real (processo filho, PostgreSQL real)', () => {
  let h: AuthHarness;
  let server: { app: NestExpressApplication; url: string };
  let kit: ReturnType<typeof authorizationKit>;
  let temp: string;

  beforeAll(async () => {
    h = await authHarness();
    server = await startApp({ COOKIE_TRANSPORT: 'local-http' });
    kit = authorizationKit(h, () => server);
    temp = mkdtempSync(join(tmpdir(), 'finbank-worker-'));
    rmSync(OUT, { recursive: true, force: true });
    await run(resolve('node_modules/.bin/tsc'), ['-p', 'tsconfig.build.json', '--outDir', OUT]);
    mkdirSync(OUT, { recursive: true });
    writeFileSync(`${OUT}/package.json`, '{"type":"module"}');
  });

  afterAll(async () => {
    rmSync(OUT, { recursive: true, force: true });
    rmSync(temp, { recursive: true, force: true });
    await server?.app.close();
    await h?.close();
  });

  it('configuração inválida: sai com 1, sem ecoar valores nem credenciais', async () => {
    const worker = startWorker({ DATABASE_URL: inject('appDatabaseUrl'), WORKER_LEASE_SECONDS: '999999' }, temp);
    const code = await new Promise<number | null>((done) => worker.child.once('exit', done));
    expect(code).toBe(1);
    const text = `${worker.output.join('\n')}${worker.errors()}`;
    expect(text).toContain('WORKER_LEASE_SECONDS');
    expect(text).not.toContain('999999');
    expect(text).not.toContain(inject('appDatabaseUrl'));
    expect(text).toContain('"service":"finbank-v2-worker"');
  });

  it('recuperação (DEV-058) fora do limite: sai com 1, sem ecoar o valor', async () => {
    const worker = startWorker({ DATABASE_URL: inject('appDatabaseUrl'), WORKER_RECOVERY_WINDOW_SECONDS: '987654' }, temp);
    const code = await new Promise<number | null>((done) => worker.child.once('exit', done));
    expect(code).toBe(1);
    const text = `${worker.output.join('\n')}${worker.errors()}`;
    expect(text).toContain('WORKER_RECOVERY_WINDOW_SECONDS');
    expect(text).not.toContain('987654');
  });

  it('outbox (DEV-059) fora do limite: sai com 1, sem ecoar o valor', async () => {
    const worker = startWorker({ DATABASE_URL: inject('appDatabaseUrl'), WORKER_OUTBOX_BATCH: '876543' }, temp);
    const code = await new Promise<number | null>((done) => worker.child.once('exit', done));
    expect(code).toBe(1);
    const text = `${worker.output.join('\n')}${worker.errors()}`;
    expect(text).toContain('WORKER_OUTBOX_BATCH');
    expect(text).not.toContain('876543');
  });

  it('sobe, bate, processa o pedido da varredura com a correlação dela, sobrevive ao exportador falhando e para com SIGTERM', async () => {
    const receiver = new Receiver();
    const endpoint = await receiver.start();
    const s = await kit.scenario();
    const receiverBrowser = await kit.signedIn(s.receiver.person);
    const payerBrowser = await kit.signedIn(s.payer.person);
    const desk = await kit.facilitatorOf(s.workspaceId);
    await kit.setClock(desk, s.workspaceId, '2027-01-01');
    const created = await receiverBrowser.api('POST', '/pix/automatic/authorizations', {
      payerKeyType: 'CPF', payerKey: formattedCpf(s.payerKey.value), description: 'Assinatura', defaultAmount: '10.00', suggestedLimit: '20.00', dueDay: 5, startDate: '2027-01-10',
    }, { 'idempotency-key': `worker-${randomUUID()}` });
    const authorizationId = created.body['authorizationId'] as string;
    expect((await payerBrowser.api('POST', `/pix/automatic/authorizations/${authorizationId}/approve`, { approvedLimit: '15.00' })).status).toBe(200);
    await kit.credit(desk, s.workspaceId, s.payer, '50.00');
    await kit.setClock(desk, s.workspaceId, '2027-02-05');
    const completed = async () => h.db.client.pixAutomaticOccurrence.count({ where: { workspaceId: s.workspaceId, status: 'COMPLETED' } });

    const worker = startWorker({
      DATABASE_URL: inject('appDatabaseUrl'), FINBANK_ENVIRONMENT: 'ISOLATED', LOG_LEVEL: 'info', TRACE_EXPORTER: 'otlp', TRACE_OTLP_ENDPOINT: endpoint,
      // Ciclo periódico de 1 h: depois do primeiro, só o pedido da varredura explica um ciclo novo.
      WORKER_CYCLE_SECONDS: '3600', WORKER_WAKE_POLL_MS: '100',
    }, temp);
    try {
      expect(await until(() => worker.output.some((l) => l.includes('"event":"worker.started"'))), worker.errors()).toBe(true);
      // Batimento: o healthcheck do container passa com o mesmo diretório temporário.
      expect(await until(async () => {
        try {
          await run(process.execPath, [`${OUT}/worker-healthcheck.js`], { env: { PATH: process.env['PATH'] ?? '', TMPDIR: temp } });
          return true;
        } catch {
          return false;
        }
      }, 10_000)).toBe(true);
      // Primeiro ciclo (partida): paga a ocorrência DUE de fevereiro e libera a reivindicação.
      expect(await until(async () => (await completed()) === 1)).toBe(true);
      expect(await h.db.client.pixAutomaticClaim.count({ where: { workspaceId: s.workspaceId, releasedAt: null } })).toBe(0);
      // Outbox (DEV-059): o próprio laço entrega os eventos da turma; a conclusão chega às duas partes.
      expect(await until(async () => (await h.db.client.outboxEvent.count({ where: { workspaceId: s.workspaceId, status: { not: 'PROCESSED' } } })) === 0)).toBe(true);
      expect((await h.db.client.notification.findMany({ where: { workspaceId: s.workspaceId, type: 'OCCURRENCE_COMPLETED' } })).map((n) => n.identityId).sort())
        .toEqual([s.payer.person.id, s.receiver.person.id].sort());
      expect(await until(() => worker.output.some((l) => l.includes('"event":"worker.outbox"') && l.includes('"result":"PROCESSED"')))).toBe(true);
      expect(await until(() => receiver.spans.some((span) => span.name === 'outbox.deliver' && attr(span, 'finbank.workspace_id') === s.workspaceId && attr(span, 'finbank.result') === 'PROCESSED'))).toBe(true);

      // O exportador falha: o processamento segue igual (março vence e é pago pelo ciclo pedido pela varredura).
      receiver.mode = 'error';
      await kit.setClock(desk, s.workspaceId, '2027-03-05');
      const rescan = await desk.api('POST', `/facilitator/workspaces/${s.workspaceId}/scheduler/rescan`, {});
      expect(rescan.status).toBe(200);
      const correlation = rescan.headers['x-correlation-id'] as string;
      expect(await until(async () => (await h.db.client.pixAutomaticWorkspaceCycle.findUnique({ where: { workspaceId: s.workspaceId } }))?.lastCorrelationId === correlation)).toBe(true);
      expect(await until(async () => (await completed()) === 2)).toBe(true);
      receiver.mode = 'ok';
      await kit.setClock(desk, s.workspaceId, '2027-04-05');
      const again = await desk.api('POST', `/facilitator/workspaces/${s.workspaceId}/scheduler/rescan`, {});
      const second = again.headers['x-correlation-id'] as string;
      expect(await until(() => receiver.spans.some((span) => span.name === 'pix.automatic.claim' && attr(span, 'finbank.correlation_id') === second))).toBe(true);
      const cycle = receiver.spans.find((span) => span.name === 'pix.automatic.cycle' && attr(span, 'finbank.correlation_id') === second);
      expect(cycle && attr(cycle, 'finbank.workspace_id')).toBe(s.workspaceId);
      expect(await until(() => receiver.spans.some((span) => span.name === 'pix.automatic.execute' && attr(span, 'finbank.correlation_id') === second))).toBe(true);
      const execute = receiver.spans.find((span) => span.name === 'pix.automatic.execute' && attr(span, 'finbank.correlation_id') === second);
      const april = await h.db.client.pixAutomaticOccurrence.findFirst({ where: { workspaceId: s.workspaceId, competence: '2027-04' } });
      expect(execute && { result: attr(execute, 'finbank.result'), operation: attr(execute, 'finbank.operation_id') }).toEqual({ result: 'COMPLETED', operation: april?.operationId });
      expect(worker.output.some((l) => l.includes('"event":"worker.execution"') && l.includes('"result":"COMPLETED"') && l.includes(second))).toBe(true);
      expect(receiver.services).toContain('finbank-v2-worker');
      expect(worker.output.some((l) => l.includes('"event":"worker.cycle"') && l.includes(correlation) && l.includes(s.workspaceId))).toBe(true);
    } finally {
      const exited = new Promise<number | null>((done) => worker.child.once('exit', done));
      worker.child.kill('SIGTERM');
      expect(await exited).toBe(0);
      await receiver.stop();
    }
    expect(worker.output.at(-1)).toContain('"event":"worker.stopped"');
    // Sem dados pessoais nem segredos nos logs e nos spans.
    const text = `${worker.output.join('\n')}${JSON.stringify(receiver.spans)}`;
    for (const secret of [s.receiver.person.email, s.payer.person.email, s.payerKey.value, inject('appDatabaseUrl')]) {
      expect(text).not.toContain(secret);
    }
    // Três competências pagas uma única vez cada: crédito de 50,00 menos 3 × 10,00 no pagador, 30,00 no recebedor.
    expect(await completed()).toBe(3);
    const balance = async (accountId: string) => (await h.db.client.account.findUnique({ where: { id: accountId } }))?.balanceCents;
    expect([await balance(s.payer.accountId), await balance(s.receiver.accountId)]).toEqual([2000n, 3000n]);
    expect(await h.db.client.paymentOperation.count({ where: { workspaceId: s.workspaceId, type: 'TRANSFER' } })).toBe(3);
  });

  it('métricas (DEV-063): ciclos, execução paga, entrega da outbox, filas e idade do ciclo, sem turma nem identificador', async () => {
    const receiver = new MetricsReceiver();
    const endpoint = await receiver.start();
    const s = await kit.scenario();
    const receiverBrowser = await kit.signedIn(s.receiver.person);
    const payerBrowser = await kit.signedIn(s.payer.person);
    const desk = await kit.facilitatorOf(s.workspaceId);
    await kit.setClock(desk, s.workspaceId, '2027-01-01');
    const created = await receiverBrowser.api('POST', '/pix/automatic/authorizations', {
      payerKeyType: 'CPF', payerKey: formattedCpf(s.payerKey.value), description: 'Assinatura', defaultAmount: '10.00', suggestedLimit: '20.00', dueDay: 5, startDate: '2027-01-10',
    }, { 'idempotency-key': `worker-${randomUUID()}` });
    const authorizationId = created.body['authorizationId'] as string;
    expect((await payerBrowser.api('POST', `/pix/automatic/authorizations/${authorizationId}/approve`, { approvedLimit: '15.00' })).status).toBe(200);
    await kit.credit(desk, s.workspaceId, s.payer, '50.00');
    await kit.setClock(desk, s.workspaceId, '2027-02-05');

    const worker = startWorker({
      DATABASE_URL: inject('appDatabaseUrl'), FINBANK_ENVIRONMENT: 'ISOLATED', LOG_LEVEL: 'warn', METRIC_EXPORTER: 'otlp', METRIC_OTLP_ENDPOINT: `${endpoint}/v1/metrics`,
      WORKER_CYCLE_SECONDS: '3600', WORKER_WAKE_POLL_MS: '100',
    }, temp);
    const WORKER = 'finbank-v2-worker';
    try {
      // Primeiro ciclo (partida) paga fevereiro; o laço entrega os eventos; o envio periódico (15 s) leva os totais.
      expect(await until(() => receiver.value(WORKER, 'finbank.pix_automatic.executions', { 'finbank.result': 'COMPLETED', 'finbank.reason': 'NONE' }) >= 1
        && receiver.value(WORKER, 'finbank.outbox.deliveries', { 'finbank.result': 'PROCESSED' }) >= 1, 30_000), worker.errors()).toBe(true);
      expect(receiver.value(WORKER, 'finbank.worker.cycles', { 'finbank.result': 'DONE' })).toBeGreaterThanOrEqual(1);
      expect(receiver.points(WORKER, 'finbank.backlog').map((p) => p.attributes['finbank.queue']).sort()).toEqual(['OCCURRENCE_DUE', 'OCCURRENCE_SUSPENDED', 'OUTBOX_PENDING', 'OUTBOX_RETRY']);
      // Processo (DEV-064): memória e CPU sem atributos, sinal de vida do worker no dashboard.
      expect(receiver.points(WORKER, 'finbank.process.memory').map((p) => [p.attributes, p.value > 1_000_000])).toEqual([[{}, true]]);
      expect(receiver.points(WORKER, 'finbank.process.cpu.time').map((p) => [p.attributes, p.value > 0])).toEqual([[{}, true]]);
      // Iniciado em zero na partida (DEV-086): o resultado que não ocorreu também é enviado.
      expect(receiver.points(WORKER, 'finbank.outbox.deliveries').filter((p) => p.attributes['finbank.result'] === 'FAILED').map((p) => p.value)).toEqual([0]);
      const age = receiver.points(WORKER, 'finbank.worker.last_cycle_age')[0]?.value;
      expect(age !== undefined && age >= 0 && age < 60).toBe(true);
      const points = receiver.points(WORKER);
      expect(points.every((p) => Object.keys(p.attributes).every((key) => ALLOWED_METRIC_ATTRIBUTES.has(key)))).toBe(true);
      expect(points[0]?.resource).toEqual({ 'service.name': WORKER, 'deployment.environment.name': 'ISOLATED' });
    } finally {
      const exited = new Promise<number | null>((done) => worker.child.once('exit', done));
      worker.child.kill('SIGTERM');
      expect(await exited).toBe(0);
      await receiver.stop();
    }
    const exported = receiver.bodies.join('\n');
    for (const secret of [s.workspaceId, authorizationId, s.receiver.person.email, s.payer.person.email, s.payerKey.value, inject('appDatabaseUrl')]) {
      expect(exported).not.toContain(secret);
    }
    expect(await h.db.client.pixAutomaticOccurrence.count({ where: { workspaceId: s.workspaceId, status: 'COMPLETED' } })).toBe(1);
  }, 120_000);
});
