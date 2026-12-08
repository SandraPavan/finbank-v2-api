// Geração das competências com a configuração educacional (DEV-081): pelos quatro caminhos (aprovação, relógio,
// varredura e ciclo do worker), a geração segue o vencimento pelo dia original com a configuração de outra turma e
// depois de voltar ao padrão; no worker, falha de leitura da configuração resulta no comportamento padrão sem
// interromper o ciclo. PostgreSQL real, pelas rotas e pelo ciclo do worker.
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaEducationalConfigStore } from '../../../src/education/adapters/prisma-educational-config.store.js';
import { ConfiguredDefectSwitch, type DefectSwitch } from '../../../src/education/application/defect-switch.js';
import { DEFECT_CATALOG } from '../../../src/education/defect-catalog.js';
import { PrismaPixAutomaticExecutor } from '../../../src/pix-automatic/adapters/prisma-pix-automatic-execution.store.js';
import { PrismaPixAutomaticProcessingStore } from '../../../src/pix-automatic/adapters/prisma-pix-automatic-processing.store.js';
import { PixAutomaticProcessingService } from '../../../src/pix-automatic/application/pix-automatic-processing.service.js';
import { type Browser, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness } from '../authentication/support.js';
import { authorizationKit, formattedCpf, type Scenario } from './support.js';

const ALL = { mode: 'CONTROLLED', enabledDefectIds: DEFECT_CATALOG.defects.map((d) => d.id) };
const NONE = { mode: 'STUDENT', preset: { kind: 'NONE' } };
const PATHS = ['APPROVAL', 'CLOCK', 'RESCAN', 'WORKER'] as const;
type Path = (typeof PATHS)[number];

/** Dia 31: no último dia de fevereiro e de abril (Guia, cap. 10). */
const FROM_JANUARY = ['2027-01:2027-01-31', '2027-02:2027-02-28', '2027-03:2027-03-31', '2027-04:2027-04-30', '2027-05:2027-05-31'];
const EXPECTED: Record<Path, readonly string[]> = { APPROVAL: ['2027-02:2027-02-28'], CLOCK: FROM_JANUARY, RESCAN: FROM_JANUARY, WORKER: FROM_JANUARY };

