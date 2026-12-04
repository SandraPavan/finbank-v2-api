// Métricas da aplicação (DEV-063): instrumentos próprios com atributos só da lista, tudo o mais descartado pelas views,
// nenhuma falha que chegue a quem mede e configuração restrita ao próprio ambiente.
import { metrics } from '@opentelemetry/api';
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, type MetricData, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { InvalidConfigError, loadAppConfig, loadMetricExportConfig } from '../../../src/config/app-config.js';
import { loadWorkerConfig } from '../../../src/config/worker-config.js';
import {
  countEducationalCredit, countIntegrityRefusal, countOutboxDelivery, countPersistenceFailure, countPixAutomaticExecution, countPixPayment, countRetry,
  countWorkerCycle, countWorkspacePreparation, INSTRUMENTS, METER_NAME, recordHttpRequest, setBacklog, startProcessMetrics,
} from '../../../src/observability/metrics.js';
import { metricViews } from '../../../src/start-telemetry.js';

describe('métricas desligadas (sem SDK)', () => {
  it('medir não lança nem exige provedor', () => {
    expect(() => {
      recordHttpRequest('GET', '/api/v1/pix/payments', 200, 0.01);
      countPixPayment('COMPLETED', null, 'PIX_KEY');
      countWorkerCycle('DONE');
      setBacklog({ OCCURRENCE_DUE: 1, OCCURRENCE_SUSPENDED: 0, OUTBOX_PENDING: 2, OUTBOX_RETRY: 0 });
    }).not.toThrow();
  });
});

describe('métricas com o SDK e as views do preload', () => {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 });
  const provider = new MeterProvider({ views: metricViews(), readers: [reader] });

  beforeAll(() => {
    metrics.setGlobalMeterProvider(provider);
  });

  afterAll(async () => {
    await provider.shutdown();
    metrics.disable();
  });

  beforeEach(() => {
    exporter.reset();
  });

  async function collected(): Promise<MetricData[]> {
    await provider.forceFlush();
    const batches = exporter.getMetrics();
    return batches.at(-1)?.scopeMetrics.flatMap((scope) => scope.metrics) ?? [];
  }

  function points(all: MetricData[], name: string): { attributes: Record<string, unknown>; value: unknown }[] {
    return all.filter((m) => m.descriptor.name === name).flatMap((m) => m.dataPoints.map((p) => ({ attributes: { ...p.attributes }, value: p.value })));
  }

  it('cada instrumento exporta só os atributos da sua lista', async () => {
    recordHttpRequest('POST', '/api/v1/pix/payments', 201, 0.02);
    countPersistenceFailure('DATABASE_UNAVAILABLE');
    countPixPayment('REJECTED', 'INTEGRITY_HOLD', 'COPY_PASTE');
    countEducationalCredit('CREDITED');
    countIntegrityRefusal('PIX_PAYMENT');
    countWorkspacePreparation('PREPARED');
    countPixAutomaticExecution('COMPLETED', null);
    countOutboxDelivery('PROCESSED');
    countRetry('OUTBOX');
    countWorkerCycle('DONE');
    setBacklog({ OCCURRENCE_DUE: 3, OCCURRENCE_SUSPENDED: 1, OUTBOX_PENDING: 2, OUTBOX_RETRY: 0 });
    const all = await collected();
    expect(new Set(all.map((m) => m.descriptor.name))).toEqual(new Set(Object.keys(INSTRUMENTS)));
    for (const metric of all) {
      const allowed: readonly string[] = INSTRUMENTS[metric.descriptor.name as keyof typeof INSTRUMENTS];
      for (const point of metric.dataPoints) {
        expect(Object.keys(point.attributes).every((key) => allowed.includes(key)), metric.descriptor.name).toBe(true);
      }
    }
    expect(points(all, 'finbank.pix.payments')).toEqual([{ attributes: { 'finbank.result': 'REJECTED', 'finbank.reason': 'INTEGRITY_HOLD', 'finbank.modality': 'COPY_PASTE' }, value: 1 }]);
    expect(points(all, 'finbank.http.server.request.duration')[0]?.attributes).toEqual({ 'http.request.method': 'POST', 'http.route': '/api/v1/pix/payments', 'http.response.status_class': '2xx' });
    expect(points(all, 'finbank.backlog').map((p) => [p.attributes['finbank.queue'], p.value]).sort()).toEqual([['OCCURRENCE_DUE', 3], ['OCCURRENCE_SUSPENDED', 1], ['OUTBOX_PENDING', 2], ['OUTBOX_RETRY', 0]]);
    const age = points(all, 'finbank.worker.last_cycle_age')[0]?.value;
    expect(typeof age === 'number' && age >= 0 && age < 5).toBe(true);
  });

  it('processo (DEV-064): memória e CPU sem atributos, presentes desde a partida', async () => {
    startProcessMetrics();
    const all = await collected();
    const memory = points(all, 'finbank.process.memory');
    const cpu = points(all, 'finbank.process.cpu.time');
    expect(memory).toHaveLength(1);
    expect(cpu).toHaveLength(1);
    expect([memory[0]?.attributes, cpu[0]?.attributes]).toEqual([{}, {}]);
    expect(typeof memory[0]?.value === 'number' && memory[0].value > 1_000_000).toBe(true);
    expect(typeof cpu[0]?.value === 'number' && cpu[0].value > 0).toBe(true);
    expect(all.find((m) => m.descriptor.name === 'finbank.process.memory')?.descriptor.unit).toBe('By');
    expect(all.find((m) => m.descriptor.name === 'finbank.process.cpu.time')?.descriptor.unit).toBe('s');
  });

  it('atributo fora da lista e medidores das instrumentações automáticas são descartados', async () => {
    metrics.getMeter(METER_NAME).createCounter('finbank.pix.payments').add(1, { 'finbank.result': 'COMPLETED', 'finbank.workspace_id': 'w-1', email: 'pessoa@exemplo.test' });
    metrics.getMeter('@opentelemetry/instrumentation-http').createHistogram('http.server.request.duration').record(1, { 'server.address': 'host' });
    const all = await collected();
    expect(all.map((m) => m.descriptor.name).filter((n) => !(n in INSTRUMENTS))).toEqual([]);
    const exported = JSON.stringify(all.map((m) => m.dataPoints.map((p) => p.attributes)));
    expect(exported).not.toMatch(/w-1|pessoa@|workspace_id|server\.address/);
  });

  it('valor fora do formato restrito vira OTHER; status agrupado por classe', async () => {
    countPixPayment('COMPLETED', 'texto com espaço e @', 'PIX_KEY');
    recordHttpRequest('GET', 'unmatched', 503, 0.001);
    const all = await collected();
    expect(points(all, 'finbank.pix.payments').some((p) => p.attributes['finbank.reason'] === 'OTHER')).toBe(true);
    expect(points(all, 'finbank.http.server.request.duration').some((p) => p.attributes['http.response.status_class'] === '5xx' && p.attributes['http.route'] === 'unmatched')).toBe(true);
  });
});

