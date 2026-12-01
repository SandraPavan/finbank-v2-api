import { describe, expect, it, vi } from 'vitest';
import { loadAppConfig, InvalidConfigError } from '../../../src/config/app-config.js';
import { JsonLog } from '../../../src/observability/json-log.js';
import type { LogFields } from '../../../src/observability/log.js';
import { NestLog } from '../../../src/observability/nest-log.js';

const CLOCK = () => new Date('2026-11-30T15:00:00.123Z');

function capture(level: 'debug' | 'info' | 'warn' | 'error' | 'silent' = 'debug') {
  const lines: string[] = [];
  const log = new JsonLog({ level, environment: 'ISOLATED', sink: (line) => lines.push(line), clock: CLOCK });
  return { log, lines, entries: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>) };
}

describe('log estruturado', () => {
  it('uma linha JSON com os campos fixos e os opcionais permitidos', () => {
    const { log, lines, entries } = capture();
    log.write('info', 'http.request', { method: 'GET', route: '/api/v1/accounts/me', status: 200, durationMs: 3.4, correlationId: 'corr-12345678' });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.endsWith('\n')).toBe(true);
    expect(lines[0]?.slice(0, -1)).not.toContain('\n');
    expect(entries()[0]).toEqual({
      timestamp: '2026-11-30T15:00:00.123Z', service: 'finbank-v2-api', environment: 'ISOLATED', level: 'info', event: 'http.request',
      method: 'GET', route: '/api/v1/accounts/me', status: 200, durationMs: 3.4, correlationId: 'corr-12345678',
    });
  });

  it('descarta campo fora da lista e valor fora do formato, mesmo por descuido', () => {
    const { log, entries } = capture();
    const fields = {
      result: 'ok', body: '{"password":"segredo"}', email: 'pessoa@example.test', code: 'pessoa@example.test',
      message: 'linha\nquebrada', route: '/api/v1/x?senha=1', status: Number.NaN, count: '3', cookie: 'finbank_session=abc',
    } as unknown as LogFields;
    log.write('warn', 'http.request', fields);
    expect(entries()[0]).toEqual({ timestamp: '2026-11-30T15:00:00.123Z', service: 'finbank-v2-api', environment: 'ISOLATED', level: 'warn', event: 'http.request', result: 'ok' });
  });

  it.each<['debug' | 'info' | 'warn' | 'error' | 'silent', number]>([['debug', 4], ['info', 3], ['warn', 2], ['error', 1], ['silent', 0]])('nível mínimo %s', (level, expected) => {
    const { log, lines } = capture(level);
    for (const severity of ['debug', 'info', 'warn', 'error'] as const) {
      log.write(severity, 'nest.log', { message: severity });
    }
    expect(lines).toHaveLength(expected);
  });

  it('falha do destino nunca chega a quem registra', () => {
    const log = new JsonLog({ level: 'info', environment: 'ISOLATED', sink: () => { throw new Error('EPIPE'); } });
    expect(() => log.write('error', 'http.unexpected_error', { errorType: 'Error' })).not.toThrow();
  });

  it('logs do NestJS: só mensagem e contexto em texto; pilha e objetos descartados', () => {
    const { log, entries } = capture();
    const nest = new NestLog(log);
    nest.log('Nest application successfully started', 'NestApplication');
    nest.error('Falhou', 'Error: segredo\n    at x (/app/y.js:1:1)', 'ExceptionsHandler');
    nest.verbose({ objeto: 'com dados' }, 'Contexto');
    expect(entries().map((e) => [e['level'], e['message'], e['context']])).toEqual([
      ['info', 'Nest application successfully started', 'NestApplication'],
      ['error', 'Falhou', 'ExceptionsHandler'],
      ['debug', undefined, 'Contexto'],
    ]);
    expect(JSON.stringify(entries())).not.toContain('segredo');
  });
});

describe('LOG_LEVEL', () => {
  const load = (LOG_LEVEL?: string) => loadAppConfig({ DATABASE_URL: 'postgresql://u:s@localhost:5432/db', ...(LOG_LEVEL === undefined ? {} : { LOG_LEVEL }) });

  it('padrão info; aceita os níveis conhecidos', () => {
    expect(load().logLevel).toBe('info');
    for (const level of ['debug', 'info', 'warn', 'error', 'silent']) {
      expect(load(level).logLevel).toBe(level);
    }
  });

  it.each(['INFO', 'trace', '', 'verbose'])('recusa %j com mensagem fixa, sem ecoar o valor', (value) => {
    const attempt = () => load(value);
    expect(attempt).toThrow(InvalidConfigError);
    try {
      attempt();
    } catch (error) {
      expect((error as Error).message).toBe("Configuração inválida: LOG_LEVEL deve ser 'debug', 'info', 'warn', 'error' ou 'silent'.");
    }
  });
});

describe('isolamento do relógio', () => {
  it('o horário é o real (UTC), nunca a data simulada', () => {
    const spy = vi.fn(() => new Date('2026-11-30T12:00:00.000Z'));
    const lines: string[] = [];
    new JsonLog({ level: 'info', environment: 'SHARED', sink: (line) => lines.push(line), clock: spy }).write('info', 'app.started');
    expect(spy).toHaveBeenCalledOnce();
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ timestamp: '2026-11-30T12:00:00.000Z' });
  });
});
