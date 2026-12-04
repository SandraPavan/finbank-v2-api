// Cópia dos logs por OTLP (DEV-062): o mesmo registro da saída padrão, já filtrado pela lista de permissão, vai também
// ao Collector do ambiente quando LOG_EXPORTER=otlp. Sem espelho registrado (padrão), nada acontece. Domínio e aplicação
// não importam este arquivo. Qualquer falha aqui é descartada: o log em stdout e a operação seguem iguais (OBS-011).
import { type LogRecord, SeverityNumber } from '@opentelemetry/api';
import type { Severity } from './log.js';

/** Recebe o nível e a linha JSON já serializada (sem a quebra de linha). */
export type LogMirror = (level: Severity, line: string) => void;

let mirror: LogMirror | null = null;

const SEVERITY: Readonly<Record<Severity, SeverityNumber>> = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
};

/** Registrado só pelo preload de telemetria; `null` desliga. */
export function setLogMirror(next: LogMirror | null): void {
  mirror = next;
}

/** Chamado pelo `JsonLog` depois de filtrar e serializar. Nunca lança. */
export function mirrorLog(level: Severity, line: string): void {
  if (mirror === null) {
    return;
  }
  try {
    mirror(level, line);
  } catch {
    // Falha de observabilidade nunca muda o resultado de quem registrou.
  }
}

/**
 * Espelho sobre um logger do OpenTelemetry: corpo igual à linha da saída padrão (os campos são os mesmos, já filtrados)
 * e só o nível como atributo, para o índice de baixa cardinalidade. O trace ativo segue pelo contexto.
 */
export function otlpMirror(logger: { emit(record: LogRecord): void }): LogMirror {
  return (level, line) => {
    logger.emit({ severityNumber: SEVERITY[level], severityText: level, body: line, attributes: { level } });
  };
}
