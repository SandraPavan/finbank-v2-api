import { isLogLevel, type LogLevel } from '../observability/log.js';

export const DEFAULT_PORT = 3000;
const MIN_PORT = 1;
const MAX_PORT = 65_535;
const DATABASE_PROTOCOLS = new Set(['postgres:', 'postgresql:']);

export const DEFAULT_SESSION_IDLE_MINUTES = 30;
export const DEFAULT_SESSION_ABSOLUTE_MINUTES = 480;
const MAX_SESSION_MINUTES = 1440;

export interface SessionConfig {
  readonly idleMinutes: number;
  readonly absoluteMinutes: number;
}

export const COOKIE_TRANSPORTS = ['secure', 'local-http'] as const;
/** `secure` exige HTTPS; `local-http` é só para uso local e só atende endereços de loopback. */
export type CookieTransport = (typeof COOKIE_TRANSPORTS)[number];

export interface LoginLimitsConfig {
  readonly maxAttempts: number;
  readonly windowMinutes: number;
  readonly restrictionSeconds: number;
  readonly maxRestrictionSeconds: number;
}

/** Limites do crédito educacional em centavos (L6). */
export interface EducationalCreditLimits {
  readonly maxPerOperationCents: bigint;
  readonly maxPerAccountCents: bigint;
}

export const DEFAULT_CREDIT_MAX_PER_OPERATION = '1000.00';
export const DEFAULT_CREDIT_MAX_PER_ACCOUNT = '10000.00';

export interface AppConfig {
  readonly port: number;
  readonly databaseUrl: string;
  readonly session: SessionConfig;
  readonly loginLimits: LoginLimitsConfig;
  readonly cookieTransport: CookieTransport;
  readonly temporaryCredentialHours: number;
  /** Classificação da implantação. Ausente = SHARED, o mais restritivo. */
  readonly environment: 'ISOLATED' | 'SHARED';
  readonly educationalCredit: EducationalCreditLimits;
  /** Nível mínimo dos logs estruturados (DEV-046); `silent` desliga. */
  readonly logLevel: LogLevel;
  /** Traces (DEV-047): exportação desligada por padrão. */
  readonly trace: TraceConfig;
  /** Cópia dos logs por OTLP (DEV-062): desligada por padrão. */
  readonly logExport: LogExportConfig;
  /** Métricas por OTLP (DEV-063): desligadas por padrão. */
  readonly metricExport: MetricExportConfig;
}

export interface TraceConfig {
  readonly exporter: 'none' | 'otlp';
  /** Só com `otlp`: Collector do próprio ambiente (loopback ou nome de serviço sem ponto). */
  readonly endpoint: string | null;
  /** Fração de traces novos amostrados quando há exportação, de 0 a 1. */
  readonly sampleRatio: number;
}

export interface LogExportConfig {
  readonly exporter: 'none' | 'otlp';
  /** Só com `otlp`: Collector do próprio ambiente (loopback ou nome de serviço sem ponto). */
  readonly endpoint: string | null;
}

/** Métricas (DEV-063): mesmas regras de destino da cópia dos logs. */
export type MetricExportConfig = LogExportConfig;

export class InvalidConfigError extends Error {
  readonly variable: string;

  constructor(variable: string, expectation: string) {
    super(`Configuração inválida: ${variable} ${expectation}.`);
    this.name = 'InvalidConfigError';
    this.variable = variable;
  }
}

export function loadAppConfig(env: Readonly<Record<string, string | undefined>>): AppConfig {
  return {
    port: parsePort(env['PORT']),
    databaseUrl: parseDatabaseUrl(env['DATABASE_URL']),
    session: parseSession(env),
    loginLimits: parseLoginLimits(env),
    cookieTransport: parseCookieTransport(env['COOKIE_TRANSPORT']),
    environment: parseEnvironmentKind(env['FINBANK_ENVIRONMENT']),
    temporaryCredentialHours: parseInteger('TEMPORARY_CREDENTIAL_HOURS', env['TEMPORARY_CREDENTIAL_HOURS'], 24, 168),
    educationalCredit: parseCreditLimits(env),
    logLevel: parseLogLevel(env['LOG_LEVEL']),
    trace: loadTraceConfig(env),
    logExport: loadLogExportConfig(env),
    metricExport: loadMetricExportConfig(env),
  };
}

