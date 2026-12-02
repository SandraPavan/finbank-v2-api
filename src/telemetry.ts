// Preload de telemetria (DEV-047): `node --import ./dist/telemetry.js dist/main.js`. Inicia o OpenTelemetry antes da
// aplicação, para as instrumentações alcançarem HTTP e `pg`. A rota declarada entra no span de servidor pela guarda de acesso. Sem exporter por padrão (D27): os traces só
// correlacionam logs. Falha de exportação nunca bloqueia nem altera operações (exportação em lote, assíncrona).
import { register } from 'node:module';
import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, ParentBasedSampler, type SpanProcessor, TraceIdRatioBasedSampler, TracerProvider } from '@opentelemetry/sdk-trace';
import { InvalidConfigError, loadTraceConfig } from './config/app-config.js';
import { FilteringSpanProcessor } from './observability/attribute-filter.js';
import { JsonLog, SERVICE } from './observability/json-log.js';

/** Limite técnico do envio de um lote (não é meta operacional). */
export const EXPORT_TIMEOUT_MS = 2_000;

// O `pg` chega por `import` no build ESM do adaptador do Prisma: só ele passa pelo hook de ESM (experimental).
register('@opentelemetry/instrumentation/hook.mjs', import.meta.url, { data: { include: ['pg'] } });

function start(): void {
  const config = loadTraceConfig(process.env);
  const processors: SpanProcessor[] =
    config.exporter === 'otlp' && config.endpoint !== null
      ? [new FilteringSpanProcessor(new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: config.endpoint, timeoutMillis: EXPORT_TIMEOUT_MS }), exportTimeoutMillis: EXPORT_TIMEOUT_MS }))]
      : [];
  const provider = new TracerProvider({
    // Só nome e ambiente: sem argumentos do processo, host ou caminhos.
    resource: resourceFromAttributes({ 'service.name': SERVICE, 'deployment.environment.name': process.env['FINBANK_ENVIRONMENT'] === 'ISOLATED' ? 'ISOLATED' : 'SHARED' }),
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
  const flush = (): void => void provider.shutdown().catch(() => undefined);
  process.once('SIGTERM', flush);
  process.once('SIGINT', flush);
}

try {
  start();
} catch (error) {
  // Configuração inválida: mesma recusa do bootstrap, com mensagem fixa.
  if (error instanceof InvalidConfigError) {
    new JsonLog({ level: 'error', environment: 'UNKNOWN' }).write('error', 'app.start_failed', { errorType: error.name, message: error.message });
    process.exit(1);
  }
  throw error;
}
