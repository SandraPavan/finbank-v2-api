// Guarda de rede dos testes (RNF-14): nenhum teste nem código da aplicação abre conexão externa.
// Envolve o ponto comum de net, tls, http, https e do fetch do Node: Socket.prototype.connect.
// Permitidos: socket local por caminho (Docker, pipes) e loopback. Os demais destinos recebem erro no socket, sem DNS nem tráfego.
import { isIP, Socket } from 'node:net';

export class NetworkGuardError extends Error {
  constructor(readonly host: string) {
    super(`Conexão externa bloqueada nos testes (simulação integral): ${host}`);
    this.name = 'NetworkGuardError';
  }
}

/** Marca global: as suítes conferem que a guarda está carregada. */
export const NETWORK_GUARD = Symbol.for('finbank.networkGuard');

export function isLocalHost(host: string | undefined): boolean {
  if (host === undefined || host === '' || host === 'localhost') {
    return true;
  }
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(bare) === 4) {
    return bare.startsWith('127.');
  }
  if (isIP(bare) === 6) {
    return bare === '::1' || bare === '0:0:0:0:0:0:0:1' || /^::ffff:127\./.test(bare);
  }
  return false;
}

type ConnectArgs = Parameters<Socket['connect']>;

/** Destino de uma chamada a connect: caminho de socket local, ou host (undefined = padrão, loopback). */
function target(args: unknown[]): { path: string } | { host: string | undefined } {
  // net.connect e tls.connect normalizam os argumentos num array ([opções, callback]) antes de chamar connect.
  const [first, second] = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
  if (typeof first === 'object' && first !== null) {
    const options = first as { path?: unknown; host?: unknown };
    if (typeof options.path === 'string') {
      return { path: options.path };
    }
    return { host: typeof options.host === 'string' ? options.host : undefined };
  }
  if (typeof first === 'string' && Number.isNaN(Number(first))) {
    return { path: first };
  }
  return { host: typeof second === 'string' ? second : undefined };
}

export function installNetworkGuard(): void {
  const registry = globalThis as Record<symbol, unknown>;
  if (registry[NETWORK_GUARD] === true) {
    return;
  }
  // Chamado sempre com o socket como this (apply abaixo).
  const original = Reflect.get(Socket.prototype, 'connect') as (this: Socket, ...args: ConnectArgs) => Socket;
  Socket.prototype.connect = function guardedConnect(this: Socket, ...args: ConnectArgs): Socket {
    const destination = target(args);
    if ('host' in destination && !isLocalHost(destination.host)) {
      // Falha como uma conexão recusada (erro no socket, assíncrono), sem DNS nem tráfego: bibliotecas
      // como o driver do PostgreSQL tratam o erro em vez de ficar à espera de uma exceção síncrona.
      const error = new NetworkGuardError(destination.host ?? '');
      process.nextTick(() => this.destroy(error));
      return this;
    }
    return original.apply(this, args);
  } as Socket['connect'];
  registry[NETWORK_GUARD] = true;
}

export function networkGuardActive(): boolean {
  return (globalThis as Record<symbol, unknown>)[NETWORK_GUARD] === true;
}

