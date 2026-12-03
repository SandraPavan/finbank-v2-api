// Arquivo de batimento do worker (DEV-056): o laço grava o instante a cada volta; o healthcheck do container lê a idade.
// Só um número (milissegundos desde a época), num arquivo do diretório temporário do processo.
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const HEARTBEAT_FILE = join(tmpdir(), 'finbank-v2-worker.heartbeat');
/** Idade máxima do batimento para o worker ser considerado vivo (limite técnico, não é meta operacional). */
export const HEARTBEAT_MAX_AGE_MS = 60_000;
const MIN_WRITE_INTERVAL_MS = 1_000;

/** Gravação limitada a uma por segundo; falha de escrita não interrompe o processamento. */
export function heartbeatWriter(file: string = HEARTBEAT_FILE, now: () => number = Date.now): () => void {
  let last = Number.NEGATIVE_INFINITY;
  return () => {
    const instant = now();
    if (instant - last < MIN_WRITE_INTERVAL_MS) {
      return;
    }
    last = instant;
    try {
      writeFileSync(file, String(instant), { mode: 0o600 });
    } catch {
      // O healthcheck acusa o batimento parado.
    }
  };
}

/** Vivo se o batimento existe, é um número e tem até `maxAgeMs`. */
export function heartbeatAlive(file: string = HEARTBEAT_FILE, now: number = Date.now(), maxAgeMs: number = HEARTBEAT_MAX_AGE_MS): boolean {
  try {
    const text = readFileSync(file, 'utf8');
    const instant = /^[0-9]{1,16}$/.test(text) ? Number(text) : Number.NaN;
    return Number.isFinite(instant) && now - instant <= maxAgeMs && instant <= now + MIN_WRITE_INTERVAL_MS;
  } catch {
    return false;
  }
}
