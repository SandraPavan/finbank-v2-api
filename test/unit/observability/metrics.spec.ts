// Métricas da aplicação (DEV-063): instrumentos próprios com atributos só da lista, tudo o mais descartado pelas views,
// nenhuma falha que chegue a quem mede e configuração restrita ao próprio ambiente.
import { metrics } from '@opentelemetry/api';
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, type MetricData, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PAYMENT_MODALITIES, PIX_PAYMENT_STATUSES, REJECTION_REASONS } from '../../../src/pix-payment/domain/pix-payment.js';
import { DELIVERY_OUTCOMES } from '../../../src/notifications/application/outbox-delivery.service.js';
import { EXECUTION_OUTCOMES } from '../../../src/pix-automatic/application/pix-automatic-processing.service.js';
import { EXECUTION_REJECTIONS } from '../../../src/pix-automatic/domain/execution.js';
import { FAILURE_CLASSES, isTransient } from '../../../src/shared/failure-class.js';
import { InvalidConfigError, loadAppConfig, loadMetricExportConfig } from '../../../src/config/app-config.js';
import { loadWorkerConfig } from '../../../src/config/worker-config.js';
import {
  countEducationalCredit, countIntegrityRefusal, countOutboxDelivery, countPersistenceFailure, countPixAutomaticExecution, countPixPayment, countRetry,
  countWorkerCycle, countWorkspacePreparation, INSTRUMENTS, METER_NAME, recordHttpRequest, setBacklog, startCounters, startProcessMetrics, type ZeroStart, ZERO_START,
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

describe('contadores iniciados em zero (DEV-086)', () => {
  type Combination = Readonly<Record<string, string>>;
  const zeros = (process: ZeroStart, name: string): Combination[] => ZERO_START[process].filter(([counter]) => counter === name).map(([, attributes]) => attributes);
  const results = (process: ZeroStart, name: string) => zeros(process, name).map((a) => a['finbank.result']);

  async function exported(process: ZeroStart, after: () => void = () => undefined): Promise<MetricData[]> {
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const provider = new MeterProvider({ views: metricViews(), readers: [new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 })] });
    metrics.setGlobalMeterProvider(provider);
    try {
      startCounters(process);
      after();
      await provider.forceFlush();
      return exporter.getMetrics().at(-1)?.scopeMetrics.flatMap((scope) => scope.metrics) ?? [];
    } finally {
      await provider.shutdown();
      metrics.disable();
    }
  }

  it.each(['API', 'WORKER'] as const)('%s: cada combinação declarada sai com zero, só com todos os atributos da lista', async (process) => {
    // Fora os medidos do próprio processo: CPU, memória, idade do ciclo e filas.
    const observed = ['finbank.process.cpu.time', 'finbank.process.memory', 'finbank.worker.last_cycle_age', 'finbank.backlog'];
    const sums = (await exported(process)).filter((m) => !observed.includes(m.descriptor.name));
    const points = sums.flatMap((m) => m.dataPoints.map((p) => ({ name: m.descriptor.name, attributes: { ...p.attributes }, value: p.value })));
    expect(points).toHaveLength(ZERO_START[process].length);
    expect(points).toEqual(expect.arrayContaining(ZERO_START[process].map(([name, attributes]) => ({ name, attributes, value: 0 }))));
    for (const point of points) {
      expect(Object.keys(point.attributes).sort(), point.name).toEqual([...INSTRUMENTS[point.name as keyof typeof INSTRUMENTS]].sort());
    }
  });

  it('a primeira operação soma na série que já existe', async () => {
    const all = await exported('API', () => countPixPayment('COMPLETED', null, 'PIX_KEY'));
    const payments = all.filter((m) => m.descriptor.name === 'finbank.pix.payments').flatMap((m) => m.dataPoints.map((p) => ({ attributes: { ...p.attributes }, value: p.value })));
    expect(payments).toHaveLength(zeros('API', 'finbank.pix.payments').length);
    expect(payments.filter((p) => p.value === 1).map((p) => p.attributes)).toEqual([{ 'finbank.result': 'COMPLETED', 'finbank.reason': 'NONE', 'finbank.modality': 'PIX_KEY' }]);
  });

  it('as combinações seguem as listas do domínio', () => {
    expect(PIX_PAYMENT_STATUSES).toEqual(['COMPLETED', 'REJECTED']);
    expect(zeros('API', 'finbank.pix.payments')).toEqual(PAYMENT_MODALITIES.flatMap((modality) => [
      { 'finbank.result': 'COMPLETED', 'finbank.reason': 'NONE', 'finbank.modality': modality },
      ...REJECTION_REASONS.map((reason) => ({ 'finbank.result': 'REJECTED', 'finbank.reason': reason, 'finbank.modality': modality })),
    ]));
    const executions = zeros('WORKER', 'finbank.pix_automatic.executions');
    const reasons = (result: string) => executions.filter((a) => a['finbank.result'] === result).map((a) => a['finbank.reason']);
    expect([...new Set(executions.map((a) => a['finbank.result']))].sort()).toEqual([...EXECUTION_OUTCOMES].sort());
    expect(reasons('REJECTED')).toEqual([...EXECUTION_REJECTIONS]);
    expect(reasons('RETRY_SCHEDULED')).toEqual(FAILURE_CLASSES.filter((failure) => isTransient(failure)));
    expect(reasons('SUSPENDED')).toEqual([...FAILURE_CLASSES]);
    expect(results('WORKER', 'finbank.outbox.deliveries')).toEqual([...DELIVERY_OUTCOMES]);
    expect(zeros('WORKER', 'finbank.persistence.failures').map((a) => a['finbank.failure_class'])).toEqual([...FAILURE_CLASSES]);
  });

  it('cada processo inicia só o que conta', () => {
    const names = (process: ZeroStart) => new Set(ZERO_START[process].map(([name]) => name));
    expect([...names('API')].sort()).toEqual(['finbank.educational_credits', 'finbank.integrity.refusals', 'finbank.persistence.failures', 'finbank.pix.payments', 'finbank.workspace.preparations']);
    expect([...names('WORKER')].sort()).toEqual(['finbank.integrity.refusals', 'finbank.outbox.deliveries', 'finbank.persistence.failures', 'finbank.pix_automatic.executions', 'finbank.retries', 'finbank.worker.cycles']);
  });

  it('falha da telemetria não chega à partida', () => {
    metrics.setGlobalMeterProvider({ getMeter: () => { throw new Error('medidor indisponível'); } });
    try {
      expect(() => startCounters('API')).not.toThrow();
    } finally {
      metrics.disable();
    }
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
