// Cópia dos logs por OTLP (DEV-062): mesma linha da saída padrão, só o nível como atributo, trace ativo pelo contexto,
// configuração restrita ao próprio ambiente e nenhuma falha que chegue a quem registrou.
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { InvalidConfigError, loadAppConfig, loadLogExportConfig } from '../../../src/config/app-config.js';
import { loadWorkerConfig } from '../../../src/config/worker-config.js';
import { JsonLog } from '../../../src/observability/json-log.js';
import { otlpMirror, setLogMirror } from '../../../src/observability/otlp-logs.js';

const records = new InMemoryLogRecordExporter();
const logs = new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter: records })] });
const tracer = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: new InMemorySpanExporter() })] });
const manager = new AsyncLocalStorageContextManager();

beforeAll(() => {
  context.setGlobalContextManager(manager.enable());
  trace.setGlobalTracerProvider(tracer);
});

afterAll(async () => {
  await logs.shutdown();
  await tracer.shutdown();
  trace.disable();
  context.disable();
});

beforeEach(() => {
  records.reset();
});

afterEach(() => {
  setLogMirror(null);
});

function collector(): { lines: string[]; log: JsonLog } {
  const lines: string[] = [];
  return { lines, log: new JsonLog({ level: 'info', environment: 'ISOLATED', sink: (line) => lines.push(line), clock: () => new Date('2026-12-04T12:00:00.000Z') }) };
}

describe('cópia dos logs por OTLP', () => {
  it('desligada por padrão: nada além da saída padrão', () => {
    const { lines, log } = collector();
    log.write('info', 'app.started', { result: 'OK' });
    expect(lines).toHaveLength(1);
    expect(records.getFinishedLogRecords()).toEqual([]);
  });

  it('ligada: corpo igual à linha da saída padrão, já filtrada; só o nível como atributo', () => {
    setLogMirror(otlpMirror(logs.getLogger('finbank-v2-api')));
    const { lines, log } = collector();
    const fields = { route: '/api/v1/pix/payments', status: 201, result: 'COMPLETED', email: 'pessoa@exemplo.test', password: 'segredo-longo', code: 'contém @ e =' };
    log.write('info', 'http.request', fields);
    log.write('debug', 'nest.log', { message: 'abaixo do nível' });
    const [record, ...rest] = records.getFinishedLogRecords();
    expect(rest).toEqual([]);
    expect(`${String(record?.body)}\n`).toBe(lines[0]);
    expect(String(record?.body)).not.toMatch(/pessoa@|segredo|contém/);
    expect(record?.severityText).toBe('info');
    expect(record?.attributes).toEqual({ level: 'info' });
  });

  it('o trace ativo segue com o registro', () => {
    setLogMirror(otlpMirror(logs.getLogger('finbank-v2-api')));
    const { log } = collector();
    let traceId = '';
    trace.getTracer('teste').startActiveSpan('pedido', (span) => {
      traceId = span.spanContext().traceId;
      log.write('warn', 'http.unexpected_error', { errorType: 'TypeError' });
      span.end();
    });
    const [record] = records.getFinishedLogRecords();
    expect(record?.spanContext?.traceId).toBe(traceId);
    expect(record?.severityText).toBe('warn');
  });

  it('falha do espelho não chega a quem registrou nem muda a saída padrão', () => {
    setLogMirror(() => {
      throw new Error('collector fora');
    });
    const { lines, log } = collector();
    expect(() => log.write('error', 'worker.cycle_failed', { errorType: 'Error' })).not.toThrow();
    expect(lines).toHaveLength(1);
  });
});

describe('configuração da cópia dos logs', () => {
  it('padrão: desligada, mesmo com destino informado', () => {
    expect(loadLogExportConfig({})).toEqual({ exporter: 'none', endpoint: null });
    expect(loadLogExportConfig({ LOG_OTLP_ENDPOINT: 'http://otel-collector:4318/v1/logs' })).toEqual({ exporter: 'none', endpoint: null });
  });

  it.each(['http://127.0.0.1:4318/v1/logs', 'http://otel-collector:4318/v1/logs', 'https://collector/v1/logs'])('OTLP para o próprio ambiente: %s', (endpoint) => {
    expect(loadLogExportConfig({ LOG_EXPORTER: 'otlp', LOG_OTLP_ENDPOINT: endpoint })).toEqual({ exporter: 'otlp', endpoint });
  });

  it.each([
    ['LOG_EXPORTER', { LOG_EXPORTER: 'stdout' }],
    ['LOG_OTLP_ENDPOINT', { LOG_EXPORTER: 'otlp' }],
    ['LOG_OTLP_ENDPOINT', { LOG_EXPORTER: 'otlp', LOG_OTLP_ENDPOINT: 'https://logs.example.com/v1/logs' }],
    ['LOG_OTLP_ENDPOINT', { LOG_EXPORTER: 'otlp', LOG_OTLP_ENDPOINT: 'http://usuario:senha@collector:4318/v1/logs' }],
    ['LOG_OTLP_ENDPOINT', { LOG_EXPORTER: 'otlp', LOG_OTLP_ENDPOINT: 'http://10.0.0.5:4318/v1/logs' }],
  ])('recusa %s inválido com mensagem fixa, sem ecoar o valor', (variable, env) => {
    try {
      loadLogExportConfig(env);
      throw new Error('esperava recusa');
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidConfigError);
      expect((error as InvalidConfigError).variable).toBe(variable);
      expect((error as Error).message).not.toMatch(/example\.com|10\.0\.0\.5|senha|stdout/);
    }
  });

  it('API e worker validam a cópia dos logs na partida', () => {
    const base = { DATABASE_URL: 'postgresql://u:p@localhost:5432/db', LOG_EXPORTER: 'otlp', LOG_OTLP_ENDPOINT: 'http://otel-collector:4318/v1/logs' };
    expect(loadAppConfig(base).logExport).toEqual({ exporter: 'otlp', endpoint: 'http://otel-collector:4318/v1/logs' });
    expect(loadWorkerConfig(base).logExport).toEqual({ exporter: 'otlp', endpoint: 'http://otel-collector:4318/v1/logs' });
    expect(() => loadAppConfig({ ...base, LOG_OTLP_ENDPOINT: 'https://logs.example.com' })).toThrow(InvalidConfigError);
  });
});
