// Configuração do worker de PIX Automático (DEV-056), validada na partida. Os valores iniciais vêm do v0.9.3 §22.2 e são
// configuráveis (N7). Mensagens de erro nunca trazem o valor recebido.
import type { LogLevel } from '../observability/log.js';
import type { DeliveryPolicy } from '../notifications/domain/delivery.js';
import type { RecoveryPolicy } from '../pix-automatic/domain/recovery.js';
import { InvalidConfigError, loadLogExportConfig, loadMetricExportConfig, loadTraceConfig, type LogExportConfig, type MetricExportConfig, parseDatabaseUrl, parseEnvironmentKind, parseLogLevel, type TraceConfig } from './app-config.js';

export const DEFAULT_WORKER_CYCLE_SECONDS = 30;
export const DEFAULT_WORKER_LEASE_SECONDS = 60;
export const DEFAULT_WORKER_CLAIM_BATCH = 50;
export const DEFAULT_WORKER_WAKE_POLL_MS = 1_000;
export const DEFAULT_WORKER_RETRY_ATTEMPTS = 3;
export const DEFAULT_WORKER_RETRY_FIRST_DELAY_SECONDS = 60;
export const DEFAULT_WORKER_RETRY_NEXT_DELAY_SECONDS = 300;
export const DEFAULT_WORKER_RECOVERY_WINDOW_SECONDS = 86_400;
export const DEFAULT_WORKER_OUTBOX_BATCH = 100;
export const DEFAULT_WORKER_OUTBOX_ATTEMPTS = 5;
export const DEFAULT_WORKER_OUTBOX_RETRY_SECONDS = 30;

export interface WorkerConfig {
  readonly databaseUrl: string;
  readonly environment: 'ISOLATED' | 'SHARED';
  readonly logLevel: LogLevel;
  readonly trace: TraceConfig;
  /** Cópia dos logs por OTLP (DEV-062): desligada por padrão. */
  readonly logExport: LogExportConfig;
  /** Métricas por OTLP (DEV-063): desligadas por padrão. */
  readonly metricExport: MetricExportConfig;
  /** Intervalo do ciclo completo, em segundos. */
  readonly cycleSeconds: number;
  /** Duração da reivindicação de uma ocorrência, pelo tempo real. */
  readonly leaseSeconds: number;
  /** Ocorrências reivindicadas por workspace em cada ciclo. */
  readonly claimBatch: number;
  /** Intervalo da consulta aos pedidos de ciclo imediato (varredura), em milissegundos. */
  readonly wakePollMs: number;
  /** Série de tentativas técnicas (DEV-058, D58): tentativas, intervalos e janela pelo tempo real. */
  readonly recovery: RecoveryPolicy;
  /** Entrega da outbox (DEV-059): eventos por lote, tentativas e espera inicial (dobra a cada falha, até 1 h). */
  readonly outbox: { readonly batch: number; readonly policy: DeliveryPolicy };
}

function bounded(variable: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined) {
    return fallback;
  }
  const value = /^[0-9]{1,6}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(value >= min && value <= max)) {
    throw new InvalidConfigError(variable, `deve ser um inteiro entre ${String(min)} e ${String(max)}`);
  }
  return value;
}

export function loadWorkerConfig(env: Readonly<Record<string, string | undefined>>): WorkerConfig {
  return {
    databaseUrl: parseDatabaseUrl(env['DATABASE_URL']),
    environment: parseEnvironmentKind(env['FINBANK_ENVIRONMENT']),
    logLevel: parseLogLevel(env['LOG_LEVEL']),
    trace: loadTraceConfig(env),
    logExport: loadLogExportConfig(env),
    metricExport: loadMetricExportConfig(env),
    cycleSeconds: bounded('WORKER_CYCLE_SECONDS', env['WORKER_CYCLE_SECONDS'], DEFAULT_WORKER_CYCLE_SECONDS, 1, 3_600),
    leaseSeconds: bounded('WORKER_LEASE_SECONDS', env['WORKER_LEASE_SECONDS'], DEFAULT_WORKER_LEASE_SECONDS, 1, 600),
    claimBatch: bounded('WORKER_CLAIM_BATCH', env['WORKER_CLAIM_BATCH'], DEFAULT_WORKER_CLAIM_BATCH, 1, 500),
    wakePollMs: bounded('WORKER_WAKE_POLL_MS', env['WORKER_WAKE_POLL_MS'], DEFAULT_WORKER_WAKE_POLL_MS, 100, 10_000),
    recovery: {
      attempts: bounded('WORKER_RETRY_ATTEMPTS', env['WORKER_RETRY_ATTEMPTS'], DEFAULT_WORKER_RETRY_ATTEMPTS, 1, 10),
      firstDelaySeconds: bounded('WORKER_RETRY_FIRST_DELAY_SECONDS', env['WORKER_RETRY_FIRST_DELAY_SECONDS'], DEFAULT_WORKER_RETRY_FIRST_DELAY_SECONDS, 1, 3_600),
      nextDelaySeconds: bounded('WORKER_RETRY_NEXT_DELAY_SECONDS', env['WORKER_RETRY_NEXT_DELAY_SECONDS'], DEFAULT_WORKER_RETRY_NEXT_DELAY_SECONDS, 1, 86_400),
      windowSeconds: bounded('WORKER_RECOVERY_WINDOW_SECONDS', env['WORKER_RECOVERY_WINDOW_SECONDS'], DEFAULT_WORKER_RECOVERY_WINDOW_SECONDS, 60, 604_800),
    },
    outbox: {
      batch: bounded('WORKER_OUTBOX_BATCH', env['WORKER_OUTBOX_BATCH'], DEFAULT_WORKER_OUTBOX_BATCH, 1, 500),
      policy: {
        attempts: bounded('WORKER_OUTBOX_ATTEMPTS', env['WORKER_OUTBOX_ATTEMPTS'], DEFAULT_WORKER_OUTBOX_ATTEMPTS, 1, 20),
        retrySeconds: bounded('WORKER_OUTBOX_RETRY_SECONDS', env['WORKER_OUTBOX_RETRY_SECONDS'], DEFAULT_WORKER_OUTBOX_RETRY_SECONDS, 1, 3_600),
      },
    },
  };
}
