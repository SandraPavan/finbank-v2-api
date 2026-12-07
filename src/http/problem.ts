import { randomUUID } from 'node:crypto';
import type { HttpRequest, HttpResponse } from './http-types.js';

/** Catálogo de erros da API: status e título fixos por código estável. */
export const PROBLEMS = {
  VALIDATION_ERROR: [400, 'Solicitação inválida'],
  AUTH_INVALID_CREDENTIALS: [401, 'Credenciais inválidas'],
  AUTH_SESSION_REQUIRED: [401, 'Autenticação necessária'],
  AUTH_SESSION_EXPIRED: [401, 'Sessão expirada'],
  ACCESS_DENIED: [403, 'Acesso não autorizado'],
  CSRF_VALIDATION_FAILED: [403, 'Validação CSRF falhou'],
  PASSWORD_CHANGE_REQUIRED: [403, 'Troca de senha obrigatória'],
  RESOURCE_NOT_FOUND: [404, 'Recurso não encontrado'],
  PIX_KEY_NOT_FOUND: [404, 'Chave PIX não encontrada ou indisponível'],
  CLOCK_CONFLICT: [409, 'O relógio mudou depois da revisão informada'],
  CONFIGURATION_CONFLICT: [409, 'A configuração mudou depois da revisão informada'],
  IDENTITY_STATE_CONFLICT: [409, 'O estado da identidade não permite a operação'],
  WORKSPACE_ARCHIVED: [409, 'Workspace arquivado não aceita a operação'],
  WORKSPACE_ALIAS_TAKEN: [409, 'Código de turma já em uso'],
  ACCOUNT_BLOCKED: [409, 'Conta bloqueada para movimentações'],
  INTEGRITY_HOLD: [409, 'Movimentação suspensa por bloqueio de integridade'],
  IDEMPOTENCY_CONFLICT: [409, 'Chave de idempotência já usada com outro conteúdo'],
  ONBOARDING_DUPLICATE: [409, 'CPF ou e-mail já cadastrado neste workspace'],
  ONBOARDING_ALREADY_DECIDED: [409, 'A solicitação já foi decidida de outro modo'],
  ONBOARDING_POLICY_CONFLICT: [409, 'A política mudou depois da revisão informada'],
  PIX_KEY_ALREADY_REGISTERED: [409, 'Chave PIX já registrada e ativa neste workspace'],
  INVALID_STATE_TRANSITION: [409, 'O estado atual não permite a operação'],
  PAYLOAD_TOO_LARGE: [413, 'Corpo da requisição grande demais'],
  UNSUPPORTED_MEDIA_TYPE: [415, 'Tipo de conteúdo não suportado'],
  AUTH_CURRENT_PASSWORD_INVALID: [422, 'Senha atual incorreta'],
  BRCODE_INVALID: [422, 'BR Code inválido'],
  BRCODE_UNSUPPORTED: [422, 'BR Code fora do subconjunto suportado'],
  BRCODE_KEY_NOT_REPRESENTABLE: [422, 'Chave PIX não representável no BR Code'],
  CREDIT_LIMIT_EXCEEDED: [422, 'Valor acima do limite do crédito educacional'],
  PIX_KEY_DATA_UNAVAILABLE: [422, 'O cadastro não tem dado válido para este tipo de chave'],
  PIX_KEY_LIMIT_EXCEEDED: [422, 'Limite de cinco chaves PIX ativas atingido'],
  PIX_SELF_TRANSFER_NOT_ALLOWED: [422, 'Transferência para a própria conta não é permitida'],
  PIX_AUTOMATIC_SELF_AUTHORIZATION: [422, 'Autorização para a própria conta não é permitida'],
  PIX_AUTOMATIC_TERMS_INVALID: [422, 'Termos da autorização recusados'],
  PIX_AUTOMATIC_LIMIT_OUT_OF_RANGE: [422, 'Limite aprovado fora da faixa entre o valor padrão e o limite sugerido'],
  PIX_AUTOMATIC_AMOUNT_ABOVE_LIMIT: [422, 'Valor acima do limite aprovado pelo pagador'],
  CLOCK_DATE_INVALID: [422, 'Data simulada recusada'],
  CONFIRMATION_MISMATCH: [422, 'A confirmação não corresponde ao código da turma'],
  CLOCK_STEP_TOO_LARGE: [422, 'A data simulada avança no máximo 366 dias por mudança'],
  ENROLLMENT_CODE_INVALID: [422, 'Código de inscrição inválido'],
  ENROLLMENT_CODE_REQUIRED: [422, 'Código de inscrição obrigatório'],
  ONBOARDING_UNDERAGE: [422, 'Idade mínima de 18 anos na data da solicitação'],
  EDUCATIONAL_CONFIG_INVALID: [422, 'Configuração educacional recusada'],
  PASSWORD_POLICY_VIOLATION: [422, 'A senha deve ter de 12 a 128 caracteres'],
  RATE_LIMIT_EXCEEDED: [429, 'Muitas tentativas; aguarde antes de tentar novamente'],
  INTERNAL_ERROR: [500, 'Falha inesperada'],
  TEMPORARY_UNAVAILABLE: [503, 'Serviço temporariamente indisponível'],
} as const satisfies Record<string, readonly [number, string]>;

export type ProblemCode = keyof typeof PROBLEMS;

/** Nunca leva valores recebidos: `fields` só cita campos declarados no contrato. */
export class ProblemError extends Error {
  constructor(
    readonly code: ProblemCode,
    readonly options: { readonly retryAfterSeconds?: number; readonly fields?: readonly string[] } = {},
  ) {
    super(code);
    this.name = 'ProblemError';
  }
}

export function correlationIdOf(request: HttpRequest): string {
  request.correlationId ??= randomUUID();
  return request.correlationId;
}

/** Problem Details (RFC 9457). */
// Código do problema enviado, para o log de acesso; fora do objeto da requisição.
const SENT_CODES = new WeakMap<object, ProblemCode>();

export function problemCodeOf(request: HttpRequest): ProblemCode | undefined {
  return SENT_CODES.get(request);
}

/** `responseStatus` substitui só o status da resposta; o corpo mantém o status do código. */
export function sendProblem(request: HttpRequest, response: HttpResponse, problem: ProblemError, responseStatus?: number): void {
  if (response.headersSent) {
    return;
  }
  SENT_CODES.set(request, problem.code);
  const [status, title] = PROBLEMS[problem.code];
  const { retryAfterSeconds, fields } = problem.options;
  const correlationId = correlationIdOf(request);
  response.setHeader('X-Correlation-ID', correlationId);
  response.setHeader('Cache-Control', 'no-store');
  if (retryAfterSeconds !== undefined) {
    response.setHeader('Retry-After', String(retryAfterSeconds));
  }
  response
    .status(responseStatus ?? status)
    .type('application/problem+json')
    .send(
      JSON.stringify({
        type: `urn:finbank:problem:${problem.code.toLowerCase()}`,
        title,
        status,
        code: problem.code,
        correlationId,
        ...(fields === undefined ? {} : { errors: fields.map((field) => ({ field })) }),
      }),
    );
}
