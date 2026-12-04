// Métricas da aplicação (DEV-063) sobre a API do OpenTelemetry, no-op sem o SDK (METRIC_EXPORTER=none, padrão). Domínio
// e aplicação não importam este arquivo (teste de arquitetura): só adaptadores, a fronteira HTTP e o laço do worker.
// Cardinalidade por lista de permissão: cada instrumento declara os atributos aceitos, todos de conjuntos fechados
// (método, rota declarada, classe de status, resultado, motivo, modalidade, tipo); nunca workspace, cliente, pagamento,
// trace, chave PIX, e-mail ou valor. O preload transforma a mesma lista nas views do SDK, que descartam qualquer outro
// atributo e qualquer instrumento de outra origem (as instrumentações automáticas também medem, com atributos que não
// queremos).
import { type Attributes, type Counter, type Histogram, type Meter, metrics } from '@opentelemetry/api';

export const METER_NAME = 'finbank-v2';

/** Instrumentos e os únicos atributos que cada um aceita. */
export const INSTRUMENTS = {
  'finbank.http.server.request.duration': ['http.request.method', 'http.route', 'http.response.status_class'],
  'finbank.persistence.failures': ['finbank.failure_class'],
  'finbank.pix.payments': ['finbank.result', 'finbank.reason', 'finbank.modality'],
  'finbank.educational_credits': ['finbank.result'],
  'finbank.integrity.refusals': ['finbank.operation_type'],
  'finbank.workspace.preparations': ['finbank.result'],
  'finbank.pix_automatic.executions': ['finbank.result', 'finbank.reason'],
  'finbank.outbox.deliveries': ['finbank.result'],
  'finbank.retries': ['finbank.kind'],
  'finbank.worker.cycles': ['finbank.result'],
  'finbank.worker.last_cycle_age': [],
  'finbank.backlog': ['finbank.queue'],
  'finbank.process.memory': [],
  'finbank.process.cpu.time': [],
} as const satisfies Record<string, readonly string[]>;
export type InstrumentName = keyof typeof INSTRUMENTS;

/** Limites dos baldes da duração HTTP, em segundos (técnicos, não metas). */
export const DURATION_BUCKETS: readonly number[] = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/** Texto aceito como valor de atributo: identificadores de enumeração e rotas declaradas, nunca texto livre. */
const SAFE_VALUE = /^[A-Za-z0-9_:/{}.-]{1,120}$/;

function clean(attributes: Readonly<Record<string, string | null | undefined>>): Attributes {
  const result: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== null && value !== undefined) {
      result[key] = SAFE_VALUE.test(value) ? value : 'OTHER';
    }
  }
  return result;
}

export type BacklogQueue = 'OCCURRENCE_DUE' | 'OCCURRENCE_SUSPENDED' | 'OUTBOX_PENDING' | 'OUTBOX_RETRY';

/** Estado observado pelos gauges, escrito pelo worker. */
const observed: { lastCycleAt: number | null; backlog: Partial<Record<BacklogQueue, number>> } = { lastCycleAt: null, backlog: {} };

interface Instruments {
  readonly meter: Meter;
  readonly httpDuration: Histogram;
  readonly counters: Readonly<Record<Exclude<InstrumentName, 'finbank.http.server.request.duration' | 'finbank.worker.last_cycle_age' | 'finbank.backlog' | 'finbank.process.memory' | 'finbank.process.cpu.time'>, Counter>>;
}

let cache: { provider: unknown; instruments: Instruments } | null = null;

