// Log de acesso e resultado de domínio por requisição (DEV-046): uma linha `http.request` ao terminar a resposta.
// Os módulos não registram logs (teste de arquitetura): o controller só anota o resultado aqui, e a fronteira HTTP escreve.
import type { EventLog } from '../observability/log.js';
import { type HttpRequest, type HttpResponse, isApiPath } from './http-types.js';
import { correlationIdOf, problemCodeOf } from './problem.js';

/** Resultado de domínio que a rota quer ver na linha de acesso; só códigos e identificadores, nunca valores ou textos livres. */
export interface RequestOutcome {
  readonly result: string;
  readonly code?: string | null;
  readonly operationId?: string;
  readonly modality?: string;
  readonly count?: number;
}

// Fora do objeto da requisição: nada recebido consegue preencher estes campos.
const OUTCOMES = new WeakMap<object, RequestOutcome>();
const WORKSPACES = new WeakMap<object, string>();

export function noteOutcome(request: HttpRequest, outcome: RequestOutcome): void {
  OUTCOMES.set(request, outcome);
}

/** Workspace confirmado pela guarda de acesso (nunca o recebido sem verificação). */
export function noteWorkspace(request: HttpRequest, workspaceId: string): void {
  WORKSPACES.set(request, workspaceId);
}

type RoutedRequest = HttpRequest & { readonly route?: { readonly path?: unknown } };
type FinishingResponse = HttpResponse & { readonly statusCode: number; on(event: 'finish', listener: () => void): unknown };

/** Rota declarada (com `:parametros`); requisição que não casou com nenhuma rota fica `unmatched`, nunca a URL recebida. */
function routeOf(request: RoutedRequest): string {
  const path = request.route?.path;
  return typeof path === 'string' ? path : 'unmatched';
}

export function accessLog(log: EventLog): (request: HttpRequest, response: HttpResponse, next: () => void) => void {
  return (request, response, next) => {
    if (!isApiPath(request.originalUrl)) {
      next();
      return;
    }
    const started = process.hrtime.bigint();
    (response as FinishingResponse).on('finish', () => {
      const outcome = OUTCOMES.get(request);
      const status = (response as FinishingResponse).statusCode;
      log.write(status >= 500 ? 'error' : 'info', 'http.request', {
        method: request.method,
        route: routeOf(request),
        status,
        durationMs: Math.round(Number(process.hrtime.bigint() - started) / 1e5) / 10,
        correlationId: correlationIdOf(request),
        ...optional('workspaceId', WORKSPACES.get(request)),
        ...optional('code', outcome?.code ?? problemCodeOf(request)),
        ...optional('result', outcome?.result),
        ...optional('operationId', outcome?.operationId),
        ...optional('modality', outcome?.modality),
        ...optional('count', outcome?.count),
      });
    });
    next();
  };
}

function optional<K extends string, V>(name: K, value: V | null | undefined): Partial<Record<K, V>> {
  return value === undefined || value === null ? {} : ({ [name]: value } as Record<K, V>);
}
