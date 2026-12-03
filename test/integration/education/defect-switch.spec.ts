// Porta de consulta de defeitos com a API real e PostgreSQL real: escopo por workspace, reversão sem reinício,
// falha fechada e sigilo de logs e spans. Catálogo fictício injetado só aqui.
import { createServer } from 'node:net';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaEducationalConfigStore } from '../../../src/education/adapters/prisma-educational-config.store.js';
import { ConfiguredDefectSwitch, DEFECT_SWITCH, type DefectSwitch } from '../../../src/education/application/defect-switch.js';
import { DEFECT_CATALOG, OPERATION_KEYS } from '../../../src/education/defect-catalog.js';
import { EDUCATIONAL_CATALOG } from '../../../src/education/education.module.js';
import { hashLabCode } from '../../../src/education/educational-mode.js';
import { FilteringSpanProcessor } from '../../../src/observability/attribute-filter.js';
import { PrismaService } from '../../../src/persistence/prisma.service.js';
import { Browser, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness, PASSWORD, type Person } from '../authentication/support.js';
import { CODE_1, FIXTURE_CATALOG, ID_A, ID_B, ID_C, OP_X, OP_Y } from '../../unit/education/fixture-catalog.js';

const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new FilteringSpanProcessor(new SimpleSpanProcessor({ exporter }))] });
const manager = new AsyncLocalStorageContextManager();

const NONE = { mode: 'STUDENT', preset: { kind: 'NONE' } };

