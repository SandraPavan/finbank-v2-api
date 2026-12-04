import { mirrorLog } from './otlp-logs.js';
import { type EventLog, type LogEvent, type LogFields, type LogLevel, NUMBER_FIELDS, type Severity, TEXT_FIELDS } from './log.js';

/** Destino de uma linha já serializada; nos testes, um coletor. */
export type LogSink = (line: string) => void;

const RANK: Readonly<Record<LogLevel, number>> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
export const SERVICE = 'finbank-v2-api';
/** Nome do processo do worker de PIX Automático (DEV-056) nos logs e traces. */
export const WORKER_SERVICE = 'finbank-v2-worker';
/**
 * Texto curto de um conjunto restrito: letras, dígitos, espaço e pontuação de identificadores e rotas. Sem `@`, `=`, `?`,
 * `&`, aspas duplas ou quebras de linha: e-mails, consultas, cookies e cabeçalhos não passam, mesmo por descuido.
 */
const SAFE_TEXT = /^[\p{L}\p{N} ._:/,(){}'-]{1,200}$/u;

let guarded = false;

/** Saída padrão; um erro assíncrono do stream (ex.: EPIPE) não derruba o processo. */
export function stdoutSink(line: string): void {
  if (!guarded) {
    process.stdout.on('error', () => undefined);
    guarded = true;
  }
  process.stdout.write(line);
}

/** Uma linha JSON por evento. Campos e valores fora da lista de permissão são descartados. */
export class JsonLog implements EventLog {
  private readonly level: LogLevel;
  private readonly environment: string;
  private readonly sink: LogSink;
  private readonly clock: () => Date;
  private readonly service: string;

  constructor(options: { readonly level: LogLevel; readonly environment: string; readonly sink?: LogSink; readonly clock?: () => Date; readonly service?: string }) {
    this.level = options.level;
    this.environment = options.environment;
    this.sink = options.sink ?? stdoutSink;
    this.clock = options.clock ?? (() => new Date());
    this.service = options.service ?? SERVICE;
  }

  enabled(level: Severity): boolean {
    return RANK[level] >= RANK[this.level];
  }

  write(level: Severity, event: LogEvent, fields: LogFields = {}): void {
    if (!this.enabled(level)) {
      return;
    }
    try {
      const entry: Record<string, string | number> = {
        timestamp: this.clock().toISOString(),
        service: this.service,
        environment: this.environment,
        level,
        event,
      };
      const source = fields as Readonly<Record<string, unknown>>;
      for (const name of TEXT_FIELDS) {
        const value = source[name];
        if (typeof value === 'string' && SAFE_TEXT.test(value)) {
          entry[name] = value;
        }
      }
      for (const name of NUMBER_FIELDS) {
        const value = source[name];
        if (typeof value === 'number' && Number.isFinite(value)) {
          entry[name] = value;
        }
      }
      const line = JSON.stringify(entry);
      this.sink(`${line}\n`);
      // Mesma linha para o Collector, só quando a cópia por OTLP está ligada (DEV-062).
      mirrorLog(level, line);
    } catch {
      // Falha de observabilidade nunca muda o resultado de quem registrou (OBS-011).
    }
  }
}
