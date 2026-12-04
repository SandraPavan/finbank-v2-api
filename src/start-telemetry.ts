// Partida do OpenTelemetry (DEV-047), comum à API e ao worker (DEV-056): roda no preload, antes da aplicação, para as
// instrumentações alcançarem HTTP e `pg`. Sem exporter por padrão (D27): os traces só correlacionam logs. Falha de
// exportação nunca bloqueia nem altera operações (exportação em lote, assíncrona). Logs também por OTLP só com
// LOG_EXPORTER=otlp (DEV-062).
import { register } from 'node:module';
import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchLogRecordProcessor, LoggerProvider } from '@opentelemetry/sdk-logs';
import { BatchSpanProcessor, ParentBasedSampler, type SpanProcessor, TraceIdRatioBasedSampler, TracerProvider } from '@opentelemetry/sdk-trace';
import { InvalidConfigError, loadLogExportConfig, loadTraceConfig } from './config/app-config.js';
import { FilteringSpanProcessor } from './observability/attribute-filter.js';
import { JsonLog } from './observability/json-log.js';
import { otlpMirror, setLogMirror } from './observability/otlp-logs.js';

/** Limite técnico do envio de um lote (não é meta operacional). */
export const EXPORT_TIMEOUT_MS = 2_000;
/** Fila da cópia dos logs: cheia, descarta (nunca segura a aplicação). Limite técnico, não meta. */
export const LOG_QUEUE_SIZE = 2_048;

function start(service: string): void {
  // O `pg` chega por `import` no build ESM do adaptador do Prisma: só ele passa pelo hook de ESM (experimental).
  register('@opentelemetry/instrumentation/hook.mjs', import.meta.url, { data: { include: ['pg'] } });
  const config = loadTraceConfig(process.env);
  const logExport = loadLogExportConfig(process.env);
  const processors: SpanProcessor[] =
    config.exporter === 'otlp' && config.endpoint !== null
      ? [new FilteringSpanProcessor(new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: config.endpoint, timeoutMillis: EXPORT_TIMEOUT_MS }), exportTimeoutMillis: EXPORT_TIMEOUT_MS }))]
      : [];
  // Só nome e ambiente: sem argumentos do processo, host ou caminhos.
  const resource = resourceFromAttributes({ 'service.name': service, 'deployment.environment.name': process.env['FINBANK_ENVIRONMENT'] === 'ISOLATED' ? 'ISOLATED' : 'SHARED' });
  const provider = new TracerProvider({
    resource,
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(config.sampleRatio) }),
    spanProcessors: processors,
  });
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(provider);
  registerInstrumentations({
    tracerProvider: provider,
    instrumentations: [
      new HttpInstrumentation({ ignoreIncomingRequestHook: (request) => !(request.url ?? '').toLowerCase().startsWith('/api/') }),
      new PgInstrumentation({ enhancedDatabaseReporting: false }),
    ],
  });
  // Cópia dos logs (DEV-062): lote assíncrono com fila limitada; falha de envio é descartada.
  const logs =
    logExport.exporter === 'otlp' && logExport.endpoint !== null
      ? new LoggerProvider({
          resource,
          processors: [new BatchLogRecordProcessor({ exporter: new OTLPLogExporter({ url: logExport.endpoint, timeoutMillis: EXPORT_TIMEOUT_MS }), exportTimeoutMillis: EXPORT_TIMEOUT_MS, maxQueueSize: LOG_QUEUE_SIZE })],
        })
      : null;
  if (logs !== null) {
    setLogMirror(otlpMirror(logs.getLogger(service)));
  }
  const flush = (): void => {
    void provider.shutdown().catch(() => undefined);
    void logs?.shutdown().catch(() => undefined);
  };
  process.once('SIGTERM', flush);
  process.once('SIGINT', flush);
}

/** Inicia o OpenTelemetry do processo (API ou worker), chamado só pelos preloads. */
export function startTelemetry(service: string): void {
  try {
    start(service);
  } catch (error) {
    // Configuração inválida: mesma recusa do bootstrap, com mensagem fixa.
    if (error instanceof InvalidConfigError) {
      new JsonLog({ level: 'error', environment: 'UNKNOWN', service }).write('error', 'app.start_failed', { errorType: error.name, message: error.message });
      process.exit(1);
    }
    throw error;
  }
}