/** Valores em reais com duas casas, como nas rotas (ex.: 1000.00); o por conta não pode ser menor que o por crédito. */
function parseCreditLimits(env: Readonly<Record<string, string | undefined>>): EducationalCreditLimits {
  const money = (variable: string, fallback: string): bigint => {
    const raw = env[variable] ?? fallback;
    const match = /^([0-9]{1,9})\.([0-9]{2})$/.exec(raw);
    const cents = match === null ? 0n : BigInt(match[1] ?? '0') * 100n + BigInt(match[2] ?? '0');
    if (cents <= 0n) {
      throw new InvalidConfigError(variable, 'deve ser um valor positivo em reais com duas casas, como 1000.00');
    }
    return cents;
  };
  const limits = {
    maxPerOperationCents: money('EDUCATIONAL_CREDIT_MAX_PER_OPERATION', DEFAULT_CREDIT_MAX_PER_OPERATION),
    maxPerAccountCents: money('EDUCATIONAL_CREDIT_MAX_PER_ACCOUNT', DEFAULT_CREDIT_MAX_PER_ACCOUNT),
  };
  if (limits.maxPerAccountCents < limits.maxPerOperationCents) {
    throw new InvalidConfigError('EDUCATIONAL_CREDIT_MAX_PER_ACCOUNT', 'deve ser maior ou igual a EDUCATIONAL_CREDIT_MAX_PER_OPERATION');
  }
  return limits;
}

function parseSession(env: Readonly<Record<string, string | undefined>>): SessionConfig {
  const idleMinutes = parseMinutes('SESSION_IDLE_MINUTES', env['SESSION_IDLE_MINUTES'], DEFAULT_SESSION_IDLE_MINUTES);
  const absoluteMinutes = parseMinutes(
    'SESSION_ABSOLUTE_MINUTES',
    env['SESSION_ABSOLUTE_MINUTES'],
    DEFAULT_SESSION_ABSOLUTE_MINUTES,
  );
  if (idleMinutes > absoluteMinutes) {
    throw new InvalidConfigError('SESSION_IDLE_MINUTES', 'deve ser menor ou igual a SESSION_ABSOLUTE_MINUTES');
  }
  return { idleMinutes, absoluteMinutes };
}

function parseLoginLimits(env: Readonly<Record<string, string | undefined>>): LoginLimitsConfig {
  const integer = (variable: string, fallback: number, max: number) => parseInteger(variable, env[variable], fallback, max);
  const limits = {
    maxAttempts: integer('LOGIN_MAX_ATTEMPTS', 5, 100),
    windowMinutes: integer('LOGIN_WINDOW_MINUTES', 15, 1440),
    restrictionSeconds: integer('LOGIN_RESTRICTION_SECONDS', 30, 3600),
    maxRestrictionSeconds: integer('LOGIN_MAX_RESTRICTION_SECONDS', 900, 86_400),
  };
  if (limits.maxRestrictionSeconds < limits.restrictionSeconds) {
    throw new InvalidConfigError('LOGIN_MAX_RESTRICTION_SECONDS', 'deve ser maior ou igual a LOGIN_RESTRICTION_SECONDS');
  }
  return limits;
}

/** Destinos aceitos: a própria máquina ou um serviço da rede interna do ambiente (nome sem ponto, como no Compose). */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const SERVICE_NAME = /^[a-z][a-z0-9-]{0,62}$/;

/**
 * Configuração dos traces, lida também pelo preload de telemetria antes do NestJS. O destino nunca é externo (RNF-14):
 * não há provedor, credencial nem domínio público aceitos. A mensagem de erro nunca repete o valor recebido.
 */
export function loadTraceConfig(env: Readonly<Record<string, string | undefined>>): TraceConfig {
  const exporter = parseExporter('TRACE_EXPORTER', env['TRACE_EXPORTER']);
  const rawRatio = env['TRACE_SAMPLE_RATIO'];
  const sampleRatio = rawRatio === undefined ? 1 : /^(0(\.[0-9]{1,4})?|1(\.0{1,4})?)$/.test(rawRatio) ? Number(rawRatio) : Number.NaN;
  if (Number.isNaN(sampleRatio)) {
    throw new InvalidConfigError('TRACE_SAMPLE_RATIO', 'deve ser um número de 0 a 1, com até quatro casas');
  }
  const rawEndpoint = env['TRACE_OTLP_ENDPOINT'];
  return { exporter, endpoint: exporter === 'none' ? null : otlpEndpoint('TRACE_OTLP_ENDPOINT', rawEndpoint), sampleRatio };
}

/**
 * Cópia dos logs por OTLP (DEV-062), lida pelo preload de telemetria: mesmas regras de destino dos traces. Os registros
 * enviados são os mesmos da saída padrão, já filtrados pela lista de permissão.
 */
