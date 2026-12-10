// Partida do OpenTelemetry (DEV-047), comum à API e ao worker (DEV-056): roda no preload, antes da aplicação, para as
// instrumentações alcançarem HTTP e `pg`. Sem exporter por padrão (D27): os traces só correlacionam logs. Falha de
// exportação nunca bloqueia nem altera operações (exportação em lote, assíncrona). Logs também por OTLP só com
// LOG_EXPORTER=otlp (DEV-062); métricas só com METRIC_EXPORTER=otlp (DEV-063).
import { register } from 'node:module';
import { context, createNoopMeter, metrics, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchLogRecordProcessor, LoggerProvider } from '@opentelemetry/sdk-logs';
import { AggregationType, createAllowListAttributesProcessor, MeterProvider, PeriodicExportingMetricReader, type ViewOptions } from '@opentelemetry/sdk-metrics';
import { BatchSpanProcessor, ParentBasedSampler, type SpanProcessor, TraceIdRatioBasedSampler, TracerProvider } from '@opentelemetry/sdk-trace';
import { InvalidConfigError, loadLogExportConfig, loadMetricExportConfig, loadTraceConfig } from './config/app-config.js';
import { FilteringSpanProcessor } from './observability/attribute-filter.js';
import { JsonLog, WORKER_SERVICE } from './observability/json-log.js';
import { DURATION_BUCKETS, INSTRUMENTS, METER_NAME, startCounters, startProcessMetrics } from './observability/metrics.js';
import { otlpMirror, setLogMirror } from './observability/otlp-logs.js';

/** Limite técnico do envio de um lote (não é meta operacional). */
export const EXPORT_TIMEOUT_MS = 2_000;
/** Fila da cópia dos logs: cheia, descarta (nunca segura a aplicação). Limite técnico, não meta. */
export const LOG_QUEUE_SIZE = 2_048;
/** Intervalo do envio das métricas (P1 da DEV-063): limite técnico, não meta. */
export const METRIC_EXPORT_INTERVAL_MS = 15_000;

/** Medidores das instrumentações automáticas: descartados (medem com atributos como host e servidor). */
const AUTOMATIC_METERS = ['@opentelemetry/instrumentation-http', '@opentelemetry/instrumentation-pg'];

/**
 * Views do SDK (DEV-063): cada instrumento próprio só com os atributos da sua lista; os medidores das instrumentações
 * automáticas descartados (elas também recebem um medidor no-op, na origem).
 */
export function metricViews(): ViewOptions[] {
  return [
    ...AUTOMATIC_METERS.map((meterName): ViewOptions => ({ meterName, instrumentName: '*', aggregation: { type: AggregationType.DROP } })),
    ...Object.entries(INSTRUMENTS).map(([name, attributes]): ViewOptions => ({
      meterName: METER_NAME,
      instrumentName: name,
      attributesProcessors: [createAllowListAttributesProcessor([...attributes])],
      ...(name === 'finbank.http.server.request.duration' ? { aggregation: { type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM, options: { boundaries: [...DURATION_BUCKETS] } } } : {}),
    })),
  ];
}

function start(service: string): void {
  // O `pg` chega por `import` no build ESM do adaptador do Prisma: só ele passa pelo hook de ESM (experimental).
  register('@opentelemetry/instrumentation/hook.mjs', import.meta.url, { data: { include: ['pg'] } });
  const config = loadTraceConfig(process.env);
  const logExport = loadLogExportConfig(process.env);
  const metricExport = loadMetricExportConfig(process.env);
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
  // Métricas (DEV-063): envio periódico e assíncrono; só os instrumentos próprios, com atributos da lista (views).
  const meters =
    metricExport.exporter === 'otlp' && metricExport.endpoint !== null
      ? new MeterProvider({
          resource,
          views: metricViews(),
          readers: [new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter({ url: metricExport.endpoint, timeoutMillis: EXPORT_TIMEOUT_MS }), exportIntervalMillis: METRIC_EXPORT_INTERVAL_MS, exportTimeoutMillis: EXPORT_TIMEOUT_MS })],
        })
      : null;
  if (meters !== null) {
    metrics.setGlobalMeterProvider(meters);
    startProcessMetrics();
    startCounters(service === WORKER_SERVICE ? 'WORKER' : 'API');
  }
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(provider);
  registerInstrumentations({
    tracerProvider: provider,
    // As instrumentações não medem: as métricas são só as próprias, com atributos da lista (DEV-063).
    meterProvider: { getMeter: () => createNoopMeter() },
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
    void meters?.shutdown().catch(() => undefined);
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
