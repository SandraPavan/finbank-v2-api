// Na suíte de integração a guarda também está ativa, e o PostgreSQL de teste (local) continua acessível.
import { connect } from 'node:net';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { DatabaseUnavailableError } from '../../src/persistence/database-errors.js';
import { PrismaService } from '../../src/persistence/prisma.service.js';
import { NetworkGuardError, networkGuardActive } from '../support/network-guard.js';

describe('guarda de rede na integração', () => {
  let db: PrismaService;

  beforeAll(async () => {
    db = new PrismaService({ databaseUrl: inject('databaseUrl') });
    await db.onModuleInit();
  });

  afterAll(async () => {
    await db?.onModuleDestroy();
  });

  it('está carregada e recusa destino externo', async () => {
    expect(networkGuardActive()).toBe(true);
    const socket = connect({ host: '192.0.2.1', port: 5432 });
    expect(await new Promise((resolve) => socket.on('error', resolve))).toBeInstanceOf(NetworkGuardError);
  });

  it('o driver do banco recebe a recusa da guarda como indisponibilidade, sem travar', async () => {
    const external = new PrismaService({ databaseUrl: 'postgresql://u:senha-x@192.0.2.1:5432/db', connectionTimeoutMs: 5_000 });
    const started = Date.now();
    await expect(external.onModuleInit()).rejects.toBeInstanceOf(DatabaseUnavailableError);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('o banco de teste é local e responde', async () => {
    expect(['localhost', '127.0.0.1', '::1', '[::1]']).toContain(new URL(inject('databaseUrl')).hostname);
    const [row] = await db.client.$queryRaw<{ ok: number }[]>`SELECT 1 AS ok`;
    expect(row?.ok).toBe(1);
  });
});
