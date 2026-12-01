import { afterEach, describe, expect, it, vi } from 'vitest';
import { HealthService, READINESS_TIMEOUT_MS, type DatabaseProbe } from '../../src/health/health.service.js';
import type { EventLog } from '../../src/observability/log.js';
import { DatabaseUnavailableError } from '../../src/persistence/database-errors.js';

function recorder() {
  return { write: vi.fn<EventLog['write']>() };
}

function probe(...outcomes: Array<'up' | Error>): DatabaseProbe & { ping: ReturnType<typeof vi.fn> } {
  const ping = vi.fn((): Promise<void> => {
    const next = outcomes.length > 1 ? outcomes.shift() : outcomes[0];
    return next instanceof Error ? Promise.reject(next) : Promise.resolve();
  });
  return { ping };
}

describe('HealthService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('liveness não consulta o banco', () => {
    const database = probe(new DatabaseUnavailableError('DatabaseNotReachable'));
    expect(new HealthService(database, recorder()).getLiveness()).toEqual({ status: 'ok' });
    expect(database.ping).not.toHaveBeenCalled();
  });

  it('readiness reporta up com o limite técnico de tempo', async () => {
    const database = probe('up');
    await expect(new HealthService(database, recorder()).getReadiness()).resolves.toEqual({
      status: 'ok',
      checks: { database: 'up' },
    });
    expect(database.ping).toHaveBeenCalledWith(READINESS_TIMEOUT_MS);
  });

  it.each([
    new DatabaseUnavailableError('DatabaseNotReachable'),
    new DatabaseUnavailableError('PingTimeout'),
    new Error('postgresql://usuario:segredo-x@db-interno:5432/finbank falhou'),
  ])('readiness reporta down sem detalhes no payload (%s)', async (failure) => {
    const result = await new HealthService(probe(failure), recorder()).getReadiness();
    expect(result).toEqual({ status: 'unavailable', checks: { database: 'down' } });
  });

  it('registra somente transições de estado, com mensagem sanitizada', async () => {
    const log = recorder();
    const raw = new Error('connect ECONNREFUSED db-interno:5432 usuario segredo-x');
    const service = new HealthService(
      probe('up', new DatabaseUnavailableError('DatabaseNotReachable'), new DatabaseUnavailableError('DatabaseNotReachable'), raw, 'up', 'up'),
      log,
    );

    for (let i = 0; i < 6; i += 1) {
      await service.getReadiness();
    }

    expect(log.write.mock.calls).toEqual([
      ['warn', 'health.database', { result: 'DOWN', message: 'Banco de dados indisponível (DatabaseNotReachable).' }],
      ['info', 'health.database', { result: 'UP', message: 'Banco de dados disponível novamente.' }],
    ]);
    const logged = JSON.stringify(log.write.mock.calls);
    expect(logged).not.toMatch(/segredo|usuario|db-interno|5432|ECONNREFUSED/);
  });

  it('erro não sanitizado vira mensagem genérica no log', async () => {
    const log = recorder();
    await new HealthService(probe(new Error('senha=segredo-x host=db-interno')), log).getReadiness();
    expect(log.write).toHaveBeenCalledWith('warn', 'health.database', { result: 'DOWN', message: 'Banco de dados indisponível.' });
  });
});