/** Porta local sem servidor: a conexão é recusada de verdade. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return typeof address === 'object' && address !== null ? address.port : 1;
}

describe('consulta de defeitos (PostgreSQL real, duas turmas)', () => {
  let h: AuthHarness;
  let fixture: { app: NestExpressApplication; url: string };
  let production: { app: NestExpressApplication; url: string };
  let gate: DefectSwitch;
  let a: Person, b: Person, fa: Person, fb: Person;
  let deskA: Browser, deskB: Browser;

  const flags = (p: Person) => `/facilitator/workspaces/${p.workspaceId}/flags`;
  const active = (p: Person, operation: string, id: string) => gate.isActive({ workspaceId: p.workspaceId ?? '' }, operation, id);

  async function enter(person: Person, url: string): Promise<Browser> {
    const browser = new Browser(url);
    expect((await browser.login(person, PASSWORD)).status).toBe(200);
    return browser;
  }

  async function change(desk: Browser, p: Person, configuration: unknown): Promise<number> {
    const current = await desk.api('GET', flags(p));
    const reply = await desk.api('PATCH', flags(p), { baseRevision: current.body['revision'], configuration });
    expect(reply.status).toBe(200);
    return reply.body['revision'] as number;
  }

  beforeAll(async () => {
    context.setGlobalContextManager(manager.enable());
    trace.setGlobalTracerProvider(provider);
    h = await authHarness();
    fixture = await startApp({ COOKIE_TRANSPORT: 'local-http', LOG_LEVEL: 'info', FINBANK_ENVIRONMENT: 'ISOLATED' }, [], [[EDUCATIONAL_CATALOG, FIXTURE_CATALOG]]);
    production = await startApp({ COOKIE_TRANSPORT: 'local-http', FINBANK_ENVIRONMENT: 'ISOLATED' });
    gate = fixture.app.get<DefectSwitch>(DEFECT_SWITCH);
  });

  beforeEach(async () => {
    [a, b, fa, fb] = [await h.customer(), await h.customer(), await h.facilitator(), await h.facilitator()];
    for (const [facilitator, customer] of [[fa, a], [fb, b]] as const) {
      await h.db.client.workspaceMembership.create({
        data: { workspaceId: customer.workspaceId ?? '', identityId: facilitator.id, role: 'FACILITATOR', status: 'ACTIVE' },
      });
    }
    expect(a.workspaceId).not.toBe(b.workspaceId);
    deskA = await enter(fa, fixture.url);
    deskB = await enter(fb, fixture.url);
  });

  afterAll(async () => {
    for (const server of [fixture, production]) {
      await server?.app.close();
    }
    await h?.close();
    await provider.shutdown();
    trace.disable();
    context.disable();
  });

  it('catálogo de produção: sem escolha explícita nada é ativo; a escolha de uma turma não alcança a outra', async () => {
    const prodGate = production.app.get<DefectSwitch>(DEFECT_SWITCH);
    expect(production.app.get(EDUCATIONAL_CATALOG)).toBe(DEFECT_CATALOG);
    const ids = [...DEFECT_CATALOG.defects.map((d) => d.id), ID_A];
    for (const operation of OPERATION_KEYS) {
      for (const id of ids) {
        expect(await prodGate.isActive({ workspaceId: a.workspaceId ?? '' }, operation, id)).toBe(false);
      }
    }
    await change(await enter(fa, production.url), a, { mode: 'STUDENT', preset: { kind: 'ALL' } });
    for (const operation of OPERATION_KEYS) {
      for (const id of ids) {
        expect(await prodGate.isActive({ workspaceId: b.workspaceId ?? '' }, operation, id)).toBe(false);
      }
    }
  });

  it('laboratório por código: ativo só na turma configurada; a outra turma, no mesmo banco, continua inativa', async () => {
    await change(deskA, a, { mode: 'STUDENT', preset: { kind: 'LAB', code: CODE_1 } });
    expect(await active(a, OP_X, ID_A)).toBe(true);
    expect(await active(a, OP_Y, ID_B)).toBe(true);
    expect(await active(a, OP_Y, ID_A)).toBe(false);
    expect(await active(b, OP_X, ID_A)).toBe(false);
    expect(await active(b, OP_Y, ID_B)).toBe(false);
  });

  it('CONTROLLED: a seleção de uma turma não afeta a outra', async () => {
    await change(deskB, b, { mode: 'CONTROLLED', enabledDefectIds: [ID_C] });
    expect(await active(b, OP_X, ID_C)).toBe(true);
    expect(await active(a, OP_X, ID_C)).toBe(false);
    expect(await active(b, OP_X, ID_A)).toBe(false);
  });

  it('reversão: voltar a NONE desativa na próxima consulta, sem reiniciar a aplicação', async () => {
    await change(deskA, a, { mode: 'STUDENT', preset: { kind: 'LAB', code: CODE_1 } });
    expect(await active(a, OP_X, ID_A)).toBe(true);
    await change(deskA, a, NONE);
    expect(await active(a, OP_X, ID_A)).toBe(false);
    await change(deskA, a, { mode: 'CONTROLLED', enabledDefectIds: [ID_A] });
    expect(await active(a, OP_X, ID_A)).toBe(true);
    await change(deskA, a, { mode: 'CONTROLLED', enabledDefectIds: [] });
    expect(await active(a, OP_X, ID_A)).toBe(false);
  });

  it('falha fechada: banco inalcançável resulta em inativo, sem log nem detalhe', async () => {
    await change(deskA, a, { mode: 'STUDENT', preset: { kind: 'LAB', code: CODE_1 } });
    const port = await closedPort();
    const unreachable = new PrismaService({ databaseUrl: `postgresql://finbank:senha-de-teste@127.0.0.1:${port}/finbank`, connectionTimeoutMs: 2_000 });
    const broken = new ConfiguredDefectSwitch({ store: new PrismaEducationalConfigStore(unreachable.client), catalog: FIXTURE_CATALOG, environment: 'ISOLATED' });
    const writes = vi.spyOn(process.stdout, 'write');
    const errors = vi.spyOn(process.stderr, 'write');
    try {
      expect(await broken.isActive({ workspaceId: a.workspaceId ?? '' }, OP_X, ID_A)).toBe(false);
      expect(writes).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      writes.mockRestore();
      errors.mockRestore();
      await unreachable.client.$disconnect();
    }
    // A mesma turma, pelo banco real, continua ativa: só a leitura falhou.
    expect(await active(a, OP_X, ID_A)).toBe(true);
  });

  it('sigilo: logs e spans sem identificador de defeito, hash, código, modo ou preset', async () => {
    const lines: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    exporter.reset();
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      if (text.startsWith('{"timestamp"')) {
        lines.push(...text.split('\n').filter((line) => line !== ''));
        return true;
      }
      return original(chunk, ...(rest as []));
    }));
    try {
      await change(deskA, a, { mode: 'STUDENT', preset: { kind: 'LAB', code: CODE_1 } });
      expect(await active(a, OP_X, ID_A)).toBe(true);
      await change(deskA, a, { mode: 'CONTROLLED', enabledDefectIds: [ID_C] });
      expect(await active(a, OP_X, ID_C)).toBe(true);
      await change(deskA, a, NONE);
      expect(await active(a, OP_X, ID_A)).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      spy.mockRestore();
    }
    expect(lines.length).toBeGreaterThan(0);
    const exported = JSON.stringify(lines) + JSON.stringify(exporter.getFinishedSpans().map((span) => ({ name: span.name, attributes: span.attributes, events: span.events })));
    for (const secret of [ID_A, ID_B, ID_C, CODE_1, hashLabCode(CODE_1), 'STUDENT', 'CONTROLLED', '"LAB"', 'NONE', 'preset', 'enabledDefectIds', OP_X]) {
      expect(exported, secret).not.toContain(secret);
    }
  });
});
