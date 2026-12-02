import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { InvalidConfigError, loadTraceConfig } from '../../../src/config/app-config.js';
import { FilteringSpanProcessor, SPAN_ATTRIBUTES } from '../../../src/observability/attribute-filter.js';
import { inSpan, markOutcome, traceIds } from '../../../src/observability/tracing.js';

const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new FilteringSpanProcessor(new SimpleSpanProcessor({ exporter }))] });
const manager = new AsyncLocalStorageContextManager();

beforeAll(() => {
  context.setGlobalContextManager(manager.enable());
  trace.setGlobalTracerProvider(provider);
});

afterAll(async () => {
  await provider.shutdown();
  trace.disable();
  context.disable();
});

beforeEach(() => {
  exporter.reset();
});

describe('filtro de atributos (ponto único de controle)', () => {
  it('só atributos da lista e texto no formato; sem eventos nem mensagem de status', () => {
    const span = trace.getTracer('teste').startSpan('GET');
    span.setAttributes({
      'http.request.method': 'GET', 'http.route': '/api/v1/accounts/me', 'http.response.status_code': 200,
      'url.full': 'http://127.0.0.1/api/v1/x?senha=1', 'url.query': 'senha=1', 'http.request.header.cookie': 'finbank_session=abc',
      'user_agent.original': 'Mozilla', 'client.address': '10.0.0.1', 'db.query.text': 'SELECT * FROM "user_identity" WHERE email = $1',
      'finbank.code': 'pessoa@example.test', 'finbank.result': 'COMPLETED',
    });
    span.recordException(new Error('segredo da pilha'));
    span.setStatus({ code: 2, message: 'mensagem com dado recebido' });
    span.end();
    const [exported] = exporter.getFinishedSpans();
    expect(exported?.attributes).toEqual({ 'http.request.method': 'GET', 'http.route': '/api/v1/accounts/me', 'http.response.status_code': 200, 'finbank.result': 'COMPLETED' });
    expect(exported?.events).toEqual([]);
    expect(exported?.status).toEqual({ code: 2 });
    expect(Object.keys(exported?.attributes ?? {}).every((key) => SPAN_ATTRIBUTES.has(key))).toBe(true);
  });
});

describe('spans de domínio', () => {
  it('inSpan registra o resultado anotado e devolve o valor', async () => {
    const value = await inSpan('pix.confirm', () => {
      markOutcome({ result: 'REJECTED', code: 'INTEGRITY_HOLD', operationId: 'op-1', modality: 'PIX_KEY' });
      return Promise.resolve(42);
    });
    expect(value).toBe(42);
    const [span] = exporter.getFinishedSpans();
    expect(span?.name).toBe('pix.confirm');
    expect(span?.attributes).toEqual({ 'finbank.result': 'REJECTED', 'finbank.code': 'INTEGRITY_HOLD', 'finbank.operation_id': 'op-1', 'finbank.modality': 'PIX_KEY' });
  });

  it('erro: status de erro com o código, e a exceção segue para quem chamou', async () => {
    const failure = Object.assign(new Error('falhou'), { code: 'INTEGRITY_HOLD' });
    await expect(inSpan('payment.execute', () => Promise.reject(failure), (error) => (error as { code: string }).code)).rejects.toBe(failure);
    const [span] = exporter.getFinishedSpans();
    expect(span?.status.code).toBe(2);
    expect(span?.attributes).toEqual({ 'finbank.result': 'ERROR', 'finbank.code': 'INTEGRITY_HOLD' });
  });

  it('spans aninhados ficam no mesmo trace; traceIds só com contexto válido', async () => {
    let inner: ReturnType<typeof traceIds> = {};
    await inSpan('access.authorize', () => inSpan('payment.execute', () => {
      inner = traceIds(trace.getActiveSpan());
      return Promise.resolve();
    }));
    const [child, parent] = exporter.getFinishedSpans();
    expect(child?.spanContext().traceId).toBe(parent?.spanContext().traceId);
    expect(child?.parentSpanContext?.spanId).toBe(parent?.spanContext().spanId);
    expect(inner.traceId).toBe(child?.spanContext().traceId);
    expect(traceIds(undefined)).toEqual({});
  });
});

describe('configuração dos traces', () => {
  const load = (env: Record<string, string>) => loadTraceConfig(env);

  it('padrão: sem exportação, amostragem 1', () => {
    expect(load({})).toEqual({ exporter: 'none', endpoint: null, sampleRatio: 1 });
    expect(load({ TRACE_OTLP_ENDPOINT: 'http://exemplo.com.br/v1/traces' })).toMatchObject({ exporter: 'none', endpoint: null });
  });

  it.each(['http://127.0.0.1:4318/v1/traces', 'http://localhost:4318/v1/traces', 'http://[::1]:4318/v1/traces', 'http://otel-collector:4318/v1/traces', 'https://collector/v1/traces'])(
    'OTLP para o próprio ambiente: %s',
    (endpoint) => {
      expect(load({ TRACE_EXPORTER: 'otlp', TRACE_OTLP_ENDPOINT: endpoint, TRACE_SAMPLE_RATIO: '0.25' })).toEqual({ exporter: 'otlp', endpoint, sampleRatio: 0.25 });
    },
  );

  it.each([
    ['TRACE_EXPORTER', { TRACE_EXPORTER: 'console' }],
    ['TRACE_OTLP_ENDPOINT', { TRACE_EXPORTER: 'otlp' }],
    ['TRACE_OTLP_ENDPOINT', { TRACE_EXPORTER: 'otlp', TRACE_OTLP_ENDPOINT: 'https://api.observabilidade.example.com/v1/traces' }],
    ['TRACE_OTLP_ENDPOINT', { TRACE_EXPORTER: 'otlp', TRACE_OTLP_ENDPOINT: 'http://10.0.0.5:4318/v1/traces' }],
    ['TRACE_OTLP_ENDPOINT', { TRACE_EXPORTER: 'otlp', TRACE_OTLP_ENDPOINT: 'http://usuario:senha@collector:4318' }],
    ['TRACE_OTLP_ENDPOINT', { TRACE_EXPORTER: 'otlp', TRACE_OTLP_ENDPOINT: 'grpc://collector:4317' }],
    ['TRACE_SAMPLE_RATIO', { TRACE_SAMPLE_RATIO: '1.5' }],
    ['TRACE_SAMPLE_RATIO', { TRACE_SAMPLE_RATIO: 'metade' }],
  ])('recusa %s inválido com mensagem fixa, sem ecoar o valor', (variable, env) => {
    try {
      load(env);
      throw new Error('esperava recusa');
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidConfigError);
      expect((error as InvalidConfigError).variable).toBe(variable);
      expect((error as Error).message).not.toMatch(/example\.com|10\.0\.0\.5|senha|metade|console/);
    }
  });
});
