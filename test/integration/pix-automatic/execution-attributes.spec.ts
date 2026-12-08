// Atributos da execução pelo ciclo do worker com a configuração educacional (DEV-082): com a configuração de outra
// turma e depois de voltar ao padrão, o span da execução anota resultado, turma, correlação do ciclo e operação, como os
// spans do ciclo e da reivindicação, e o pagamento é concluído. PostgreSQL real, pelas rotas e pelo ciclo do worker,
// com os spans exportados em memória depois do filtro da lista de permissão.
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaEducationalConfigStore } from '../../../src/education/adapters/prisma-educational-config.store.js';
import { ConfiguredDefectSwitch } from '../../../src/education/application/defect-switch.js';
import { DEFECT_CATALOG } from '../../../src/education/defect-catalog.js';
import { FilteringSpanProcessor } from '../../../src/observability/attribute-filter.js';
import { PrismaPixAutomaticExecutor } from '../../../src/pix-automatic/adapters/prisma-pix-automatic-execution.store.js';
import { PrismaPixAutomaticProcessingStore } from '../../../src/pix-automatic/adapters/prisma-pix-automatic-processing.store.js';
import { PixAutomaticProcessingService } from '../../../src/pix-automatic/application/pix-automatic-processing.service.js';
import { type Browser, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness } from '../authentication/support.js';
import { authorizationKit, formattedCpf, type Scenario } from './support.js';

const manager = new AsyncLocalStorageContextManager();
const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new FilteringSpanProcessor(new SimpleSpanProcessor({ exporter }))] });

const ALL = { mode: 'CONTROLLED', enabledDefectIds: DEFECT_CATALOG.defects.map((d) => d.id) };
const NONE = { mode: 'STUDENT', preset: { kind: 'NONE' } };

