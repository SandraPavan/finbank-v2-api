// Logs estruturados (DEV-046): eventos com nomes estáveis e campos por lista de permissão (baseline 06 §4 e §5).
// Sem dados pessoais nem segredos: o adaptador descarta qualquer campo fora da lista e qualquer valor fora do formato.

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export type Severity = Exclude<LogLevel, 'silent'>;

export const LOG_EVENTS = ['http.request', 'http.unexpected_error', 'health.database', 'app.started', 'app.start_failed', 'nest.log', 'worker.started', 'worker.cycle', 'worker.cycle_failed', 'worker.execution', 'worker.outbox', 'worker.stopped'] as const;
export type LogEvent = (typeof LOG_EVENTS)[number];

/** Campos opcionais permitidos. Nada além deles sai no log. */
export interface LogFields {
  readonly correlationId?: string;
  /** Preenchido a partir da DEV-047 (traces); até lá, ausente. */
  readonly traceId?: string;
  readonly spanId?: string;
  readonly workspaceId?: string;
  readonly operationId?: string;
  readonly method?: string;
  /** Rota com parâmetros (`/api/v1/facilitator/workspaces/:workspaceId`), nunca a URL recebida. */
  readonly route?: string;
  readonly status?: number;
  readonly durationMs?: number;
  readonly result?: string;
  readonly code?: string;
  readonly modality?: string;
  readonly count?: number;
  readonly context?: string;
  readonly errorType?: string;
  /** Só textos fixos do próprio código. */
  readonly message?: string;
}

export const TEXT_FIELDS = ['correlationId', 'traceId', 'spanId', 'workspaceId', 'operationId', 'method', 'route', 'result', 'code', 'modality', 'context', 'errorType', 'message'] as const;
export const NUMBER_FIELDS = ['status', 'durationMs', 'count'] as const;

/** Porta do log: escrever nunca lança exceção para quem chama. */
export interface EventLog {
  write(level: Severity, event: LogEvent, fields?: LogFields): void;
}

export const EVENT_LOG = Symbol('EVENT_LOG');

export function isLogLevel(value: unknown): value is LogLevel {
  return LOG_LEVELS.some((level) => level === value);
}