export function loadLogExportConfig(env: Readonly<Record<string, string | undefined>>): LogExportConfig {
  const exporter = parseExporter('LOG_EXPORTER', env['LOG_EXPORTER']);
  const rawEndpoint = env['LOG_OTLP_ENDPOINT'];
  return { exporter, endpoint: exporter === 'none' ? null : otlpEndpoint('LOG_OTLP_ENDPOINT', rawEndpoint) };
}

/**
 * Métricas por OTLP (DEV-063), lidas pelo preload de telemetria: mesmas regras de destino dos traces e dos logs. Só
 * instrumentos `finbank.*` com atributos de conjuntos fechados (`src/observability/metrics.ts`).
 */
export function loadMetricExportConfig(env: Readonly<Record<string, string | undefined>>): MetricExportConfig {
  const exporter = parseExporter('METRIC_EXPORTER', env['METRIC_EXPORTER']);
  const rawEndpoint = env['METRIC_OTLP_ENDPOINT'];
  return { exporter, endpoint: exporter === 'none' ? null : otlpEndpoint('METRIC_OTLP_ENDPOINT', rawEndpoint) };
}

function parseExporter(variable: string, raw: string | undefined): 'none' | 'otlp' {
  const exporter = raw ?? 'none';
  if (exporter !== 'none' && exporter !== 'otlp') {
    throw new InvalidConfigError(variable, "deve ser 'none' ou 'otlp'");
  }
  return exporter;
}

/** URL http(s) para a própria máquina ou para um serviço interno, sem credencial; a recusa não repete o valor. */
function otlpEndpoint(variable: string, raw: string | undefined): string {
  const expectation = 'deve ser uma URL http(s) para a própria máquina ou para um serviço interno do ambiente (nome sem ponto)';
  let url: URL;
  try {
    url = new URL(raw ?? '');
  } catch {
    throw new InvalidConfigError(variable, expectation);
  }
  const local = LOCAL_HOSTS.has(url.hostname) || SERVICE_NAME.test(url.hostname);
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !local || url.username !== '' || url.password !== '') {
    throw new InvalidConfigError(variable, expectation);
  }
  return url.toString();
}

export function parseLogLevel(raw: string | undefined): LogLevel {
  const level = raw ?? 'info';
  if (!isLogLevel(level)) {
    throw new InvalidConfigError('LOG_LEVEL', "deve ser 'debug', 'info', 'warn', 'error' ou 'silent'");
  }
  return level;
}

export function parseEnvironmentKind(raw: string | undefined): 'ISOLATED' | 'SHARED' {
  if (raw === undefined) {
    return 'SHARED';
  }
  if (raw !== 'ISOLATED' && raw !== 'SHARED') {
    throw new InvalidConfigError('FINBANK_ENVIRONMENT', "deve ser 'ISOLATED' ou 'SHARED'");
  }
  return raw;
}

function parseCookieTransport(raw: string | undefined): CookieTransport {
  const transport = COOKIE_TRANSPORTS.find((known) => known === (raw ?? 'secure'));
  if (transport === undefined) {
    throw new InvalidConfigError('COOKIE_TRANSPORT', "deve ser 'secure' ou 'local-http'");
  }
  return transport;
}

function parseMinutes(variable: string, raw: string | undefined, fallback: number): number {
  return parseInteger(variable, raw, fallback, MAX_SESSION_MINUTES);
}

function parseInteger(variable: string, raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined) {
    return fallback;
  }
  const value = /^[0-9]{1,5}$/.test(raw) ? Number(raw) : 0;
  if (value < 1 || value > max) {
    throw new InvalidConfigError(variable, `deve ser um inteiro entre 1 e ${max}`);
  }
  return value;
}

export function parsePort(raw: string | undefined): number {
  if (raw === undefined) {
    return DEFAULT_PORT;
  }
  if (!/^[0-9]+$/.test(raw)) {
    throw new InvalidConfigError('PORT', `deve ser um inteiro entre ${MIN_PORT} e ${MAX_PORT}`);
  }
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < MIN_PORT || port > MAX_PORT) {
    throw new InvalidConfigError('PORT', `deve ser um inteiro entre ${MIN_PORT} e ${MAX_PORT}`);
  }
  return port;
}

// O valor nunca é incluído na mensagem: pode conter credenciais.
export function parseDatabaseUrl(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') {
    throw new InvalidConfigError('DATABASE_URL', 'é obrigatória');
  }
  const expectation = 'deve ser uma URL postgres:// ou postgresql:// com host';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new InvalidConfigError('DATABASE_URL', expectation);
  }
  if (!DATABASE_PROTOCOLS.has(url.protocol) || url.hostname === '') {
    throw new InvalidConfigError('DATABASE_URL', expectation);
  }
  return raw;
}