describe('atributos da execução pelo ciclo do worker com a configuração educacional (PostgreSQL real)', () => {
  let h: AuthHarness;
  let server: { app: NestExpressApplication; url: string };
  let kit: ReturnType<typeof authorizationKit>;

  interface Class {
    readonly s: Scenario;
    readonly receiver: Browser;
    readonly payer: Browser;
    readonly desk: Browser;
  }

  async function newClass(): Promise<Class> {
    const s = await kit.scenario();
    const c = { s, receiver: await kit.signedIn(s.receiver.person), payer: await kit.signedIn(s.payer.person), desk: await kit.facilitatorOf(s.workspaceId) };
    expect((await kit.setClock(c.desk, s.workspaceId, '2027-01-01')).status).toBe(200);
    await kit.credit(c.desk, s.workspaceId, s.payer, '100.00');
    return c;
  }

  async function choose(c: Class, configuration: unknown): Promise<void> {
    const flags = `/facilitator/workspaces/${c.s.workspaceId}/flags`;
    const base = (await c.desk.api('GET', flags)).body['revision'];
    expect((await c.desk.api('PATCH', flags, { baseRevision: base, configuration })).status).toBe(200);
  }

  async function approved(c: Class): Promise<string> {
    const order = {
      payerKeyType: 'CPF', payerKey: formattedCpf(c.s.payerKey.value), description: 'Assinatura', defaultAmount: '10.00', suggestedLimit: '20.00',
      dueDay: 10, startDate: '2027-01-05',
    };
    const created = await c.receiver.api('POST', '/pix/automatic/authorizations', order, { 'idempotency-key': `exec-${randomUUID()}` });
    expect(created.status).toBe(201);
    const id = created.body['authorizationId'] as string;
    expect((await c.payer.api('POST', `/pix/automatic/authorizations/${id}/approve`, { approvedLimit: '15.00' })).status).toBe(200);
    return id;
  }

  /** Data adiantada pelo dono, sem passar pela mudança do relógio: a competência vence no ciclo do worker. */
  async function advanceWithoutGenerating(c: Class, date: string): Promise<void> {
    const last = await h.db.client.simulationClockRevision.findFirst({ where: { workspaceId: c.s.workspaceId }, orderBy: { revision: 'desc' } });
    await h.db.client.simulationClockRevision.create({
      data: { workspaceId: c.s.workspaceId, revision: (last?.revision ?? 0) + 1, businessDate: new Date(`${date}T00:00:00.000Z`), createdBy: c.s.receiver.person.id },
    });
  }

  async function workerCycle(c: Class, correlationId: string): Promise<unknown> {
    const service = new PixAutomaticProcessingService(
      new PrismaPixAutomaticProcessingStore(h.app.client),
      new PrismaPixAutomaticExecutor(h.app.client, { attempts: 3, firstDelaySeconds: 1, nextDelaySeconds: 1, windowSeconds: 86_400 }, { lockTimeoutMs: 200 }),
      { workerId: 'w-0123456789abcdef', batch: 50, leaseSeconds: 60, windowSeconds: 86_400 },
      new ConfiguredDefectSwitch({ store: new PrismaEducationalConfigStore(h.app.client), catalog: DEFECT_CATALOG, environment: 'ISOLATED' }),
    );
    const [result] = (await service.runCycle([c.s.workspaceId], correlationId)).workspaces;
    return result?.result;
  }

  /** Ciclo do worker no vencimento: confere o pagamento e os atributos dos spans da turma. */
  async function expectAnnotatedExecution(c: Class): Promise<void> {
    const id = await approved(c);
    await advanceWithoutGenerating(c, '2027-01-10');
    exporter.reset();
    const correlationId = `corr-exec-${randomUUID().slice(0, 8)}`;
    expect(await workerCycle(c, correlationId)).toBe('DONE');

    const paid = await h.db.client.pixAutomaticOccurrence.findFirstOrThrow({ where: { authorizationId: id, competence: '2027-01' } });
    expect(paid.status).toBe('COMPLETED');
    expect(paid.operationId).not.toBeNull();

    const spans = exporter.getFinishedSpans().filter((span) => span.attributes['finbank.workspace_id'] === c.s.workspaceId);
    const byName = (name: string) => spans.filter((span) => span.name === name);
    expect(byName('pix.automatic.cycle')).toHaveLength(1);
    expect(byName('pix.automatic.claim')).toHaveLength(1);
    const [execution] = byName('pix.automatic.execute');
    expect(byName('pix.automatic.execute')).toHaveLength(1);
    expect(execution?.attributes).toEqual({
      'finbank.result': 'COMPLETED',
      'finbank.workspace_id': c.s.workspaceId,
      'finbank.correlation_id': correlationId,
      'finbank.operation_id': paid.operationId,
    });
    for (const span of spans) {
      expect(span.attributes['finbank.correlation_id'], span.name).toBe(correlationId);
    }
  }

  beforeAll(async () => {
    context.setGlobalContextManager(manager.enable());
    trace.setGlobalTracerProvider(provider);
    h = await authHarness();
    // Ambiente que permite todo o catálogo: a configuração pode ligar qualquer variante.
    server = await startApp({ COOKIE_TRANSPORT: 'local-http', FINBANK_ENVIRONMENT: 'ISOLATED' });
    kit = authorizationKit(h, () => server);
  });

  afterAll(async () => {
    await server?.app.close();
    await h?.close();
    trace.disable();
    context.disable();
    await provider.shutdown();
  });

  it('com a configuração de outra turma, a execução anota resultado, turma, correlação e operação', async () => {
    const other = await newClass();
    await choose(other, ALL);
    const c = await newClass();
    expect(c.s.workspaceId).not.toBe(other.s.workspaceId);
    await expectAnnotatedExecution(c);
  });

  it('voltar ao padrão vale na execução seguinte, sem reinício', async () => {
    const c = await newClass();
    await choose(c, ALL);
    await choose(c, NONE);
    await expectAnnotatedExecution(c);
  });
});