describe('configuração das métricas', () => {
  it('padrão: desligadas, mesmo com destino informado', () => {
    expect(loadMetricExportConfig({})).toEqual({ exporter: 'none', endpoint: null });
    expect(loadMetricExportConfig({ METRIC_OTLP_ENDPOINT: 'http://otel-collector:4318/v1/metrics' })).toEqual({ exporter: 'none', endpoint: null });
  });

  it.each(['http://127.0.0.1:4318/v1/metrics', 'http://otel-collector:4318/v1/metrics'])('OTLP para o próprio ambiente: %s', (endpoint) => {
    expect(loadMetricExportConfig({ METRIC_EXPORTER: 'otlp', METRIC_OTLP_ENDPOINT: endpoint })).toEqual({ exporter: 'otlp', endpoint });
  });

  it.each([
    ['METRIC_EXPORTER', { METRIC_EXPORTER: 'prometheus' }],
    ['METRIC_OTLP_ENDPOINT', { METRIC_EXPORTER: 'otlp' }],
    ['METRIC_OTLP_ENDPOINT', { METRIC_EXPORTER: 'otlp', METRIC_OTLP_ENDPOINT: 'https://metrics.example.com/v1/metrics' }],
    ['METRIC_OTLP_ENDPOINT', { METRIC_EXPORTER: 'otlp', METRIC_OTLP_ENDPOINT: 'http://usuario:senha@collector:4318/v1/metrics' }],
  ])('recusa %s inválido com mensagem fixa, sem ecoar o valor', (variable, env) => {
    try {
      loadMetricExportConfig(env);
      throw new Error('esperava recusa');
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidConfigError);
      expect((error as InvalidConfigError).variable).toBe(variable);
      expect((error as Error).message).not.toMatch(/example\.com|senha|prometheus/);
    }
  });

  it('API e worker leem a configuração das métricas na partida', () => {
    const base = { DATABASE_URL: 'postgresql://u:p@localhost:5432/db', METRIC_EXPORTER: 'otlp', METRIC_OTLP_ENDPOINT: 'http://otel-collector:4318/v1/metrics' };
    expect(loadAppConfig(base).metricExport).toEqual({ exporter: 'otlp', endpoint: 'http://otel-collector:4318/v1/metrics' });
    expect(loadWorkerConfig(base).metricExport).toEqual({ exporter: 'otlp', endpoint: 'http://otel-collector:4318/v1/metrics' });
  });
});
