// Worker de PIX Automático (DEV-056; execução pelo PaymentExecution desde a DEV-057; entrega da outbox desde a DEV-059; porta de defeitos desde a DEV-081): processo próprio, sem HTTP, com composição manual dos mesmos adaptadores e casos
// de uso da API. Partida: `node --import ./dist/telemetry-worker.js dist/worker.js`. Conecta pelo usuário de execução.
// SIGTERM ou SIGINT: não começa trabalho novo, conclui o que já reivindicou e fecha a conexão.
import { randomBytes } from 'node:crypto';
import { InvalidConfigError } from './config/app-config.js';
import { loadWorkerConfig } from './config/worker-config.js';
import { PrismaEducationalConfigStore } from './education/adapters/prisma-educational-config.store.js';
import { ConfiguredDefectSwitch } from './education/application/defect-switch.js';
import { DEFECT_CATALOG } from './education/defect-catalog.js';
import { JsonLog, WORKER_SERVICE } from './observability/json-log.js';
import { DatabaseUnavailableError } from './persistence/database-errors.js';
import { PrismaOutboxDeliveryStore } from './notifications/adapters/prisma-outbox-delivery.store.js';
import { OutboxDeliveryService } from './notifications/application/outbox-delivery.service.js';
import { PrismaService } from './persistence/prisma.service.js';
import { PrismaPixAutomaticExecutor } from './pix-automatic/adapters/prisma-pix-automatic-execution.store.js';
import { PrismaPixAutomaticProcessingStore } from './pix-automatic/adapters/prisma-pix-automatic-processing.store.js';
import { PixAutomaticProcessingService } from './pix-automatic/application/pix-automatic-processing.service.js';
import { heartbeatWriter } from './pix-automatic/worker/heartbeat.js';
import { runWorker } from './pix-automatic/worker/run-worker.js';
import { PrismaWorkerBacklogReader } from './pix-automatic/adapters/prisma-worker-backlog.reader.js';
import { setBacklog } from './observability/metrics.js';

async function start(): Promise<void> {
  const config = loadWorkerConfig(process.env);
  const log = new JsonLog({ level: config.logLevel, environment: config.environment, service: WORKER_SERVICE });
  const prisma = new PrismaService({ databaseUrl: config.databaseUrl });
  await prisma.onModuleInit();
  const stop = new AbortController();
  const onSignal = (): void => stop.abort();
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  try {
    const store = new PrismaPixAutomaticProcessingStore(prisma.client);
    // Mesma porta da API (DEV-081): lê a configuração da turma a cada consulta, sem cache; falha de leitura resulta no
    // comportamento padrão.
    const defects = new ConfiguredDefectSwitch({ store: new PrismaEducationalConfigStore(prisma.client), catalog: DEFECT_CATALOG, environment: config.environment });
    // Identidade opaca por processo: sem host, usuário ou caminho.
    const workerId = `w-${randomBytes(8).toString('hex')}`;
    const service = new PixAutomaticProcessingService(store, new PrismaPixAutomaticExecutor(prisma.client, config.recovery), {
      workerId,
      batch: config.claimBatch,
      leaseSeconds: config.leaseSeconds,
      windowSeconds: config.recovery.windowSeconds,
    }, defects);
    const outbox = new OutboxDeliveryService(new PrismaOutboxDeliveryStore(prisma.client), { batch: config.outbox.batch, policy: config.outbox.policy });
    // Totais das filas só com as métricas ligadas (DEV-063): sem consulta extra quando nada é enviado.
    const backlog = config.metricExport.exporter === 'otlp' ? new PrismaWorkerBacklogReader(prisma.client) : null;
    await runWorker(service, {
      cycleMs: config.cycleSeconds * 1_000,
      wakePollMs: config.wakePollMs,
      log,
      heartbeat: heartbeatWriter(),
      deliver: () => outbox.deliver(),
      ...(backlog === null ? {} : { observeBacklog: async () => setBacklog(await backlog.read()) }),
    }, stop.signal);
  } finally {
    await prisma.onModuleDestroy();
  }
}

try {
  await start();
} catch (error) {
  if (error instanceof InvalidConfigError || error instanceof DatabaseUnavailableError) {
    new JsonLog({ level: 'error', environment: 'UNKNOWN', service: WORKER_SERVICE }).write('error', 'app.start_failed', { errorType: error.name, message: error.message });
    process.exitCode = 1;
  } else {
    throw error;
  }
}