/** Instrumentos do provedor global vigente (no-op até o preload registrar o SDK). */
function instruments(): Instruments {
  const provider = metrics.getMeterProvider();
  if (cache?.provider === provider) {
    return cache.instruments;
  }
  const meter = metrics.getMeter(METER_NAME);
  const counter = (name: InstrumentName, description: string): Counter => meter.createCounter(name, { description });
  const created: Instruments = {
    meter,
    httpDuration: meter.createHistogram('finbank.http.server.request.duration', { unit: 's', description: 'Duração das requisições de /api' }),
    counters: {
      'finbank.persistence.failures': counter('finbank.persistence.failures', 'Falhas técnicas de persistência, por classe'),
      'finbank.pix.payments': counter('finbank.pix.payments', 'Pagamentos PIX novos, por resultado, motivo e modalidade'),
      'finbank.educational_credits': counter('finbank.educational_credits', 'Créditos educacionais, por resultado'),
      'finbank.integrity.refusals': counter('finbank.integrity.refusals', 'Operações barradas pelo bloqueio de integridade, por tipo'),
      'finbank.workspace.preparations': counter('finbank.workspace.preparations', 'Preparações de turma, por resultado'),
      'finbank.pix_automatic.executions': counter('finbank.pix_automatic.executions', 'Ocorrências do PIX Automático processadas, por resultado e motivo'),
      'finbank.outbox.deliveries': counter('finbank.outbox.deliveries', 'Entregas da outbox, por resultado'),
      'finbank.retries': counter('finbank.retries', 'Novas tentativas técnicas agendadas, por tipo'),
      'finbank.worker.cycles': counter('finbank.worker.cycles', 'Ciclos do worker, por resultado'),
    },
  };
  meter.createObservableGauge('finbank.worker.last_cycle_age', { unit: 's', description: 'Segundos desde o último ciclo concluído do worker' }).addCallback((result) => {
    if (observed.lastCycleAt !== null) {
      result.observe((Date.now() - observed.lastCycleAt) / 1_000);
    }
  });
  meter.createObservableGauge('finbank.backlog', { description: 'Itens aguardando, somados em todas as turmas, por fila' }).addCallback((result) => {
    for (const [queue, value] of Object.entries(observed.backlog)) {
      result.observe(value, { 'finbank.queue': queue });
    }
  });
  // Processo (DEV-064): memória residente e CPU do próprio Node.js, sem atributos. Enviados a cada envio desde a
  // partida, servem também de sinal de vida do serviço no dashboard (sem envio recente, o painel mostra "sem dados").
  meter.createObservableGauge('finbank.process.memory', { unit: 'By', description: 'Memória residente do processo' }).addCallback((result) => {
    result.observe(process.memoryUsage.rss());
  });
  meter.createObservableCounter('finbank.process.cpu.time', { unit: 's', description: 'Tempo de CPU do processo (usuário e sistema)' }).addCallback((result) => {
    const usage = process.cpuUsage();
    result.observe((usage.user + usage.system) / 1e6);
  });
  cache = { provider, instruments: created };
  return created;
}

/** Medição nunca falha para quem mede. */
function safely(work: () => void): void {
  try {
    work();
  } catch {
    // Falha de observabilidade nunca muda o resultado de quem mediu.
  }
}

function count(name: keyof Instruments['counters'], attributes: Readonly<Record<string, string | null | undefined>> = {}): void {
  safely(() => instruments().counters[name].add(1, clean(attributes)));
}

export function recordHttpRequest(method: string, route: string, status: number, seconds: number): void {
  safely(() => instruments().httpDuration.record(seconds, clean({ 'http.request.method': method, 'http.route': route, 'http.response.status_class': `${String(Math.floor(status / 100))}xx` })));
}

export function countPersistenceFailure(failureClass: string): void {
  count('finbank.persistence.failures', { 'finbank.failure_class': failureClass });
}

export function countPixPayment(result: string, reason: string | null, modality: string): void {
  count('finbank.pix.payments', { 'finbank.result': result, 'finbank.reason': reason ?? 'NONE', 'finbank.modality': modality });
}

export function countEducationalCredit(result: string): void {
  count('finbank.educational_credits', { 'finbank.result': result });
}

export function countIntegrityRefusal(operationType: 'PIX_PAYMENT' | 'EDUCATIONAL_CREDIT' | 'PIX_AUTOMATIC'): void {
  count('finbank.integrity.refusals', { 'finbank.operation_type': operationType });
}

export function countWorkspacePreparation(result: string): void {
  count('finbank.workspace.preparations', { 'finbank.result': result });
}

export function countPixAutomaticExecution(result: string, reason: string | null): void {
  count('finbank.pix_automatic.executions', { 'finbank.result': result, 'finbank.reason': reason ?? 'NONE' });
}

export function countOutboxDelivery(result: string): void {
  count('finbank.outbox.deliveries', { 'finbank.result': result });
}

export function countRetry(kind: 'OCCURRENCE' | 'OUTBOX'): void {
  count('finbank.retries', { 'finbank.kind': kind });
}

export function countWorkerCycle(result: 'DONE' | 'FAILED'): void {
  count('finbank.worker.cycles', { 'finbank.result': result });
  if (result === 'DONE') {
    observed.lastCycleAt = Date.now();
  }
  safely(() => instruments());
}

/** Totais das filas, lidos pelo worker; os gauges informam o último valor. */
export function setBacklog(backlog: Readonly<Record<BacklogQueue, number>>): void {
  observed.backlog = { ...backlog };
  safely(() => instruments());
}

/** Registra os instrumentos logo na partida (chamado pelo preload depois de ligar o SDK): memória e CPU do processo
 * passam a ser enviados mesmo antes da primeira operação. */
export function startProcessMetrics(): void {
  safely(() => instruments());
}