describe('geração das competências com a configuração educacional (PostgreSQL real)', () => {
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
    return c;
  }

  async function choose(c: Class, configuration: unknown): Promise<void> {
    const flags = `/facilitator/workspaces/${c.s.workspaceId}/flags`;
    const base = (await c.desk.api('GET', flags)).body['revision'];
    expect((await c.desk.api('PATCH', flags, { baseRevision: base, configuration })).status).toBe(200);
  }

  async function approved(c: Class, startDate: string): Promise<string> {
    const order = {
      payerKeyType: 'CPF', payerKey: formattedCpf(c.s.payerKey.value), description: 'Assinatura', defaultAmount: '10.00', suggestedLimit: '20.00',
      dueDay: 31, startDate,
    };
    const created = await c.receiver.api('POST', '/pix/automatic/authorizations', order, { 'idempotency-key': `gen-${randomUUID()}` });
    expect(created.status).toBe(201);
    const id = created.body['authorizationId'] as string;
    expect((await c.payer.api('POST', `/pix/automatic/authorizations/${id}/approve`, { approvedLimit: '15.00' })).status).toBe(200);
    return id;
  }

  /** Data adiantada pelo dono, sem passar pela mudança do relógio: a geração fica para a varredura ou para o worker. */
  async function advanceWithoutGenerating(c: Class, date: string): Promise<void> {
    const last = await h.db.client.simulationClockRevision.findFirst({ where: { workspaceId: c.s.workspaceId }, orderBy: { revision: 'desc' } });
    await h.db.client.simulationClockRevision.create({
      data: { workspaceId: c.s.workspaceId, revision: (last?.revision ?? 0) + 1, businessDate: new Date(`${date}T00:00:00.000Z`), createdBy: c.s.receiver.person.id },
    });
  }

  const configuredSwitch = (store: ConstructorParameters<typeof ConfiguredDefectSwitch>[0]['store']): DefectSwitch =>
    new ConfiguredDefectSwitch({ store, catalog: DEFECT_CATALOG, environment: 'ISOLATED' });

  async function workerCycle(c: Class, defects: DefectSwitch): Promise<unknown> {
    const service = new PixAutomaticProcessingService(
      new PrismaPixAutomaticProcessingStore(h.app.client),
      new PrismaPixAutomaticExecutor(h.app.client, { attempts: 3, firstDelaySeconds: 1, nextDelaySeconds: 1, windowSeconds: 86_400 }, { lockTimeoutMs: 200 }),
      { workerId: 'w-0123456789abcdef', batch: 50, leaseSeconds: 60, windowSeconds: 86_400 },
      defects,
    );
    const [result] = (await service.runCycle([c.s.workspaceId], `corr-gen-${randomUUID().slice(0, 8)}`)).workspaces;
    return result?.result;
  }

  const generated = async (authorizationId: string) =>
    (await h.db.client.pixAutomaticOccurrence.findMany({ where: { authorizationId }, orderBy: { competence: 'asc' } }))
      .map((o) => `${o.competence}:${o.dueDate.toISOString().slice(0, 10)}`);

  /** Gera pelo caminho pedido, numa turma já configurada, e devolve as competências da autorização. */
  async function generateBy(path: Path, c: Class): Promise<readonly string[]> {
    if (path === 'APPROVAL') {
      return generated(await approved(c, '2027-02-01'));
    }
    const id = await approved(c, '2027-01-10');
    if (path === 'CLOCK') {
      expect((await kit.setClock(c.desk, c.s.workspaceId, '2027-05-01')).status).toBe(200);
    } else {
      await advanceWithoutGenerating(c, '2027-05-01');
      if (path === 'RESCAN') {
        expect((await c.desk.api('POST', `/facilitator/workspaces/${c.s.workspaceId}/scheduler/rescan`, {})).status).toBe(200);
      } else {
        expect(await workerCycle(c, configuredSwitch(new PrismaEducationalConfigStore(h.app.client)))).toBe('DONE');
      }
    }
    return generated(id);
  }

  beforeAll(async () => {
    h = await authHarness();
    // Ambiente que permite todo o catálogo: a configuração pode ligar qualquer variante.
    server = await startApp({ COOKIE_TRANSPORT: 'local-http', FINBANK_ENVIRONMENT: 'ISOLATED' });
    kit = authorizationKit(h, () => server);
  });

  afterAll(async () => {
    await server?.app.close();
    await h?.close();
  });

  it('com a configuração de outra turma, os quatro caminhos geram pelo vencimento do dia original', async () => {
    const other = await newClass();
    await choose(other, ALL);
    for (const path of PATHS) {
      const c = await newClass();
      expect(c.s.workspaceId).not.toBe(other.s.workspaceId);
      expect(await generateBy(path, c), path).toEqual(EXPECTED[path]);
    }
  });

  it('voltar ao padrão vale na geração seguinte, pelos quatro caminhos, sem reinício', async () => {
    for (const path of PATHS) {
      const c = await newClass();
      await choose(c, ALL);
      await choose(c, NONE);
      expect(await generateBy(path, c), path).toEqual(EXPECTED[path]);
    }
  });

  it('worker: falha de leitura da configuração resulta no comportamento padrão, sem interromper o ciclo', async () => {
    const c = await newClass();
    await choose(c, ALL);
    const id = await approved(c, '2027-01-10');
    await advanceWithoutGenerating(c, '2027-05-01');
    let reads = 0;
    const failing = configuredSwitch({
      current: () => {
        reads += 1;
        return Promise.reject(new Error('leitura indisponível'));
      },
    });
    expect(await workerCycle(c, failing)).toBe('DONE');
    // Uma leitura por etapa consultada no ciclo da turma: a geração e, com reivindicações, a execução (DEV-082).
    expect(reads).toBe(2);
    expect(await generated(id)).toEqual(FROM_JANUARY);
  });
});
