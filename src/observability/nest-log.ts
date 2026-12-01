import type { LoggerService } from '@nestjs/common';
import type { EventLog, Severity } from './log.js';

/**
 * Logs internos do NestJS como `nest.log`. Só a mensagem (texto) e o contexto; pilhas e objetos são descartados,
 * porque podem conter dados recebidos. O adaptador JSON ainda descarta textos fora do formato permitido.
 */
export class NestLog implements LoggerService {
  constructor(private readonly target: EventLog) {}

  log(message: unknown, ...rest: unknown[]): void {
    this.emit('info', message, rest);
  }

  error(message: unknown, ...rest: unknown[]): void {
    this.emit('error', message, rest);
  }

  warn(message: unknown, ...rest: unknown[]): void {
    this.emit('warn', message, rest);
  }

  debug(message: unknown, ...rest: unknown[]): void {
    this.emit('debug', message, rest);
  }

  verbose(message: unknown, ...rest: unknown[]): void {
    this.emit('debug', message, rest);
  }

  fatal(message: unknown, ...rest: unknown[]): void {
    this.emit('error', message, rest);
  }

  private emit(level: Severity, message: unknown, rest: readonly unknown[]): void {
    const context = rest.at(-1);
    this.target.write(level, 'nest.log', {
      ...(typeof message === 'string' ? { message } : {}),
      ...(typeof context === 'string' ? { context } : {}),
    });
  }
}
