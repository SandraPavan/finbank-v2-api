// Guarda de simulação integral (RNF-14): nenhum código da aplicação abre rede externa nem se configura para isso.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadAppConfig } from '../../src/config/app-config.js';
import { loadWorkerConfig } from '../../src/config/worker-config.js';

const ROOT = join(import.meta.dirname, '..', '..');
const SRC = join(ROOT, 'src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return name === 'generated' ? [] : sourceFiles(path);
    }
    return /\.(ts|mts|cts|js|mjs|cjs)$/.test(path) ? [path] : [];
  });
}

const files = sourceFiles(SRC).map((path) => ({ path: relative(SRC, path).split(sep).join('/'), text: readFileSync(path, 'utf8') }));

/** Especificadores importados por import, export … from, import() dinâmico ou require. */
function specifiers(text: string): string[] {
  const patterns = [/\bfrom\s+['"]([^'"]+)['"]/g, /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g, /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g, /^\s*import\s+['"]([^'"]+)['"]/gm];
  return patterns.flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match[1] ?? ''));
}

const NODE_NETWORK = /^(node:)?(http|https|http2|net|tls|dgram|dns|dns\/promises)$/;
const NETWORK_CLIENTS = new Set(['axios', 'undici', 'got', 'node-fetch', 'ky', 'superagent', 'ws', 'socket.io-client', 'request', 'needle', 'cross-fetch', 'isomorphic-fetch']);
const NETWORK_GLOBALS = /\bfetch\s*\(|\bglobalThis\.fetch\b|\bnew\s+WebSocket\b|\bXMLHttpRequest\b|\bEventSource\b/;
/** Única exceção: a verificação de saúde do container consulta a própria API em loopback. */
const HEALTHCHECK = 'healthcheck.ts';

describe('guarda de simulação: código da aplicação', () => {
  it('encontra os módulos (sanidade do teste)', () => {
    expect(files.some((f) => f.path.startsWith('payment-execution/'))).toBe(true);
    expect(files.some((f) => f.path === HEALTHCHECK)).toBe(true);
  });

  it('nenhum arquivo importa módulos de rede do Node nem clientes de rede', () => {
    const offenders = files.flatMap((f) =>
      specifiers(f.text)
        .filter((spec) => NODE_NETWORK.test(spec) || NETWORK_CLIENTS.has(spec) || [...NETWORK_CLIENTS].some((client) => spec.startsWith(`${client}/`)))
        .map((spec) => `${f.path}: ${spec}`),
    );
    expect(offenders).toEqual([]);
  });

  it('só a verificação de saúde usa fetch, e apenas para 127.0.0.1', () => {
    expect(files.filter((f) => NETWORK_GLOBALS.test(f.text)).map((f) => f.path)).toEqual([HEALTHCHECK]);
    const healthcheck = files.find((f) => f.path === HEALTHCHECK)?.text ?? '';
    const addresses = [...healthcheck.matchAll(/[a-z]+:\/\/[^/`'"\s]*/gi)].map((match) => match[0]);
    expect(addresses).toEqual(['http://127.0.0.1:${port}']);
    expect(healthcheck.match(/\bfetch\s*\(/g)).toHaveLength(1);
  });
});

describe('guarda de simulação: dependências e configuração', () => {
  it('dependências de produção travadas na lista revisada (DEV-037)', () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
    expect(Object.keys(manifest.dependencies).sort()).toEqual([
      '@nestjs/common', '@nestjs/core', '@nestjs/platform-express',
      // Traces (DEV-047): SDK, instrumentações e exporter OTLP, que só aceita o Collector do próprio ambiente (TRACE_OTLP_ENDPOINT).
      // Cópia dos logs (DEV-062): SDK e exporter OTLP de logs, com o mesmo destino restrito (LOG_OTLP_ENDPOINT).
      // Métricas (DEV-063): SDK e exporter OTLP de métricas, com o mesmo destino restrito (METRIC_OTLP_ENDPOINT).
      '@opentelemetry/api', '@opentelemetry/context-async-hooks', '@opentelemetry/core', '@opentelemetry/exporter-logs-otlp-http', '@opentelemetry/exporter-metrics-otlp-http',
      '@opentelemetry/exporter-trace-otlp-http', '@opentelemetry/instrumentation', '@opentelemetry/instrumentation-http', '@opentelemetry/instrumentation-pg',
      '@opentelemetry/resources', '@opentelemetry/sdk-logs', '@opentelemetry/sdk-metrics', '@opentelemetry/sdk-trace', '@opentelemetry/semantic-conventions',
      '@prisma/adapter-pg', '@prisma/client', 'reflect-metadata', 'rxjs',
    ]);
  });

  it('a configuração lê exatamente as variáveis revisadas, nenhuma de integração externa', () => {
    const read = new Set<string>();
    const base: Record<string, string | undefined> = { DATABASE_URL: 'postgresql://usuario:senha@localhost:5432/finbank' };
    const env = new Proxy(base, {
      get(target, key) {
        if (typeof key === 'string') {
          read.add(key);
        }
        return typeof key === 'string' ? target[key] : undefined;
      },
    });
    loadAppConfig(env);
    expect([...read].sort()).toEqual([
      'COOKIE_TRANSPORT', 'DATABASE_URL', 'EDUCATIONAL_CREDIT_MAX_PER_ACCOUNT', 'EDUCATIONAL_CREDIT_MAX_PER_OPERATION', 'FINBANK_ENVIRONMENT',
      'LOGIN_MAX_ATTEMPTS', 'LOGIN_MAX_RESTRICTION_SECONDS', 'LOGIN_RESTRICTION_SECONDS', 'LOGIN_WINDOW_MINUTES', 'LOG_EXPORTER', 'LOG_LEVEL', 'LOG_OTLP_ENDPOINT', 'METRIC_EXPORTER', 'METRIC_OTLP_ENDPOINT', 'PORT',
      'SESSION_ABSOLUTE_MINUTES', 'SESSION_IDLE_MINUTES', 'TEMPORARY_CREDENTIAL_HOURS', 'TRACE_EXPORTER', 'TRACE_OTLP_ENDPOINT', 'TRACE_SAMPLE_RATIO',
    ]);
  });

  it('a configuração do worker (DEV-056) lê exatamente as variáveis revisadas, nenhuma de integração externa', () => {
    const read = new Set<string>();
    const base: Record<string, string | undefined> = { DATABASE_URL: 'postgresql://usuario:senha@localhost:5432/finbank' };
    const env = new Proxy(base, {
      get(target, key) {
        if (typeof key === 'string') {
          read.add(key);
        }
        return typeof key === 'string' ? target[key] : undefined;
      },
    });
    loadWorkerConfig(env);
    expect([...read].sort()).toEqual([
      'DATABASE_URL', 'FINBANK_ENVIRONMENT', 'LOG_EXPORTER', 'LOG_LEVEL', 'LOG_OTLP_ENDPOINT', 'METRIC_EXPORTER', 'METRIC_OTLP_ENDPOINT', 'TRACE_EXPORTER', 'TRACE_OTLP_ENDPOINT', 'TRACE_SAMPLE_RATIO',
      'WORKER_CLAIM_BATCH', 'WORKER_CYCLE_SECONDS', 'WORKER_LEASE_SECONDS', 'WORKER_OUTBOX_ATTEMPTS', 'WORKER_OUTBOX_BATCH', 'WORKER_OUTBOX_RETRY_SECONDS',
      'WORKER_RECOVERY_WINDOW_SECONDS', 'WORKER_RETRY_ATTEMPTS', 'WORKER_RETRY_FIRST_DELAY_SECONDS', 'WORKER_RETRY_NEXT_DELAY_SECONDS', 'WORKER_WAKE_POLL_MS',
    ]);
  });

  it('process.env só é lido inteiro nas entradas da API e do worker e, por nome, em variáveis revisadas', () => {
    const whole = files.filter((f) => /process\.env(?![.[\w])/.test(f.text)).map((f) => f.path);
    expect(whole).toEqual(['main.ts', 'start-telemetry.ts', 'worker.ts']);
    const named = files.flatMap((f) => [...f.text.matchAll(/process\.env(?:\.([A-Za-z_]\w*)|\[['"]([^'"]+)['"]\])/g)].map((m) => `${f.path}:${m[1] ?? m[2] ?? ''}`)).sort();
    expect(named).toEqual(['admin.ts:DATABASE_URL', 'admin.ts:TEMPORARY_CREDENTIAL_HOURS', 'healthcheck.ts:PORT', 'start-telemetry.ts:FINBANK_ENVIRONMENT']);
  });

  it('nenhum nome de variável ou constante sugere integração externa', () => {
    const forbidden = /\b[A-Z0-9_]*(DICT|SPI|BACEN|BCB|GATEWAY|WEBHOOK|ACQUIRER|OPEN_?FINANCE|SMTP|SMS_|CPF_API|CEP_API|SERASA|SERPRO)[A-Z0-9_]*\b/;
    expect(files.filter((f) => forbidden.test(f.text)).map((f) => f.path)).toEqual([]);
  });
});
