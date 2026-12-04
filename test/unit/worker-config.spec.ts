// Configuração do worker (DEV-056): valores iniciais, limites e mensagens que nunca trazem o valor recebido.
import { describe, expect, it } from 'vitest';
import { InvalidConfigError } from '../../src/config/app-config.js';
import { loadWorkerConfig } from '../../src/config/worker-config.js';

const VALID_DB = 'postgresql://usuario:senha-secreta@localhost:5432/finbank';

describe('loadWorkerConfig', () => {
  it('usa os valores iniciais (ciclo de 30 s, lease de 60 s, lote de 50, sondagem de 1 s)', () => {
    const config = loadWorkerConfig({ DATABASE_URL: VALID_DB });
    expect(config).toMatchObject({ cycleSeconds: 30, leaseSeconds: 60, claimBatch: 50, wakePollMs: 1_000, environment: 'SHARED', logLevel: 'info' });
    // Recuperação (DEV-058, D58): 3 tentativas, 60 s, 300 s e janela de 24 h.
    expect(config.recovery).toEqual({ attempts: 3, firstDelaySeconds: 60, nextDelaySeconds: 300, windowSeconds: 86_400 });
    // Outbox (DEV-059): lote de 100, 5 tentativas e espera inicial de 30 s.
    expect(config.outbox).toEqual({ batch: 100, policy: { attempts: 5, retrySeconds: 30 } });
  });

  it('aceita os limites da outbox', () => {
    expect(loadWorkerConfig({ DATABASE_URL: VALID_DB, WORKER_OUTBOX_BATCH: '1', WORKER_OUTBOX_ATTEMPTS: '1', WORKER_OUTBOX_RETRY_SECONDS: '1' }).outbox)
      .toEqual({ batch: 1, policy: { attempts: 1, retrySeconds: 1 } });
    expect(loadWorkerConfig({ DATABASE_URL: VALID_DB, WORKER_OUTBOX_BATCH: '500', WORKER_OUTBOX_ATTEMPTS: '20', WORKER_OUTBOX_RETRY_SECONDS: '3600' }).outbox)
      .toEqual({ batch: 500, policy: { attempts: 20, retrySeconds: 3_600 } });
  });

  it('aceita os limites da recuperação', () => {
    expect(loadWorkerConfig({ DATABASE_URL: VALID_DB, WORKER_RETRY_ATTEMPTS: '1', WORKER_RETRY_FIRST_DELAY_SECONDS: '1', WORKER_RETRY_NEXT_DELAY_SECONDS: '1', WORKER_RECOVERY_WINDOW_SECONDS: '60' }).recovery)
      .toEqual({ attempts: 1, firstDelaySeconds: 1, nextDelaySeconds: 1, windowSeconds: 60 });
    expect(loadWorkerConfig({ DATABASE_URL: VALID_DB, WORKER_RETRY_ATTEMPTS: '10', WORKER_RETRY_FIRST_DELAY_SECONDS: '3600', WORKER_RETRY_NEXT_DELAY_SECONDS: '86400', WORKER_RECOVERY_WINDOW_SECONDS: '604800' }).recovery)
      .toEqual({ attempts: 10, firstDelaySeconds: 3_600, nextDelaySeconds: 86_400, windowSeconds: 604_800 });
  });

  it('aceita os limites de cada variável', () => {
    expect(loadWorkerConfig({ DATABASE_URL: VALID_DB, WORKER_CYCLE_SECONDS: '1', WORKER_LEASE_SECONDS: '600', WORKER_CLAIM_BATCH: '500', WORKER_WAKE_POLL_MS: '100' }))
      .toMatchObject({ cycleSeconds: 1, leaseSeconds: 600, claimBatch: 500, wakePollMs: 100 });
    expect(loadWorkerConfig({ DATABASE_URL: VALID_DB, WORKER_CYCLE_SECONDS: '3600', WORKER_LEASE_SECONDS: '1', WORKER_CLAIM_BATCH: '1', WORKER_WAKE_POLL_MS: '10000' }))
      .toMatchObject({ cycleSeconds: 3_600, leaseSeconds: 1, claimBatch: 1, wakePollMs: 10_000 });
  });

  it.each([
    ['WORKER_CYCLE_SECONDS', '0'], ['WORKER_CYCLE_SECONDS', '3601'], ['WORKER_CYCLE_SECONDS', '1.5'], ['WORKER_CYCLE_SECONDS', ' 30'],
    ['WORKER_LEASE_SECONDS', '0'], ['WORKER_LEASE_SECONDS', '601'], ['WORKER_LEASE_SECONDS', '-1'],
    ['WORKER_CLAIM_BATCH', '0'], ['WORKER_CLAIM_BATCH', '501'], ['WORKER_CLAIM_BATCH', 'abc'],
    ['WORKER_WAKE_POLL_MS', '99'], ['WORKER_WAKE_POLL_MS', '10001'], ['WORKER_WAKE_POLL_MS', ''],
    ['WORKER_RETRY_ATTEMPTS', '0'], ['WORKER_RETRY_ATTEMPTS', '11'],
    ['WORKER_RETRY_FIRST_DELAY_SECONDS', '0'], ['WORKER_RETRY_FIRST_DELAY_SECONDS', '3601'],
    ['WORKER_RETRY_NEXT_DELAY_SECONDS', '0'], ['WORKER_RETRY_NEXT_DELAY_SECONDS', '86401'],
    ['WORKER_OUTBOX_BATCH', '0'], ['WORKER_OUTBOX_BATCH', '501'], ['WORKER_OUTBOX_ATTEMPTS', '0'], ['WORKER_OUTBOX_ATTEMPTS', '21'],
    ['WORKER_OUTBOX_RETRY_SECONDS', '0'], ['WORKER_OUTBOX_RETRY_SECONDS', '3601'],
    ['WORKER_RECOVERY_WINDOW_SECONDS', '59'], ['WORKER_RECOVERY_WINDOW_SECONDS', '604801'], ['WORKER_RECOVERY_WINDOW_SECONDS', '1e5'],
  ])('recusa %s=%j sem ecoar o valor', (name, value) => {
    let error: unknown;
    try {
      loadWorkerConfig({ DATABASE_URL: VALID_DB, [name]: value });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(InvalidConfigError);
    const message = (error as Error).message;
    expect(message).toContain(name);
    if (value.trim() !== '') {
      expect(message).not.toContain(`${value.trim()} `);
      expect(message).not.toMatch(new RegExp(`[=:] ?${value.trim().replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')}\\b`));
    }
  });

  it('exige DATABASE_URL e não ecoa credenciais', () => {
    expect(() => loadWorkerConfig({})).toThrow(InvalidConfigError);
    expect(() => loadWorkerConfig({ DATABASE_URL: 'mysql://usuario:senha-secreta@localhost/x' })).toThrow(InvalidConfigError);
    expect(() => loadWorkerConfig({ DATABASE_URL: 'mysql://usuario:senha-secreta@localhost/x' })).not.toThrow(/senha-secreta/);
  });
});
