// A guarda de rede está ativa na suíte de unidade e recusa destinos externos sem DNS nem tráfego.
import { createServer, connect, type NetConnectOpts, type Server } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isLocalHost, NetworkGuardError, networkGuardActive } from '../support/network-guard.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

function listen(address: number | string): Promise<Server> {
  const server = createServer((socket) => socket.end('ok'));
  servers.push(server);
  return new Promise((resolve) => server.listen(address, () => resolve(server)));
}

function reply(options: NetConnectOpts): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(options);
    socket.on('data', (data) => resolve(data.toString()));
    socket.on('error', reject);
  });
}

describe('guarda de rede dos testes', () => {
  it('está carregada nesta suíte', () => {
    expect(networkGuardActive()).toBe(true);
  });

  it.each([
    ['localhost', true], ['127.0.0.1', true], ['127.5.6.7', true], ['::1', true], ['[::1]', true], ['::ffff:127.0.0.1', true], [undefined, true],
    ['192.0.2.1', false], ['10.0.0.1', false], ['172.17.0.1', false], ['8.8.8.8', false], ['::ffff:192.0.2.1', false], ['2001:db8::1', false],
    ['exemplo.invalid', false], ['localhost.exemplo.invalid', false], ['127.0.0.1.nip.io', false],
  ])('%s local: %s', (host, local) => {
    expect(isLocalHost(host)).toBe(local);
  });

  it.each(['192.0.2.1', 'exemplo.invalid'])('net.connect para %s falha com o erro da guarda, como conexão recusada', async (host) => {
    const failure = (socket: ReturnType<typeof connect>) => new Promise<unknown>((resolve) => socket.on('error', resolve));
    const started = Date.now();
    expect(await failure(connect({ host, port: 443 }))).toBeInstanceOf(NetworkGuardError);
    expect(await failure(connect(443, host))).toBeInstanceOf(NetworkGuardError);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('fetch para fora falha com a guarda como causa', async () => {
    const error = await fetch('https://exemplo.invalid/').then(() => null, (e: unknown) => e as Error & { cause?: unknown });
    expect(error?.cause).toBeInstanceOf(NetworkGuardError);
  });

  it('loopback e socket local continuam funcionando', async () => {
    const tcp = await listen(0);
    const port = (tcp.address() as { port: number }).port;
    expect(await reply({ host: '127.0.0.1', port })).toBe('ok');
    expect(await reply({ port })).toBe('ok');
    const dir = mkdtempSync(join(tmpdir(), 'guarda-'));
    try {
      const path = join(dir, 's.sock');
      await listen(path);
      expect(await reply({ path })).toBe('ok');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
