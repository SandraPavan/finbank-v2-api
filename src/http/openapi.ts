import { PAGE_DEFAULT_LIMIT, PAGE_MAX_LIMIT, PAGE_MAX_OFFSET } from './page.js';
import { PROBLEMS, type ProblemCode } from './problem.js';
import { MAX_ACTIVE_KEYS, PIX_KEY_TYPES } from '../pix-key/domain/pix-key.js';
import { CODE_MODALITIES, HISTORY_DEFAULT_LIMIT, HISTORY_MAX_LIMIT, PAYMENT_MODALITIES, PIX_PAYMENT_STATUSES, REJECTION_REASONS } from '../pix-payment/domain/pix-payment.js';
import {
  AUTHORIZATION_ACTORS,
  AUTHORIZATION_FREQUENCY,
  AUTHORIZATION_ROLES,
  AUTHORIZATION_STATUSES,
  DESCRIPTION_MAX_LENGTH,
  LIST_DEFAULT_LIMIT as AUTHORIZATION_LIST_DEFAULT_LIMIT,
  LIST_MAX_LIMIT as AUTHORIZATION_LIST_MAX_LIMIT,
} from '../pix-automatic/domain/authorization.js';
import { EXECUTION_REJECTIONS } from '../pix-automatic/domain/execution.js';
import { OCCURRENCE_STATUSES } from '../pix-automatic/domain/occurrence.js';
import { FAILURE_CLASSES, SUSPENSION_REASONS } from '../pix-automatic/domain/recovery.js';
import { NOTIFICATION_DEFAULT_LIMIT, NOTIFICATION_MAX_LIMIT } from '../notifications/domain/delivery.js';
import { NOTIFICATION_TYPES } from '../notifications/domain/events.js';
import { LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT } from '../reconciliation/domain/integrity-view.js';
import { MAX_PERIOD_DAYS } from '../simulation-clock/domain/calendar-period.js';
import { CLOCK_TIME_ZONE, MAX_BUSINESS_DATE, MIN_BUSINESS_DATE } from '../simulation-clock/domain/business-date.js';

// Contrato de /api/v1, escrito à mão e conferido por testes contra as rotas e respostas reais.

const json = (schema: string) => ({ 'application/json': { schema: { $ref: `#/components/schemas/${schema}` } } });

const CORRELATION = { 'X-Correlation-ID': { $ref: '#/components/headers/CorrelationId' } };

function problems(...codes: ProblemCode[]): Record<string, unknown> {
  const byStatus = new Map<number, ProblemCode[]>();
  for (const code of codes) {
    const status = PROBLEMS[code][0];
    byStatus.set(status, [...(byStatus.get(status) ?? []), code]);
  }
  return Object.fromEntries(
    [...byStatus].map(([status, list]) => [
      String(status),
      {
        description: list.join(', '),
        headers: {
          ...CORRELATION,
          ...(status === 429 ? { 'Retry-After': { schema: { type: 'integer', minimum: 1 } } } : {}),
        },
        content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } } },
      },
    ]),
  );
}

const COMMON: ProblemCode[] = ['VALIDATION_ERROR', 'ACCESS_DENIED', 'INTERNAL_ERROR', 'TEMPORARY_UNAVAILABLE'];
const POST: ProblemCode[] = [...COMMON, 'CSRF_VALIDATION_FAILED', 'PAYLOAD_TOO_LARGE', 'UNSUPPORTED_MEDIA_TYPE'];
const SESSION: ProblemCode[] = ['AUTH_SESSION_REQUIRED', 'AUTH_SESSION_EXPIRED'];
const CSRF_PARAMETER = [{ $ref: '#/components/parameters/CsrfToken' }];
const SESSION_SECURITY = [{ session: [] }];
const PREAUTH_SECURITY = [{ preauth: [] }, { session: [] }];

const login = (operationId: string, summary: string, schema: string) => ({
  post: {
    operationId,
    summary,
    security: PREAUTH_SECURITY,
    parameters: CSRF_PARAMETER,
    requestBody: { required: true, content: json(schema) },
    responses: {
      200: { description: 'Sessão aberta; segredo no cookie', headers: CORRELATION, content: json('OpenedSession') },
      ...problems(...POST, 'AUTH_INVALID_CREDENTIALS', 'RATE_LIMIT_EXCEEDED'),
    },
  },
});

const RECOVERY: ProblemCode[] = ['PASSWORD_CHANGE_REQUIRED'];

const customerState = (operationId: string, summary: string) => ({
  post: {
    operationId,
    summary,
    security: SESSION_SECURITY,
    parameters: [
      { $ref: '#/components/parameters/WorkspaceId' },
      { $ref: '#/components/parameters/CustomerId' },
      ...CSRF_PARAMETER,
    ],
    responses: {
      200: { description: 'Estado atual; repetir não tem efeito', headers: CORRELATION, content: json('CustomerState') },
      ...problems(...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'WORKSPACE_ARCHIVED'),
    },
  },
});

const schedulerChange = (operationId: string, summary: string) => ({
  post: {
    operationId,
    summary,
    security: SESSION_SECURITY,
    parameters: [{ $ref: '#/components/parameters/WorkspaceId' }, ...CSRF_PARAMETER],
    requestBody: { required: false, content: json('PixAutomaticNoData') },
    responses: {
      200: { description: 'Estado do processamento depois do pedido', headers: CORRELATION, content: json('PixAutomaticScheduler') },
      ...problems(...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'WORKSPACE_ARCHIVED'),
    },
  },
});

const decision = (operationId: string, summary: string) => ({
  post: {
    operationId,
    summary: `${summary}. Repetir a mesma decisão devolve o estado; a oposta é 409`,
    security: SESSION_SECURITY,
    parameters: [{ $ref: '#/components/parameters/WorkspaceId' }, { $ref: '#/components/parameters/RequestId' }, ...CSRF_PARAMETER],
    responses: {
      200: { description: 'Estado decidido', headers: CORRELATION, content: json('OnboardingDecision') },
      ...problems(...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'WORKSPACE_ARCHIVED', 'ONBOARDING_ALREADY_DECIDED', 'ONBOARDING_DUPLICATE'),
    },
  },
});

const accountStatus = (operationId: string, summary: string) => ({
  post: {
    operationId,
    summary: `${summary}. O mesmo estado devolve o atual sem gravar; o saldo nunca é tocado`,
    security: SESSION_SECURITY,
    parameters: [{ $ref: '#/components/parameters/WorkspaceId' }, { $ref: '#/components/parameters/CustomerId' }, ...CSRF_PARAMETER],
    requestBody: { required: true, content: json('AccountStatusChange') },
    responses: {
      200: { description: 'Estado da conta', headers: CORRELATION, content: json('AccountState') },
      ...problems(...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'WORKSPACE_ARCHIVED'),
    },
  },
});

const text = { type: 'string' };
const fields = (properties: Record<string, unknown>) => ({
  type: 'object',
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});

const PIX_PAYMENT_REQUEST = {
  keyType: { type: 'string', enum: [...PIX_KEY_TYPES] },
  key: { type: 'string', description: 'CPF com ou sem máscara, celular com ou sem +55, e-mail ou chave aleatória' },
  amount: { type: 'string', pattern: '^[0-9]{1,13}\\.[0-9]{2}$', description: 'Reais com duas casas, maior que zero' },
};

const authorizationDecision = (operationId: string, summary: string, body: string, extra: ProblemCode[]) => ({
  post: {
    operationId,
    summary,
    security: SESSION_SECURITY,
    parameters: [{ $ref: '#/components/parameters/AuthorizationId' }, ...CSRF_PARAMETER],
    requestBody: { required: body === 'PixAutomaticApproval', content: json(body) },
    responses: {
      200: { description: 'Autorização no estado resultante; repetir a mesma decisão já aplicada devolve o estado atual, sem nova transição', headers: CORRELATION, content: json('PixAutomaticAuthorization') },
      ...problems(...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'WORKSPACE_ARCHIVED', 'INVALID_STATE_TRANSITION', ...extra),
    },
  },
});

const PIX_RECIPIENT = {
  name: { type: 'string', description: 'Nome do cadastro aprovado ou, sem ele, o e-mail mascarado' },
  document: { type: ['string', 'null'], description: 'CPF mascarado (***.982.247-**) ou null' },
};

const PIX_KEY_FIELDS = {
  id: { type: 'string', format: 'uuid' },
  type: { type: 'string', enum: [...PIX_KEY_TYPES] },
  value: { type: 'string', description: 'Canônico: CPF com 11 dígitos, celular em E.164 (+55), e-mail normalizado ou UUID v4' },
  status: { type: 'string', enum: ['ACTIVE', 'DELETED'] },
  createdAt: { type: 'string', format: 'date-time' },
  deletedAt: { type: ['string', 'null'], format: 'date-time' },
};

const SESSION_FIELDS = {
  identityId: { type: 'string', format: 'uuid' },
  profile: { type: 'string', enum: ['CUSTOMER', 'FACILITATOR'] },
  passwordChangeRequired: { type: 'boolean', description: 'Sessão restrita: só permite concluir a recuperação ou sair' },
  workspaceId: { type: ['string', 'null'], format: 'uuid', description: 'Workspace do cliente; null para facilitador' },
  idleExpiresAt: { type: 'string', format: 'date-time' },
  absoluteExpiresAt: { type: 'string', format: 'date-time' },
};
const ENROLLMENT_FIELDS = {
  active: { type: 'boolean', description: 'Há código vigente' },
  revision: { type: 'integer', minimum: 0, description: '0 = nenhum código jamais gerado' },
  required: { type: 'boolean', description: 'SHARED: o onboarding exige código' },
};
const WORKSPACE_FIELDS = {
  workspaceId: { type: 'string', format: 'uuid' },
  alias: { type: ['string', 'null'] },
  archivedAlias: { type: ['string', 'null'], description: 'Código da turma ao ser arquivada pelo reinício; nulo nas ativas' },
  previousWorkspaceId: { type: ['string', 'null'], format: 'uuid', description: 'Turma anterior, quando esta nasceu de um reinício' },
  modality: { type: 'string', enum: ['SHARED', 'ISOLATED'] },
  status: { type: 'string', enum: ['ACTIVE', 'ARCHIVED'] },
  enrollment: fields(ENROLLMENT_FIELDS),
};
const DEFECT_ID = { type: 'string', pattern: '^d-[0-9a-f]{16}$' };
const BUSINESS_DATE = { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' };
const ONBOARDING_STATUS = { type: 'string', enum: ['PENDING', 'APPROVED', 'REJECTED'] };
const ACCOUNT_STATUS = { type: 'string', enum: ['ACTIVE', 'BLOCKED'] };
const MONEY = { type: 'string', pattern: '^[0-9]+\\.[0-9]{2}$', description: 'Reais com duas casas' };
const SIGNED_MONEY = { type: 'string', pattern: '^-?[0-9]+\\.[0-9]{2}$', description: 'Reais com duas casas, com sinal quando negativo' };
const INTEGRITY_HOLD = { type: 'boolean', description: 'Movimentações suspensas por bloqueio de integridade (conta ou turma), independente de status; sem o detalhe da divergência' };
const UUID_FIELD = { type: 'string', format: 'uuid' };
const NULLABLE_UUID = { type: ['string', 'null'], format: 'uuid' };
const DIVERGENCE_TYPE = { type: 'string', enum: ['BALANCE_MISMATCH', 'UNBALANCED_OPERATION', 'WORKSPACE_TOTAL_NONZERO'] };
const DIVERGENCE = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'accountId', 'customerId', 'recorded', 'ledger', 'difference'],
      properties: {
        type: { type: 'string', enum: ['BALANCE_MISMATCH'] },
        accountId: UUID_FIELD,
        customerId: NULLABLE_UUID,
        recorded: SIGNED_MONEY,
        ledger: SIGNED_MONEY,
        difference: SIGNED_MONEY,
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'operationId', 'entryCount', 'sum', 'accounts'],
      properties: {
        type: { type: 'string', enum: ['UNBALANCED_OPERATION'] },
        operationId: UUID_FIELD,
        entryCount: { type: 'integer', minimum: 0 },
        sum: SIGNED_MONEY,
        accounts: {
          type: 'array',
          items: { type: 'object', additionalProperties: false, required: ['accountId', 'customerId'], properties: { accountId: UUID_FIELD, customerId: NULLABLE_UUID } },
        },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'total'],
      properties: { type: { type: 'string', enum: ['WORKSPACE_TOTAL_NONZERO'] }, total: SIGNED_MONEY },
    },
  ],
};
const PIX_AUTOMATIC_OCCURRENCE_FIELDS = {
  occurrenceId: { type: 'string', format: 'uuid' },
  authorizationId: { type: 'string', format: 'uuid' },
  competence: { type: 'string', pattern: '^[0-9]{4}-(0[1-9]|1[0-2])$', description: 'Mês de referência (YYYY-MM); uma única ocorrência por competência' },
  dueDate: { ...BUSINESS_DATE, description: 'Dia original de vencimento, ou o último dia do mês sem esse dia' },
  amount: MONEY,
  currency: { type: 'string', enum: ['BRL'] },
  status: { type: 'string', enum: [...OCCURRENCE_STATUSES], description: 'SCHEDULED antes do vencimento, DUE a partir dele pela data simulada; CANCELLED com a autorização; COMPLETED paga e REJECTED recusada pelo processamento, ambos terminais' },
  statusChangedBy: { type: ['string', 'null'], enum: [...AUTHORIZATION_ACTORS, null], description: 'SYSTEM na mudança de elegibilidade; a parte que cancelou a autorização; null desde a geração' },
  createdAt: { type: 'string', format: 'date-time' },
  statusChangedAt: { type: ['string', 'null'], format: 'date-time' },
  amountChangedAt: { type: ['string', 'null'], format: 'date-time' },
  operationId: { type: ['string', 'null'], format: 'uuid', description: 'Operação financeira que pagou a ocorrência (COMPLETED); aparece nos extratos das duas contas como transferência' },
  rejectionReason: { type: ['string', 'null'], enum: [...EXECUTION_REJECTIONS, null], description: 'Motivo da rejeição (REJECTED); não há nova tentativa' },
};

const ACCOUNT_STATE_FIELDS = {
  workspaceId: { type: 'string', format: 'uuid' },
  customerId: { type: 'string', format: 'uuid' },
  accountId: { type: 'string', format: 'uuid' },
  status: ACCOUNT_STATUS,
};
const CUSTOMER_FIELDS = {
  customerId: { type: 'string', format: 'uuid' },
  status: { type: 'string', enum: ['ACTIVE', 'DISABLED'] },
};
const CSRF_TOKEN = { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' };

/** Relatório da preparação; as credenciais só aparecem na resposta da criação. */
const PREPARATION_FIELDS = (withCredentials: boolean) => ({
  preparationId: { type: 'string', format: 'uuid' },
  workspaceId: { type: 'string', format: 'uuid' },
  alias: text,
  modality: { type: 'string', enum: ['SHARED', 'ISOLATED'] },
  seed: fields({ seedId: text, version: { type: 'integer', minimum: 1 } }),
  parameters: fields({ customers: { type: 'integer' }, initialCredit: MONEY }),
  createdAt: { type: 'string', format: 'date-time' },
  customers: {
    type: 'array',
    items: fields({
      reference: { type: 'string', pattern: '^customer:[a-z]{2,30}$' },
      customerId: { type: 'string', format: 'uuid' },
      email: text,
      accountId: { type: 'string', format: 'uuid' },
      initialBalance: MONEY,
      ...(withCredentials
        ? { temporaryCredential: { type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){4}$' }, credentialExpiresAt: { type: 'string', format: 'date-time' } }
        : {}),
    }),
  },
});

/** Reinício de turma (DEV-075): a turma nova como na preparação e a anterior, arquivada. */
const RESET_FIELDS = (withCredentials: boolean) => ({
  resetId: { type: 'string', format: 'uuid' },
  previousWorkspace: fields({ workspaceId: { type: 'string', format: 'uuid' }, archivedAlias: { type: ['string', 'null'] } }),
  workspace: fields(PREPARATION_FIELDS(withCredentials)),
  createdAt: { type: 'string', format: 'date-time' },
});

export const OPENAPI_DOCUMENT = {
  openapi: '3.1.0',
  info: {
    title: 'FinBank V2 API',
    version: '1.0.0',
    description: 'Ambiente educacional com dados fictícios. Nenhuma operação movimenta dinheiro real.',
  },
  paths: {
    '/api/v1/openapi.json': {
      get: {
        operationId: 'getOpenApi',
        summary: 'Este contrato',
        security: [],
        responses: {
          200: { description: 'Documento OpenAPI', headers: CORRELATION, content: { 'application/json': { schema: { type: 'object' } } } },
        },
      },
    },
    '/api/v1/auth/csrf': {
      get: {
        operationId: 'getCsrfToken',
        summary: 'Token CSRF do contexto atual; cria o contexto pré-autenticado se não houver',
        security: [],
        responses: { 200: { description: 'Token', headers: CORRELATION, content: json('CsrfToken') }, ...problems(...COMMON) },
      },
    },
    '/api/v1/auth/customer/login': login('loginCustomer', 'Login de cliente', 'CustomerLogin'),
    '/api/v1/auth/facilitator/login': login('loginFacilitator', 'Login de facilitador', 'FacilitatorLogin'),
    '/api/v1/auth/me': {
      get: {
        operationId: 'getCurrentSession',
        summary: 'Identidade autenticada',
        security: SESSION_SECURITY,
        responses: {
          200: { description: 'Sessão atual', headers: CORRELATION, content: json('Session') },
          ...problems(...COMMON, ...SESSION),
        },
      },
    },
    '/api/v1/auth/logout': {
      post: {
        operationId: 'logout',
        summary: 'Encerra a sessão atual; repetir não tem efeito',
        security: [...PREAUTH_SECURITY, {}],
        parameters: [{ $ref: '#/components/parameters/OptionalCsrfToken' }],
        responses: { 204: { description: 'Encerrada; cookies removidos', headers: CORRELATION }, ...problems(...POST) },
      },
    },
    '/api/v1/auth/logout-all': {
      post: {
        operationId: 'logoutAll',
        summary: 'Encerra todas as sessões da própria identidade',
        security: SESSION_SECURITY,
        parameters: CSRF_PARAMETER,
        responses: { 204: { description: 'Encerradas; cookies removidos', headers: CORRELATION }, ...problems(...POST, ...SESSION) },
      },
    },
    '/api/v1/auth/password/change': {
      post: {
        operationId: 'changePassword',
        summary: 'Troca a senha, encerra as sessões e abre uma nova',
        security: SESSION_SECURITY,
        parameters: CSRF_PARAMETER,
        requestBody: { required: true, content: json('PasswordChange') },
        responses: {
          200: { description: 'Senha trocada; nova sessão no cookie', headers: CORRELATION, content: json('OpenedSession') },
          ...problems(...POST, ...SESSION, ...RECOVERY, 'AUTH_CURRENT_PASSWORD_INVALID', 'PASSWORD_POLICY_VIOLATION', 'RATE_LIMIT_EXCEEDED'),
        },
      },
    },
    '/api/v1/auth/password/recovery': {
      post: {
        operationId: 'completeRecovery',
        summary: 'Na sessão restrita, define a senha, encerra as sessões e abre uma normal',
        security: SESSION_SECURITY,
        parameters: CSRF_PARAMETER,
        requestBody: { required: true, content: json('PasswordRecovery') },
        responses: {
          200: { description: 'Senha definida; nova sessão no cookie', headers: CORRELATION, content: json('OpenedSession') },
          ...problems(...POST, ...SESSION, 'PASSWORD_POLICY_VIOLATION', 'RATE_LIMIT_EXCEEDED'),
        },
      },
    },
    '/api/v1/facilitator/workspaces': {
      get: {
        operationId: 'listFacilitatorWorkspaces',
        summary: 'Workspaces com vínculo ativo do facilitador',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/Limit' }, { $ref: '#/components/parameters/Offset' }],
        responses: {
          200: { description: 'Página, por ordem de criação', headers: CORRELATION, content: json('WorkspacePage') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY),
        },
      },
    },
    '/api/v1/facilitator/seed-catalog': {
      get: {
        operationId: 'getSeedCatalog',
        summary: 'Seeds de preparação de turma, com parâmetros e limites do ambiente',
        security: SESSION_SECURITY,
        responses: {
          200: { description: 'Catálogo', headers: CORRELATION, content: json('SeedCatalog') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY),
        },
      },
    },
    '/api/v1/facilitator/workspace-preparations': {
      post: {
        operationId: 'prepareWorkspace',
        summary: 'Cria turma nova preenchida a partir de seed, numa transação; o facilitador fica vinculado. Sem reset',
        security: SESSION_SECURITY,
        parameters: CSRF_PARAMETER,
        requestBody: { required: true, content: json('WorkspacePreparationRequest') },
        responses: {
          201: { description: 'Relatório com as credenciais temporárias, mostradas só nesta resposta', headers: CORRELATION, content: json('PreparedWorkspace') },
          ...problems(...POST, ...SESSION, ...RECOVERY, 'WORKSPACE_ALIAS_TAKEN', 'CREDIT_LIMIT_EXCEEDED'),
        },
      },
    },
    '/api/v1/facilitator/workspace-preparations/{preparationId}': {
      get: {
        operationId: 'getWorkspacePreparation',
        summary: 'Relatório da preparação, sem credenciais; só para o autor com vínculo ativo',
        security: SESSION_SECURITY,
        parameters: [{ name: 'preparationId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          200: { description: 'Relatório', headers: CORRELATION, content: json('WorkspacePreparation') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
    },
    '/api/v1/facilitator/workspaces/{workspaceId}/reset': {
      post: {
        operationId: 'resetWorkspace',
        summary: 'Reinicia a turma: cria uma nova com o mesmo código e massa do seed turma-basica, arquiva a atual (só consulta) e revoga as sessões dos clientes dela, numa transação',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/WorkspaceId' }, { $ref: '#/components/parameters/IdempotencyKey' }, ...CSRF_PARAMETER],
        requestBody: { required: true, content: json('WorkspaceResetRequest') },
        responses: {
          200: { description: 'Repetição com a mesma chave e o mesmo conteúdo: o resultado gravado, sem credenciais', headers: CORRELATION, content: json('WorkspaceReset') },
          201: { description: 'Turma nova com as credenciais temporárias, mostradas só nesta resposta', headers: CORRELATION, content: json('ResetWorkspace') },
          ...problems(...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'WORKSPACE_ARCHIVED', 'IDEMPOTENCY_CONFLICT', 'CONFIRMATION_MISMATCH', 'CREDIT_LIMIT_EXCEEDED'),
        },
      },
    },
    '/api/v1/facilitator/workspaces/{workspaceId}': {
      get: {
        operationId: 'getFacilitatorWorkspace',
        summary: 'Workspace com vínculo ativo do facilitador',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/WorkspaceId' }],
        responses: {
          200: { description: 'Workspace', headers: CORRELATION, content: json('Workspace') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
    },
    '/api/v1/facilitator/workspaces/{workspaceId}/flags': {
      get: {
        operationId: 'getEducationalConfig',
        summary: 'Configuração educacional vigente do workspace',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/WorkspaceId' }],
        responses: {
          200: { description: 'Revisão vigente resolvida; 0 = padrão sem defeitos', headers: CORRELATION, content: json('EducationalConfig') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
      patch: {
        operationId: 'changeEducationalConfig',
        summary: 'Grava a revisão seguinte; baseRevision deve ser a vigente',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/WorkspaceId' }, ...CSRF_PARAMETER],
        requestBody: { required: true, content: json('EducationalConfigChange') },
        responses: {
          200: { description: 'Nova revisão resolvida', headers: CORRELATION, content: json('EducationalConfig') },
          ...problems(...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'CONFIGURATION_CONFLICT', 'EDUCATIONAL_CONFIG_INVALID', 'WORKSPACE_ARCHIVED'),
        },
      },
    },
    '/api/v1/onboarding/requests': {
      post: {
        operationId: 'submitOnboardingRequest',
        summary: 'Submete a solicitação de abertura. Política AUTOMATIC: aprovada com cliente e conta; MANUAL: PENDING com credencial de consulta. Sem sessão: CSRF do contexto pré-autenticado',
        security: PREAUTH_SECURITY,
        parameters: CSRF_PARAMETER,
        requestBody: { required: true, content: json('OnboardingRequest') },
        responses: {
          201: { description: 'APPROVED: o cliente entra pelo login de sempre. PENDING: credencial de consulta mostrada só nesta resposta', headers: CORRELATION, content: json('OnboardingSubmitted') },
          ...problems(
            ...POST, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'WORKSPACE_ARCHIVED', 'ONBOARDING_DUPLICATE', 'ENROLLMENT_CODE_REQUIRED',
            'ENROLLMENT_CODE_INVALID', 'ONBOARDING_UNDERAGE', 'RATE_LIMIT_EXCEEDED',
          ),
        },
      },
    },
    '/api/v1/onboarding/requests/status': {
      post: {
        operationId: 'getOnboardingRequestStatus',
        summary: 'Estado da solicitação com a credencial individual (24 h). Não abre sessão',
        security: PREAUTH_SECURITY,
        parameters: CSRF_PARAMETER,
        requestBody: { required: true, content: json('OnboardingStatusQuery') },
        responses: {
          200: { description: 'Só o estado', headers: CORRELATION, content: json('OnboardingStatus') },
          ...problems(...POST, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'RATE_LIMIT_EXCEEDED'),
        },
      },
    },
    '/api/v1/facilitator/workspaces/{workspaceId}/onboarding-policy': {
      get: {
        operationId: 'getOnboardingPolicy',
        summary: 'Política de aprovação vigente; revisão 0 = AUTOMATIC',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/WorkspaceId' }],
        responses: {
          200: { description: 'Política vigente', headers: CORRELATION, content: json('OnboardingPolicy') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
      patch: {
        operationId: 'changeOnboardingPolicy',
        summary: 'Grava a revisão seguinte; baseRevision deve ser a vigente; o mesmo modo não grava nada',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/WorkspaceId' }, ...CSRF_PARAMETER],
        requestBody: { required: true, content: json('OnboardingPolicyChange') },
        responses: {
          200: { description: 'Política vigente após a alteração', headers: CORRELATION, content: json('OnboardingPolicy') },
          ...problems(...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'ONBOARDING_POLICY_CONFLICT', 'WORKSPACE_ARCHIVED'),
        },
      },
    },
    '/api/v1/facilitator/workspaces/{workspaceId}/onboarding-requests': {
      get: {
        operationId: 'listOnboardingRequests',
        summary: 'Solicitações do workspace, por ordem de criação; sem CPF, telefone nem credencial',
        security: SESSION_SECURITY,
        parameters: [
          { $ref: '#/components/parameters/WorkspaceId' },
          { $ref: '#/components/parameters/OnboardingStatusFilter' },
          { $ref: '#/components/parameters/Limit' },
          { $ref: '#/components/parameters/Offset' },
        ],
        responses: {
          200: { description: 'Página', headers: CORRELATION, content: json('OnboardingRequestPage') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
    },
    '/api/v1/facilitator/workspaces/{workspaceId}/onboarding-requests/{requestId}/approve': decision('approveOnboardingRequest', 'Aprova uma PENDING: cria cliente, senha, conta e vínculo'),
    '/api/v1/facilitator/workspaces/{workspaceId}/onboarding-requests/{requestId}/reject': decision('rejectOnboardingRequest', 'Rejeita uma PENDING; CPF e e-mail ficam livres'),
    '/api/v1/facilitator/workspaces/{workspaceId}/clock': {
      get: {
        operationId: 'getSimulationClock',
        summary: 'Data simulada vigente do workspace',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/WorkspaceId' }],
        responses: {
          200: { description: 'Revisão vigente; 0 = data de criação do workspace no fuso do relógio', headers: CORRELATION, content: json('SimulationClock') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
      patch: {
        operationId: 'changeSimulationClock',
        summary: 'Grava a revisão seguinte; baseRevision deve ser a vigente; a mesma data não grava nada',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/WorkspaceId' }, ...CSRF_PARAMETER],
        requestBody: { required: true, content: json('SimulationClockChange') },
        responses: {
          200: { description: 'Data vigente após a alteração', headers: CORRELATION, content: json('SimulationClock') },
          ...problems(...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'CLOCK_CONFLICT', 'WORKSPACE_ARCHIVED', 'CLOCK_DATE_INVALID', 'CLOCK_STEP_TOO_LARGE'),
        },
      },
    },
    '/api/v1/facilitator/workspaces/{workspaceId}/enrollment-code': {
      post: {
        operationId: 'issueEnrollmentCode',
        summary: 'Gera ou rotaciona o código de inscrição; o anterior deixa de valer',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/WorkspaceId' }, ...CSRF_PARAMETER],
        responses: {
          200: { description: 'Código em claro, mostrado só nesta resposta', headers: CORRELATION, content: json('IssuedEnrollmentCode') },
          ...problems(...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'WORKSPACE_ARCHIVED'),
        },
      },
      delete: {
        operationId: 'revokeEnrollmentCode',
        summary: 'Revoga o código vigente; sem código vigente, nada muda',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/WorkspaceId' }, ...CSRF_PARAMETER],
        responses: {
          200: { description: 'Situação de inscrição, sem código', headers: CORRELATION, content: json('EnrollmentState') },
          ...problems(...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'WORKSPACE_ARCHIVED'),
        },
      },
    },
    '/api/v1/facilitator/workspaces/{workspaceId}/customers': {
      get: {
        operationId: 'listWorkspaceCustomers',
        summary: 'Clientes do workspace',
        security: SESSION_SECURITY,
        parameters: [
          { $ref: '#/components/parameters/WorkspaceId' },
          { $ref: '#/components/parameters/Limit' },
          { $ref: '#/components/parameters/Offset' },
        ],
        responses: {
          200: { description: 'Página, por ordem de criação', headers: CORRELATION, content: json('CustomerPage') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
    },
    '/api/v1/facilitator/workspaces/{workspaceId}/customers/{customerId}/account': {
      get: {
        operationId: 'getCustomerAccount',
        summary: 'Estado da conta do cliente e histórico de bloqueios, do mais recente ao mais antigo',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/WorkspaceId' }, { $ref: '#/components/parameters/CustomerId' }],
        responses: {
          200: { description: 'Conta e histórico', headers: CORRELATION, content: json('CustomerAccount') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
    },
    '/api/v1/facilitator/workspaces/{workspaceId}/reconciliations': {
      post: {
        operationId: 'reconcileWorkspace',
        summary: 'Reconcilia a turma: grava a evidência e cria bloqueios de integridade para as divergências (conta ou turma inteira); repetir não duplica bloqueio ativo. Nada é corrigido e nenhuma rota libera bloqueio',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/WorkspaceId' }, ...CSRF_PARAMETER],
        responses: {
          201: { description: 'Execução registrada', headers: CORRELATION, content: json('ReconciliationOutcome') },
          ...problems(...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'WORKSPACE_ARCHIVED'),
        },
      },
      get: {
        operationId: 'listReconciliations',
        summary: 'Execuções de reconciliação da turma, da mais recente para a mais antiga, com as divergências',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/WorkspaceId' }, { $ref: '#/components/parameters/IntegrityLimit' }, { $ref: '#/components/parameters/IntegrityCursor' }],
        responses: {
          200: { description: 'Página de execuções', headers: CORRELATION, content: json('ReconciliationRunPage') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
    },
    '/api/v1/facilitator/workspaces/{workspaceId}/reconciliations/{runId}': {
      get: {
        operationId: 'getReconciliation',
        summary: 'Uma execução de reconciliação da turma, com as divergências',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/WorkspaceId' }, { $ref: '#/components/parameters/RunId' }],
        responses: {
          200: { description: 'Execução', headers: CORRELATION, content: json('ReconciliationRun') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
    },
    '/api/v1/facilitator/workspaces/{workspaceId}/integrity-holds': {
      get: {
        operationId: 'listIntegrityHolds',
        summary: 'Bloqueios de integridade da turma, ativos e encerrados, do mais recente ao mais antigo; somente leitura (a liberação é do operador)',
        security: SESSION_SECURITY,
        parameters: [
          { $ref: '#/components/parameters/WorkspaceId' },
          { $ref: '#/components/parameters/IntegrityHoldStatusFilter' },
          { $ref: '#/components/parameters/IntegrityLimit' },
          { $ref: '#/components/parameters/IntegrityCursor' },
        ],
        responses: {
          200: { description: 'Página de bloqueios', headers: CORRELATION, content: json('IntegrityHoldPage') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
    },
    '/api/v1/facilitator/workspaces/{workspaceId}/customers/{customerId}/account/statement': {
      get: {
        operationId: 'getCustomerStatement',
        summary: 'Extrato da conta do cliente: lançamentos concluídos, do mais recente ao mais antigo',
        security: SESSION_SECURITY,
        parameters: [
          { $ref: '#/components/parameters/WorkspaceId' },
          { $ref: '#/components/parameters/CustomerId' },
          { $ref: '#/components/parameters/StatementLimit' },
          { $ref: '#/components/parameters/StatementCursor' },
          { $ref: '#/components/parameters/PeriodFrom' },
          { $ref: '#/components/parameters/PeriodTo' },
        ],
        responses: {
          200: { description: 'Página do extrato', headers: CORRELATION, content: json('Statement') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
    },
    '/api/v1/facilitator/workspaces/{workspaceId}/customers/{customerId}/account/block': accountStatus('blockCustomerAccount', 'Bloqueia a conta: não envia nem recebe movimentações'),
    '/api/v1/facilitator/workspaces/{workspaceId}/customers/{customerId}/account/unblock': accountStatus('unblockCustomerAccount', 'Desbloqueia a conta'),
    '/api/v1/facilitator/workspaces/{workspaceId}/customers/{customerId}/account/educational-credits': {
      post: {
        operationId: 'creditCustomerAccount',
        summary: 'Crédito educacional na conta do cliente, pelo PaymentExecution; a mesma chave e conteúdo devolvem o original',
        security: SESSION_SECURITY,
        parameters: [
          { $ref: '#/components/parameters/WorkspaceId' },
          { $ref: '#/components/parameters/CustomerId' },
          { $ref: '#/components/parameters/IdempotencyKey' },
          ...CSRF_PARAMETER,
        ],
        requestBody: { required: true, content: json('EducationalCreditRequest') },
        responses: {
          201: { description: 'Crédito executado', headers: CORRELATION, content: json('EducationalCredit') },
          200: { description: 'Repetição da mesma chave e do mesmo conteúdo: o crédito original', headers: CORRELATION, content: json('EducationalCredit') },
          ...problems(...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'WORKSPACE_ARCHIVED', 'ACCOUNT_BLOCKED', 'INTEGRITY_HOLD', 'IDEMPOTENCY_CONFLICT', 'CREDIT_LIMIT_EXCEEDED'),
        },
      },
    },
    '/api/v1/accounts/me': {
      get: {
        operationId: 'getOwnAccount',
        summary: 'Conta do próprio cliente com o saldo materializado; o workspace é o da identidade',
        security: SESSION_SECURITY,
        responses: {
          200: { description: 'Conta e saldo', headers: CORRELATION, content: json('OwnAccount') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
    },
    '/api/v1/accounts/me/statement': {
      get: {
        operationId: 'getOwnStatement',
        summary: 'Extrato do próprio cliente: lançamentos concluídos, do mais recente ao mais antigo',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/StatementLimit' }, { $ref: '#/components/parameters/StatementCursor' },
          { $ref: '#/components/parameters/PeriodFrom' },
          { $ref: '#/components/parameters/PeriodTo' }],
        responses: {
          200: { description: 'Página do extrato', headers: CORRELATION, content: json('Statement') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
    },
    '/api/v1/pix/keys': {
      post: {
        operationId: 'createPixKey',
        summary: 'Cadastra chave PIX do próprio cliente; o valor vem do cadastro e a aleatória é gerada no servidor',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/IdempotencyKey' }, ...CSRF_PARAMETER],
        requestBody: { required: true, content: json('PixKeyRequest') },
        responses: {
          201: { description: 'Chave cadastrada e ativa', headers: CORRELATION, content: json('PixKey') },
          200: { description: 'Repetição da mesma chave e do mesmo conteúdo: a chave original, em qualquer estado', headers: CORRELATION, content: json('PixKey') },
          ...problems(
            ...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'WORKSPACE_ARCHIVED', 'ACCOUNT_BLOCKED', 'IDEMPOTENCY_CONFLICT',
            'PIX_KEY_ALREADY_REGISTERED', 'PIX_KEY_DATA_UNAVAILABLE', 'PIX_KEY_LIMIT_EXCEEDED',
          ),
        },
      },
      get: {
        operationId: 'listOwnPixKeys',
        summary: 'Chaves PIX ativas do próprio cliente, em ordem de criação',
        security: SESSION_SECURITY,
        responses: {
          200: { description: 'Chaves ativas', headers: CORRELATION, content: json('PixKeyList') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY),
        },
      },
    },
    '/api/v1/pix/keys/{keyId}': {
      get: {
        operationId: 'getOwnPixKey',
        summary: 'Chave PIX do próprio cliente, em qualquer estado',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/PixKeyId' }],
        responses: {
          200: { description: 'Chave', headers: CORRELATION, content: json('PixKey') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
      delete: {
        operationId: 'deleteOwnPixKey',
        summary: 'Exclusão lógica da chave; repetir devolve a chave excluída. Permitida com a conta bloqueada',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/PixKeyId' }, ...CSRF_PARAMETER],
        responses: {
          200: { description: 'Chave excluída', headers: CORRELATION, content: json('PixKey') },
          ...problems(...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'WORKSPACE_ARCHIVED'),
        },
      },
    },
    '/api/v1/pix/payments/preview': {
      post: {
        operationId: 'previewPixPayment',
        summary: 'Prévia do PIX por chave: resolve o destinatário no workspace, sem movimentar saldo nem gravar nada',
        security: SESSION_SECURITY,
        parameters: CSRF_PARAMETER,
        requestBody: { required: true, content: json('PixPaymentPreviewRequest') },
        responses: {
          200: { description: 'Destinatário para revisão e referência da chave', headers: CORRELATION, content: json('PixPaymentPreview') },
          ...problems(...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'PIX_KEY_NOT_FOUND', 'ACCOUNT_BLOCKED', 'PIX_SELF_TRANSFER_NOT_ALLOWED'),
        },
      },
    },
    '/api/v1/pix/br-codes/generate': {
      post: {
        operationId: 'generatePixBrCode',
        summary: 'BR Code estático (Copia e Cola) da própria chave ativa, com valor opcional; nome, cidade e campos técnicos vêm do servidor e nada é gravado',
        security: SESSION_SECURITY,
        parameters: CSRF_PARAMETER,
        requestBody: { required: true, content: json('PixBrCodeGenerateRequest') },
        responses: {
          200: { description: 'Payload e dados de revisão; a imagem QR é feita a partir do payload', headers: CORRELATION, content: json('PixBrCode') },
          ...problems(...POST, ...SESSION, ...RECOVERY, 'PIX_KEY_NOT_FOUND', 'ACCOUNT_BLOCKED', 'WORKSPACE_ARCHIVED', 'BRCODE_KEY_NOT_REPRESENTABLE'),
        },
      },
    },
    '/api/v1/pix/br-codes/interpret': {
      post: {
        operationId: 'interpretPixBrCode',
        summary: 'Interpreta um BR Code estático colado ou lido: valida, resolve o destinatário no workspace e devolve a revisão, sem movimentar saldo nem gravar nada',
        security: SESSION_SECURITY,
        parameters: CSRF_PARAMETER,
        requestBody: { required: true, content: json('PixBrCodeInterpretRequest') },
        responses: {
          200: { description: 'Destinatário resolvido internamente, valor sugerido e referência da chave', headers: CORRELATION, content: json('PixBrCodeReview') },
          ...problems(
            ...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'PIX_KEY_NOT_FOUND', 'ACCOUNT_BLOCKED', 'WORKSPACE_ARCHIVED',
            'PIX_SELF_TRANSFER_NOT_ALLOWED', 'BRCODE_INVALID', 'BRCODE_UNSUPPORTED',
          ),
        },
      },
    },
    '/api/v1/pix/payments': {
      get: {
        operationId: 'listOwnPixPayments',
        summary: 'Histórico do próprio pagador: intenções concluídas e recusadas, da mais recente para a mais antiga, com período, status e cursor',
        security: SESSION_SECURITY,
        parameters: [
          { $ref: '#/components/parameters/HistoryLimit' },
          { $ref: '#/components/parameters/HistoryCursor' },
          { $ref: '#/components/parameters/PaymentStatusFilter' },
          { $ref: '#/components/parameters/PeriodFrom' },
          { $ref: '#/components/parameters/PeriodTo' },
        ],
        responses: {
          200: { description: 'Página do histórico', headers: CORRELATION, content: json('PixPaymentPage') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY),
        },
      },
      post: {
        operationId: 'confirmPixPayment',
        summary: 'Confirma o PIX por chave ou por BR Code estático pelo PaymentExecution; o resultado (concluído ou recusado) fica gravado e a mesma chave o devolve',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/IdempotencyKey' }, ...CSRF_PARAMETER],
        requestBody: { required: true, content: json('PixPaymentConfirmation') },
        responses: {
          201: { description: 'Intenção gravada: COMPLETED com a transferência executada, ou REJECTED com o motivo e sem lançamento', headers: CORRELATION, content: json('PixPayment') },
          200: { description: 'Repetição da mesma chave e do mesmo conteúdo: a intenção original', headers: CORRELATION, content: json('PixPayment') },
          ...problems(...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'PIX_KEY_NOT_FOUND', 'WORKSPACE_ARCHIVED', 'IDEMPOTENCY_CONFLICT', 'BRCODE_INVALID', 'BRCODE_UNSUPPORTED'),
        },
      },
    },
    '/api/v1/pix/payments/{paymentId}': {
      get: {
        operationId: 'getOwnPixPayment',
        summary: 'Intenção de pagamento do próprio pagador, para recuperar o resultado depois de uma resposta perdida',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/PaymentId' }],
        responses: {
          200: { description: 'Intenção', headers: CORRELATION, content: json('PixPayment') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
    },
    '/api/v1/pix/automatic/authorizations': {
      get: {
        operationId: 'listOwnPixAutomaticAuthorizations',
        summary: 'Autorizações de PIX Automático em que o cliente é recebedor ou pagador, da mais recente para a mais antiga, com papel, estado e cursor',
        security: SESSION_SECURITY,
        parameters: [
          { $ref: '#/components/parameters/AuthorizationLimit' },
          { $ref: '#/components/parameters/HistoryCursor' },
          { $ref: '#/components/parameters/AuthorizationRoleFilter' },
          { $ref: '#/components/parameters/AuthorizationStatusFilter' },
        ],
        responses: {
          200: { description: 'Página de autorizações', headers: CORRELATION, content: json('PixAutomaticAuthorizationPage') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY),
        },
      },
      post: {
        operationId: 'requestPixAutomaticAuthorization',
        summary: 'Solicitação de autorização de recorrência mensal pelo recebedor a outro cliente do workspace, indicado pela chave PIX ativa; nasce PENDING e não movimenta saldo',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/IdempotencyKey' }, ...CSRF_PARAMETER],
        requestBody: { required: true, content: json('PixAutomaticAuthorizationRequest') },
        responses: {
          201: { description: 'Autorização PENDING criada', headers: CORRELATION, content: json('PixAutomaticAuthorization') },
          200: { description: 'Repetição da mesma chave e do mesmo conteúdo: a autorização original, no estado atual', headers: CORRELATION, content: json('PixAutomaticAuthorization') },
          ...problems(
            ...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'PIX_KEY_NOT_FOUND', 'ACCOUNT_BLOCKED', 'WORKSPACE_ARCHIVED', 'IDEMPOTENCY_CONFLICT',
            'PIX_AUTOMATIC_SELF_AUTHORIZATION', 'PIX_AUTOMATIC_TERMS_INVALID',
          ),
        },
      },
    },
    '/api/v1/pix/automatic/authorizations/{authorizationId}': {
      get: {
        operationId: 'getOwnPixAutomaticAuthorization',
        summary: 'Autorização de PIX Automático da qual o cliente é parte, para revisão e acompanhamento',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/AuthorizationId' }],
        responses: {
          200: { description: 'Autorização', headers: CORRELATION, content: json('PixAutomaticAuthorization') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
    },
    '/api/v1/pix/automatic/authorizations/{authorizationId}/approve': authorizationDecision(
      'approvePixAutomaticAuthorization',
      'Aprovação pelo pagador de uma solicitação PENDING, com o limite que ele define entre o valor padrão e o limite sugerido; não movimenta saldo',
      'PixAutomaticApproval',
      ['ACCOUNT_BLOCKED', 'PIX_AUTOMATIC_LIMIT_OUT_OF_RANGE'],
    ),
    '/api/v1/pix/automatic/authorizations/{authorizationId}/reject': authorizationDecision(
      'rejectPixAutomaticAuthorization',
      'Rejeição pelo pagador de uma solicitação PENDING',
      'PixAutomaticNoData',
      [],
    ),
    '/api/v1/pix/automatic/authorizations/{authorizationId}/cancel': authorizationDecision(
      'cancelPixAutomaticAuthorization',
      'Cancelamento: o recebedor encerra uma autorização PENDING ou ACTIVE; o pagador, uma ACTIVE. Não estorna nada',
      'PixAutomaticNoData',
      [],
    ),
    '/api/v1/notifications': {
      get: {
        operationId: 'listOwnNotifications',
        summary: 'Notificações do próprio cliente, da mais recente para a mais antiga; só as não lidas com unread=true. Consequência de fatos já persistidos, nunca fonte de verdade financeira',
        security: SESSION_SECURITY,
        parameters: [
          { $ref: '#/components/parameters/NotificationUnread' },
          { $ref: '#/components/parameters/NotificationLimit' },
          { $ref: '#/components/parameters/HistoryCursor' },
        ],
        responses: {
          200: { description: 'Página de notificações', headers: CORRELATION, content: json('NotificationPage') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY),
        },
      },
    },
    '/api/v1/notifications/unread-count': {
      get: {
        operationId: 'countUnreadNotifications',
        summary: 'Quantidade de notificações não lidas do próprio cliente',
        security: SESSION_SECURITY,
        responses: {
          200: { description: 'Não lidas', headers: CORRELATION, content: json('NotificationUnreadCount') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY),
        },
      },
    },
    '/api/v1/notifications/read-all': {
      post: {
        operationId: 'readAllNotifications',
        summary: 'Marca como lidas todas as notificações do próprio cliente; repetir devolve zero',
        security: SESSION_SECURITY,
        parameters: [...CSRF_PARAMETER],
        requestBody: { required: false, content: json('PixAutomaticNoData') },
        responses: {
          200: { description: 'Quantidade marcada agora', headers: CORRELATION, content: json('NotificationReadAll') },
          ...problems(...POST, ...SESSION, ...RECOVERY),
        },
      },
    },
    '/api/v1/notifications/{notificationId}/read': {
      post: {
        operationId: 'readNotification',
        summary: 'Marca uma notificação do próprio cliente como lida; já lida, devolve como está, com a primeira leitura',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/NotificationId' }, ...CSRF_PARAMETER],
        requestBody: { required: false, content: json('PixAutomaticNoData') },
        responses: {
          200: { description: 'Notificação lida', headers: CORRELATION, content: json('Notification') },
          ...problems(...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
    },
    '/api/v1/pix/automatic/authorizations/{authorizationId}/occurrences': {
      get: {
        operationId: 'listOwnPixAutomaticOccurrences',
        summary: 'Ocorrências da autorização, uma por competência, do vencimento mais recente para o mais antigo; para recebedor e pagador',
        security: SESSION_SECURITY,
        parameters: [
          { $ref: '#/components/parameters/AuthorizationId' },
          { $ref: '#/components/parameters/AuthorizationLimit' },
          { $ref: '#/components/parameters/HistoryCursor' },
          { $ref: '#/components/parameters/OccurrenceStatusFilter' },
        ],
        responses: {
          200: { description: 'Página de ocorrências', headers: CORRELATION, content: json('PixAutomaticOccurrencePage') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
    },
    '/api/v1/pix/automatic/occurrences/{occurrenceId}/amount': {
      patch: {
        operationId: 'adjustPixAutomaticOccurrenceAmount',
        summary: 'Ajuste do valor de uma competência pelo recebedor, enquanto SCHEDULED ou DUE, até o limite aprovado pelo pagador; o mesmo valor devolve o estado atual sem gravar; não movimenta saldo',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/OccurrenceId' }, ...CSRF_PARAMETER],
        requestBody: { required: true, content: json('PixAutomaticAmountAdjustment') },
        responses: {
          200: { description: 'Ocorrência com o valor vigente', headers: CORRELATION, content: json('PixAutomaticOccurrence') },
          ...problems(...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'WORKSPACE_ARCHIVED', 'INVALID_STATE_TRANSITION', 'PIX_AUTOMATIC_AMOUNT_ABOVE_LIMIT'),
        },
      },
    },
    '/api/v1/facilitator/workspaces/{workspaceId}/pix/automatic/occurrences': {
      get: {
        operationId: 'listWorkspacePixAutomaticOccurrences',
        summary: 'Ocorrências de PIX Automático do workspace, do vencimento mais recente para o mais antigo, com estado e cursor; somente leitura',
        security: SESSION_SECURITY,
        parameters: [
          { $ref: '#/components/parameters/WorkspaceId' },
          { $ref: '#/components/parameters/AuthorizationLimit' },
          { $ref: '#/components/parameters/HistoryCursor' },
          { $ref: '#/components/parameters/OccurrenceStatusFilter' },
        ],
        responses: {
          200: { description: 'Página de ocorrências com a série de tentativas técnicas', headers: CORRELATION, content: json('PixAutomaticFacilitatorOccurrencePage') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
    },
    '/api/v1/facilitator/workspaces/{workspaceId}/pix/automatic/occurrences/{occurrenceId}/retry': {
      post: {
        operationId: 'retryPixAutomaticOccurrence',
        summary: 'Nova série de tentativas para uma ocorrência suspensa por falha técnica e pedido de ciclo imediato ao worker; não força pagamento: a tentativa segue todas as regras; não movimenta saldo',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/WorkspaceId' }, { $ref: '#/components/parameters/OccurrenceId' }, ...CSRF_PARAMETER],
        requestBody: { required: false, content: json('PixAutomaticNoData') },
        responses: {
          200: { description: 'Ocorrência com a nova série', headers: CORRELATION, content: json('PixAutomaticFacilitatorOccurrence') },
          ...problems(...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'WORKSPACE_ARCHIVED', 'INVALID_STATE_TRANSITION'),
        },
      },
    },
    '/api/v1/facilitator/workspaces/{workspaceId}/scheduler/rescan': {
      post: {
        operationId: 'rescanPixAutomaticOccurrences',
        summary: 'Varredura controlada: gera as competências devidas, atualiza a elegibilidade pela data simulada vigente e pede ao worker um ciclo imediato da turma, com a mesma correlação; sem movimentar saldo; repetir não duplica',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/WorkspaceId' }, ...CSRF_PARAMETER],
        requestBody: { required: false, content: json('PixAutomaticNoData') },
        responses: {
          200: { description: 'Quantidades geradas e que mudaram de elegibilidade', headers: CORRELATION, content: json('PixAutomaticRescan') },
          ...problems(...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'WORKSPACE_ARCHIVED'),
        },
      },
    },
    '/api/v1/facilitator/workspaces/{workspaceId}/scheduler': {
      get: {
        operationId: 'getPixAutomaticScheduler',
        summary: 'Estado do processamento do PIX Automático da turma: pausado, última mudança, último ciclo do worker e reivindicações vigentes; somente leitura',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/WorkspaceId' }],
        responses: {
          200: { description: 'Estado do processamento', headers: CORRELATION, content: json('PixAutomaticScheduler') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
    },
    '/api/v1/facilitator/workspaces/{workspaceId}/scheduler/pause': schedulerChange(
      'pausePixAutomaticScheduler',
      'Pausa o processamento da turma: nenhuma reivindicação nova; a tentativa em curso termina; repetir não muda nada',
    ),
    '/api/v1/facilitator/workspaces/{workspaceId}/scheduler/resume': schedulerChange(
      'resumePixAutomaticScheduler',
      'Retoma o processamento da turma no ciclo seguinte do worker; repetir não muda nada',
    ),
    '/api/v1/facilitator/workspaces/{workspaceId}/customers/{customerId}/pix-keys': {
      get: {
        operationId: 'listCustomerPixKeys',
        summary: 'Chaves PIX ativas de um cliente da turma, somente leitura',
        security: SESSION_SECURITY,
        parameters: [{ $ref: '#/components/parameters/WorkspaceId' }, { $ref: '#/components/parameters/CustomerId' }],
        responses: {
          200: { description: 'Chaves ativas do cliente', headers: CORRELATION, content: json('CustomerPixKeyList') },
          ...problems(...COMMON, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND'),
        },
      },
    },
    '/api/v1/facilitator/workspaces/{workspaceId}/customers/{customerId}/disable': customerState(
      'disableCustomer',
      'Desativa o cliente e encerra as sessões dele',
    ),
    '/api/v1/facilitator/workspaces/{workspaceId}/customers/{customerId}/enable': customerState(
      'enableCustomer',
      'Reativa o cliente, sem restaurar sessões',
    ),
    '/api/v1/facilitator/workspaces/{workspaceId}/customers/{customerId}/password-reset': {
      post: {
        operationId: 'resetCustomerPassword',
        summary: 'Invalida senha e sessões do cliente e emite credencial temporária, mostrada só nesta resposta',
        security: SESSION_SECURITY,
        parameters: [
          { $ref: '#/components/parameters/WorkspaceId' },
          { $ref: '#/components/parameters/CustomerId' },
          ...CSRF_PARAMETER,
        ],
        responses: {
          200: { description: 'Emitida; repetir emite outra e revoga esta', headers: CORRELATION, content: json('IssuedCredential') },
          ...problems(...POST, ...SESSION, ...RECOVERY, 'RESOURCE_NOT_FOUND', 'IDENTITY_STATE_CONFLICT', 'WORKSPACE_ARCHIVED'),
        },
      },
    },
  },
  components: {
    securitySchemes: {
      session: { type: 'apiKey', in: 'cookie', name: '__Host-finbank_session', description: 'finbank_session em HTTP local' },
      preauth: { type: 'apiKey', in: 'cookie', name: '__Host-finbank_preauth', description: 'finbank_preauth em HTTP local' },
    },
    headers: { CorrelationId: { schema: { type: 'string', pattern: '^[A-Za-z0-9._-]{8,64}$' } } },
    parameters: {
      CsrfToken: { name: 'X-CSRF-Token', in: 'header', required: true, schema: CSRF_TOKEN },
      WorkspaceId: {
        name: 'workspaceId',
        in: 'path',
        required: true,
        description: 'Sem vínculo, inexistente ou malformado: o mesmo 404',
        schema: { type: 'string', format: 'uuid' },
      },
      IdempotencyKey: {
        name: 'Idempotency-Key',
        in: 'header',
        required: true,
        description: 'Identifica a intenção; com o ator e o tipo, forma a chave da operação',
        schema: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,128}$' },
      },
      RequestId: {
        name: 'requestId',
        in: 'path',
        required: true,
        description: 'De outro workspace, inexistente ou malformado: o mesmo 404',
        schema: { type: 'string', format: 'uuid' },
      },
      OnboardingStatusFilter: {
        name: 'status',
        in: 'query',
        required: false,
        schema: { type: 'string', enum: ['PENDING', 'APPROVED', 'REJECTED'] },
      },
      HistoryLimit: {
        name: 'limit',
        in: 'query',
        required: false,
        schema: { type: 'integer', minimum: 1, maximum: HISTORY_MAX_LIMIT, default: HISTORY_DEFAULT_LIMIT },
      },
      HistoryCursor: {
        name: 'cursor',
        in: 'query',
        required: false,
        description: 'Opaco: o nextCursor da página anterior',
        schema: { type: 'string' },
      },
      PaymentStatusFilter: {
        name: 'status',
        in: 'query',
        required: false,
        schema: { type: 'string', enum: [...PIX_PAYMENT_STATUSES] },
      },
      PeriodFrom: {
        name: 'from',
        in: 'query',
        required: false,
        description: `Data inicial inclusiva (YYYY-MM-DD), sobre o instante real no fuso ${CLOCK_TIME_ZONE}; até ${MAX_PERIOD_DAYS} dias com \`to\``,
        schema: { type: 'string', format: 'date' },
      },
      PeriodTo: {
        name: 'to',
        in: 'query',
        required: false,
        description: `Data final inclusiva (YYYY-MM-DD), sobre o instante real no fuso ${CLOCK_TIME_ZONE}`,
        schema: { type: 'string', format: 'date' },
      },
      AuthorizationId: {
        name: 'authorizationId',
        in: 'path',
        required: true,
        description: 'De que o cliente não é parte, inexistente ou malformado: o mesmo 404',
        schema: { type: 'string', format: 'uuid' },
      },
      AuthorizationLimit: {
        name: 'limit',
        in: 'query',
        required: false,
        schema: { type: 'integer', minimum: 1, maximum: AUTHORIZATION_LIST_MAX_LIMIT, default: AUTHORIZATION_LIST_DEFAULT_LIMIT },
      },
      AuthorizationRoleFilter: {
        name: 'role',
        in: 'query',
        required: false,
        description: 'RECEIVER: as que o cliente pediu; PAYER: as que ele decide; ausente: ambas',
        schema: { type: 'string', enum: [...AUTHORIZATION_ROLES] },
      },
      AuthorizationStatusFilter: {
        name: 'status',
        in: 'query',
        required: false,
        schema: { type: 'string', enum: [...AUTHORIZATION_STATUSES] },
      },
      NotificationId: {
        name: 'notificationId',
        in: 'path',
        required: true,
        description: 'De outro cliente, inexistente ou malformado: o mesmo 404',
        schema: { type: 'string', format: 'uuid' },
      },
      NotificationUnread: {
        name: 'unread',
        in: 'query',
        required: false,
        description: 'true: só as não lidas',
        schema: { type: 'string', enum: ['true'] },
      },
      NotificationLimit: {
        name: 'limit',
        in: 'query',
        required: false,
        schema: { type: 'integer', minimum: 1, maximum: NOTIFICATION_MAX_LIMIT, default: NOTIFICATION_DEFAULT_LIMIT },
      },
      OccurrenceId: {
        name: 'occurrenceId',
        in: 'path',
        required: true,
        description: 'De autorização de que o cliente não é parte, inexistente ou malformado: o mesmo 404',
        schema: { type: 'string', format: 'uuid' },
      },
      OccurrenceStatusFilter: {
        name: 'status',
        in: 'query',
        required: false,
        schema: { type: 'string', enum: [...OCCURRENCE_STATUSES] },
      },
      PaymentId: {
        name: 'paymentId',
        in: 'path',
        required: true,
        description: 'De outro pagador, inexistente ou malformado: o mesmo 404',
        schema: { type: 'string', format: 'uuid' },
      },
      PixKeyId: {
        name: 'keyId',
        in: 'path',
        required: true,
        description: 'De outro cliente, inexistente ou malformado: o mesmo 404',
        schema: { type: 'string', format: 'uuid' },
      },
      CustomerId: {
        name: 'customerId',
        in: 'path',
        required: true,
        description: 'De outro workspace, inexistente ou malformado: o mesmo 404',
        schema: { type: 'string', format: 'uuid' },
      },
      Limit: {
        name: 'limit',
        in: 'query',
        required: false,
        schema: { type: 'integer', minimum: 1, maximum: PAGE_MAX_LIMIT, default: PAGE_DEFAULT_LIMIT },
      },
      StatementLimit: {
        name: 'limit',
        in: 'query',
        required: false,
        schema: { type: 'integer', minimum: 1, maximum: PAGE_MAX_LIMIT, default: PAGE_DEFAULT_LIMIT },
      },
      StatementCursor: {
        name: 'cursor',
        in: 'query',
        required: false,
        description: 'Opaco: o nextCursor da página anterior',
        schema: { type: 'string' },
      },
      IntegrityLimit: {
        name: 'limit',
        in: 'query',
        required: false,
        schema: { type: 'integer', minimum: 1, maximum: LIST_MAX_LIMIT, default: LIST_DEFAULT_LIMIT },
      },
      IntegrityCursor: {
        name: 'cursor',
        in: 'query',
        required: false,
        description: 'Opaco: o nextCursor da página anterior',
        schema: { type: 'string' },
      },
      IntegrityHoldStatusFilter: {
        name: 'status',
        in: 'query',
        required: false,
        description: 'Sem o filtro: ativos e encerrados',
        schema: { type: 'string', enum: ['ACTIVE', 'RELEASED'] },
      },
      RunId: {
        name: 'runId',
        in: 'path',
        required: true,
        description: 'De outra turma, inexistente ou malformado: o mesmo 404',
        schema: { type: 'string', format: 'uuid' },
      },
      Offset: {
        name: 'offset',
        in: 'query',
        required: false,
        schema: { type: 'integer', minimum: 0, maximum: PAGE_MAX_OFFSET, default: 0 },
      },
      OptionalCsrfToken: {
        name: 'X-CSRF-Token',
        in: 'header',
        required: false,
        description: 'Obrigatório se houver cookie de sessão ou de contexto',
        schema: CSRF_TOKEN,
      },
    },
    schemas: {
      CsrfToken: fields({ csrfToken: CSRF_TOKEN }),
      CustomerLogin: fields({ alias: text, email: text, password: text }),
      FacilitatorLogin: fields({ email: text, password: text }),
      PasswordRecovery: fields({ newPassword: text }),
      IssuedCredential: fields({
        customerId: { type: 'string', format: 'uuid' },
        temporaryCredential: { type: 'string', pattern: '^([0-9A-HJKMNP-TV-Z]{4}-){4}[0-9A-HJKMNP-TV-Z]{4}$' },
        expiresAt: { type: 'string', format: 'date-time' },
      }),
      PasswordChange: fields({ currentPassword: text, newPassword: text }),
      Session: fields(SESSION_FIELDS),
      OpenedSession: fields({ ...SESSION_FIELDS, csrfToken: CSRF_TOKEN }),
      Workspace: fields(WORKSPACE_FIELDS),
      WorkspacePage: fields({
        items: { type: 'array', items: fields(WORKSPACE_FIELDS) },
        nextOffset: { type: ['integer', 'null'], description: 'Início da próxima página; null na última' },
      }),
      EducationalConfig: fields({
        workspaceId: { type: 'string', format: 'uuid' },
        revision: { type: 'integer', minimum: 0 },
        catalogVersion: { type: 'string', pattern: '^[0-9]{4}\\.(0[1-9]|1[0-2])\\.[1-9][0-9]{0,3}$' },
        stale: { type: 'boolean', description: 'Revisão criada com outra versão do catálogo: nenhum defeito vale' },
        mode: { type: 'string', enum: ['STUDENT', 'CONTROLLED'] },
        preset: { oneOf: [{ type: 'null' }, fields({ kind: { type: 'string', enum: ['NONE', 'ALL', 'LAB'] } })] },
        enabledDefectIds: { type: 'array', items: DEFECT_ID },
        environment: { type: 'string', enum: ['ISOLATED', 'SHARED'] },
        availableDefectIds: { type: 'array', items: DEFECT_ID },
      }),
      EducationalConfigChange: fields({
        baseRevision: { type: 'integer', minimum: 0 },
        configuration: {
          type: 'object',
          description: 'STUDENT: { mode, preset: { kind: NONE | ALL } ou { kind: LAB, code } }. CONTROLLED: { mode, enabledDefectIds? }',
        },
      }),
      EnrollmentState: fields({ workspaceId: { type: 'string', format: 'uuid' }, ...ENROLLMENT_FIELDS }),
      IssuedEnrollmentCode: fields({
        workspaceId: { type: 'string', format: 'uuid' },
        ...ENROLLMENT_FIELDS,
        code: { type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$' },
      }),
      OnboardingRequest: {
        type: 'object',
        additionalProperties: false,
        required: ['alias', 'name', 'cpf', 'birthDate', 'email', 'phone', 'password'],
        properties: {
          alias: text,
          enrollmentCode: { type: ['string', 'null'], description: 'Exigido em SHARED; em ISOLATED, só se houver código vigente' },
          name: { type: 'string', description: '2 a 120 caracteres; espaços repetidos viram um' },
          cpf: { type: 'string', description: '11 dígitos, com ou sem máscara 000.000.000-00; dígitos verificadores conferidos' },
          birthDate: { type: 'string', description: 'YYYY-MM-DD; 18 anos completos na data simulada do workspace' },
          email: text,
          phone: { type: 'string', description: 'DDD e número, 10 ou 11 dígitos; +55 opcional' },
          password: { type: 'string', description: '12 a 128 caracteres; guarda-se só o hash' },
        },
      },
      OnboardingSubmitted: {
        oneOf: [
          fields({ requestId: { type: 'string', format: 'uuid' }, status: { type: 'string', enum: ['APPROVED'] } }),
          fields({
            requestId: { type: 'string', format: 'uuid' },
            status: { type: 'string', enum: ['PENDING'] },
            statusCredential: { type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){4}$', description: 'Mostrada só aqui' },
            statusCredentialExpiresAt: { type: 'string', format: 'date-time' },
          }),
        ],
      },
      OnboardingStatusQuery: fields({ requestId: text, credential: text }),
      OnboardingStatus: fields({ requestId: { type: 'string', format: 'uuid' }, status: ONBOARDING_STATUS }),
      OnboardingPolicy: fields({
        workspaceId: { type: 'string', format: 'uuid' },
        mode: { type: 'string', enum: ['AUTOMATIC', 'MANUAL'] },
        revision: { type: 'integer', minimum: 0 },
      }),
      OnboardingPolicyChange: fields({ baseRevision: { type: 'integer', minimum: 0 }, mode: { type: 'string', enum: ['AUTOMATIC', 'MANUAL'] } }),
      OnboardingRequestPage: fields({
        items: {
          type: 'array',
          items: fields({
            requestId: { type: 'string', format: 'uuid' },
            status: ONBOARDING_STATUS,
            name: text,
            email: text,
            businessDate: BUSINESS_DATE,
            createdAt: { type: 'string', format: 'date-time' },
            decidedAt: { type: ['string', 'null'], format: 'date-time' },
          }),
        },
        nextOffset: { type: ['integer', 'null'], description: 'Início da próxima página; null na última' },
      }),
      OnboardingDecision: fields({
        workspaceId: { type: 'string', format: 'uuid' },
        requestId: { type: 'string', format: 'uuid' },
        status: { type: 'string', enum: ['APPROVED', 'REJECTED'] },
      }),
      EducationalCreditRequest: fields({
        amount: { type: 'string', pattern: '^[0-9]{1,9}\\.[0-9]{2}$', description: 'Reais com duas casas, maior que zero; limites por crédito e por conta' },
        justification: { type: 'string', description: '10 a 200 caracteres; fica só no registro do crédito' },
      }),
      EducationalCredit: fields({
        creditId: { type: 'string', format: 'uuid' },
        operationId: { type: 'string', format: 'uuid' },
        workspaceId: { type: 'string', format: 'uuid' },
        customerId: { type: 'string', format: 'uuid' },
        accountId: { type: 'string', format: 'uuid' },
        amount: { type: 'string', pattern: '^[0-9]+\\.[0-9]{2}$' },
        replayed: { type: 'boolean' },
      }),
      AccountStatusChange: fields({ justification: { type: 'string', description: '10 a 200 caracteres; fica só no histórico da conta' } }),
      AccountState: fields(ACCOUNT_STATE_FIELDS),
      CustomerAccount: fields({
        ...ACCOUNT_STATE_FIELDS,
        integrityHold: INTEGRITY_HOLD,
        balance: MONEY,
        history: {
          type: 'array',
          items: fields({
            fromStatus: ACCOUNT_STATUS,
            toStatus: ACCOUNT_STATUS,
            justification: text,
            changedBy: { type: 'string', format: 'uuid' },
            changedAt: { type: 'string', format: 'date-time' },
          }),
        },
      }),
      PixPaymentPreviewRequest: fields(PIX_PAYMENT_REQUEST),
      PixBrCodeGenerateRequest: {
        type: 'object',
        additionalProperties: false,
        required: ['keyId'],
        properties: {
          keyId: { type: 'string', format: 'uuid', description: 'Chave PIX própria e ativa' },
          amount: { type: 'string', pattern: '^[0-9]{1,10}\\.[0-9]{2}$', description: 'Valor sugerido opcional, em reais com duas casas, maior que zero' },
        },
      },
      PixBrCode: fields({
        payload: { type: 'string', maxLength: 512, description: 'Payload Copia e Cola (BR Code estático, reutilizável, txid ***)' },
        keyType: { type: 'string', enum: [...PIX_KEY_TYPES] },
        key: { type: 'string', description: 'Valor canônico da própria chave' },
        amount: { type: ['string', 'null'], pattern: '^[0-9]+\\.[0-9]{2}$', description: 'Valor sugerido ou null' },
        merchantName: { type: 'string', maxLength: 25, description: 'Nome de apresentação: sem acentos, em maiúsculas; não identifica o destinatário' },
        merchantCity: { type: 'string', maxLength: 15 },
      }),
      PixBrCodeInterpretRequest: fields({ payload: { type: 'string', description: 'Texto do BR Code (até 512 caracteres ASCII; espaços nas pontas são ignorados)' } }),
      PixBrCodeReview: fields({
        modality: { type: 'string', enum: ['STATIC'] },
        keyType: { type: 'string', enum: [...PIX_KEY_TYPES] },
        keyRef: { type: 'string', format: 'uuid', description: 'Registro da chave resolvida, para a confirmação' },
        amount: { type: ['string', 'null'], pattern: '^[0-9]+\\.[0-9]{2}$', description: 'Valor sugerido pelo código ou null' },
        currency: { type: 'string', enum: ['BRL'] },
        recipient: fields(PIX_RECIPIENT),
      }),
      PixPaymentConfirmation: {
        description: 'Por chave (modalidade PIX_KEY) ou por BR Code estático (payload interpretado de novo na confirmação)',
        oneOf: [
          fields({ ...PIX_PAYMENT_REQUEST, keyRef: { type: 'string', format: 'uuid', description: 'O keyRef da prévia: se a chave agora aponta para outro registro, a intenção é recusada (RECIPIENT_CHANGED)' } }),
          fields({
            modality: { type: 'string', enum: [...CODE_MODALITIES], description: 'Tela de origem; só classifica a operação' },
            payload: { type: 'string', description: 'O BR Code interpretado na revisão; nunca é chave de idempotência' },
            amount: { ...PIX_PAYMENT_REQUEST.amount, description: 'Valor do pagador: o sugerido pelo código, alterado ou informado' },
            keyRef: { type: 'string', format: 'uuid', description: 'O keyRef da interpretação: se a chave agora aponta para outro registro, a intenção é recusada (RECIPIENT_CHANGED)' },
          }),
        ],
      },
      PixPaymentPreview: fields({
        keyType: { type: 'string', enum: [...PIX_KEY_TYPES] },
        keyRef: { type: 'string', format: 'uuid' },
        amount: MONEY,
        currency: { type: 'string', enum: ['BRL'] },
        recipient: fields(PIX_RECIPIENT),
      }),
      PixPaymentPage: fields({
        items: { type: 'array', items: { $ref: '#/components/schemas/PixPayment' } },
        nextCursor: { type: ['string', 'null'], description: 'Opaco; null na última página' },
      }),
      PixPayment: fields({
        paymentId: { type: 'string', format: 'uuid' },
        status: { type: 'string', enum: [...PIX_PAYMENT_STATUSES] },
        rejectionReason: { type: ['string', 'null'], enum: [...REJECTION_REASONS, null] },
        modality: { type: 'string', enum: [...PAYMENT_MODALITIES], description: 'Origem do pagamento: chave, Copia e Cola ou QR Code estático' },
        keyType: { type: 'string', enum: [...PIX_KEY_TYPES] },
        amount: MONEY,
        currency: { type: 'string', enum: ['BRL'] },
        recipient: { anyOf: [fields(PIX_RECIPIENT), { type: 'null' }] },
        createdAt: { type: 'string', format: 'date-time' },
      }),
      PixAutomaticAuthorizationRequest: {
        type: 'object',
        additionalProperties: false,
        required: ['payerKeyType', 'payerKey', 'description', 'defaultAmount', 'suggestedLimit', 'dueDay', 'startDate'],
        properties: {
          payerKeyType: { type: 'string', enum: [...PIX_KEY_TYPES] },
          payerKey: { type: 'string', description: 'Chave ativa do pagador no workspace, nos formatos aceitos pelo PIX por chave' },
          description: { type: 'string', minLength: 1, maxLength: DESCRIPTION_MAX_LENGTH, description: 'Sem espaços nas pontas e sem caracteres de controle' },
          defaultAmount: { ...MONEY, description: 'Valor padrão de cada competência, maior que zero' },
          suggestedLimit: { ...MONEY, description: 'Limite proposto ao pagador; não menor que o valor padrão' },
          dueDay: { type: 'integer', minimum: 1, maximum: 31, description: 'Dia de vencimento; em mês sem esse dia, a ocorrência vence no último dia do mês' },
          startDate: { ...BUSINESS_DATE, description: 'Data simulada inicial, não anterior à data simulada vigente; sem decisão até ela, a solicitação expira' },
          endDate: { type: ['string', 'null'], pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$', description: 'Data simulada final opcional, não anterior à inicial; depois dela a autorização expira' },
        },
      },
      PixAutomaticApproval: fields({
        approvedLimit: { ...MONEY, description: 'Limite aprovado pelo pagador, entre o valor padrão e o limite sugerido' },
      }),
      PixAutomaticNoData: { type: 'object', additionalProperties: false, maxProperties: 0 },
      Notification: fields({
        notificationId: { type: 'string', format: 'uuid' },
        type: { type: 'string', enum: [...NOTIFICATION_TYPES], description: 'Fato notificado; a interface monta o texto. Solicitação ao pagador; aprovação, rejeição e expiração ao recebedor; cancelamento à outra parte; aviso prévio (véspera do vencimento pela data simulada) ao pagador; pagamento concluído ou rejeitado às duas partes' },
        authorizationId: { type: 'string', format: 'uuid', description: 'Autorização relacionada, para navegar até ela' },
        occurrenceId: { type: ['string', 'null'], format: 'uuid', description: 'Ocorrência relacionada, nas notificações de ocorrência' },
        competence: { type: ['string', 'null'], pattern: '^[0-9]{4}-(0[1-9]|1[0-2])$' },
        dueDate: { type: ['string', 'null'], format: 'date' },
        amount: { type: ['string', 'null'], pattern: '^[0-9]+\\.[0-9]{2}$', description: 'Valor da ocorrência no momento do fato' },
        currency: { type: ['string', 'null'], enum: ['BRL', null] },
        rejectionReason: { type: ['string', 'null'], enum: [...EXECUTION_REJECTIONS, null], description: 'Motivo, só no pagamento rejeitado' },
        createdAt: { type: 'string', format: 'date-time' },
        readAt: { type: ['string', 'null'], format: 'date-time', description: 'Primeira leitura; null se não lida' },
      }),
      NotificationPage: fields({
        items: { type: 'array', items: { $ref: '#/components/schemas/Notification' } },
        nextCursor: { type: ['string', 'null'], description: 'Opaco; null na última página' },
      }),
      NotificationUnreadCount: fields({ unread: { type: 'integer', minimum: 0 } }),
      NotificationReadAll: fields({ updated: { type: 'integer', minimum: 0, description: 'Notificações marcadas nesta chamada' } }),
      PixAutomaticAmountAdjustment: fields({
        amount: { ...MONEY, description: 'Novo valor da competência, maior que zero e até o limite aprovado' },
      }),
      PixAutomaticOccurrence: fields(PIX_AUTOMATIC_OCCURRENCE_FIELDS),
      PixAutomaticFacilitatorOccurrence: fields({
        ...PIX_AUTOMATIC_OCCURRENCE_FIELDS,
        recovery: {
          oneOf: [{ $ref: '#/components/schemas/PixAutomaticRecovery' }, { type: 'null' }],
          description: 'Série de tentativas técnicas, só para o facilitador; null se a ocorrência nunca falhou tecnicamente',
        },
        authorization: { $ref: '#/components/schemas/PixAutomaticFacilitatorAuthorization' },
      }),
      PixAutomaticFacilitatorAuthorization: fields({
        description: { type: 'string', maxLength: 140, description: 'Descrição da autorização' },
        payerEmail: { type: 'string', description: 'E-mail do pagador (o facilitador já o vê na lista de clientes); sem nome, CPF nem chave' },
        receiverEmail: { type: 'string', description: 'E-mail do recebedor' },
      }),
      PixAutomaticRecovery: fields({
        series: { type: 'integer', minimum: 1, description: 'Série vigente; cada nova série pedida pelo facilitador soma um' },
        attempts: { type: 'integer', minimum: 0, description: 'Falhas técnicas da série vigente; zero depois de encerrada ou de nova série' },
        lastFailureClass: { type: 'string', enum: [...FAILURE_CLASSES], description: 'Classe neutra da última falha técnica, sem detalhe do erro' },
        lastFailureAt: { type: 'string', format: 'date-time' },
        nextAttemptAt: { type: ['string', 'null'], format: 'date-time', description: 'Próxima tentativa pelo tempo real; null fora de uma série com falha ou se suspensa' },
        suspended: { type: 'boolean', description: 'Suspensa até o facilitador pedir nova série; continua DUE' },
        suspendedAt: { type: ['string', 'null'], format: 'date-time' },
        suspensionReason: { type: ['string', 'null'], enum: [...SUSPENSION_REASONS, null], description: 'EXHAUSTED: tentativas esgotadas; PERMANENT: falha permanente; WINDOW: janela de recuperação vencida' },
      }),
      PixAutomaticFacilitatorOccurrencePage: fields({
        items: { type: 'array', items: { $ref: '#/components/schemas/PixAutomaticFacilitatorOccurrence' } },
        nextCursor: { type: ['string', 'null'], description: 'Opaco; null na última página' },
      }),
      PixAutomaticOccurrencePage: fields({
        items: { type: 'array', items: { $ref: '#/components/schemas/PixAutomaticOccurrence' } },
        nextCursor: { type: ['string', 'null'], description: 'Opaco; null na última página' },
      }),
      PixAutomaticScheduler: fields({
        paused: { type: 'boolean' },
        changedAt: { type: ['string', 'null'], format: 'date-time', description: 'Última pausa ou retomada; null se nunca mudou' },
        lastCycleAt: { type: ['string', 'null'], format: 'date-time', description: 'Último ciclo do worker na turma' },
        activeClaims: { type: 'integer', minimum: 0, description: 'Reivindicações com lease vigente' },
      }),
      PixAutomaticRescan: fields({
        generated: { type: 'integer', minimum: 0 },
        due: { type: 'integer', minimum: 0, description: 'SCHEDULED que passaram a DUE' },
        scheduled: { type: 'integer', minimum: 0, description: 'DUE que voltaram a SCHEDULED depois de um retrocesso' },
      }),
      PixAutomaticAuthorizationPage: fields({
        items: { type: 'array', items: { $ref: '#/components/schemas/PixAutomaticAuthorization' } },
        nextCursor: { type: ['string', 'null'], description: 'Opaco; null na última página' },
      }),
      PixAutomaticAuthorization: fields({
        authorizationId: { type: 'string', format: 'uuid' },
        role: { type: 'string', enum: [...AUTHORIZATION_ROLES], description: 'Papel de quem consulta' },
        status: { type: 'string', enum: [...AUTHORIZATION_STATUSES] },
        statusChangedBy: { type: ['string', 'null'], enum: [...AUTHORIZATION_ACTORS, null], description: 'Quem levou ao estado atual; SYSTEM na expiração; null enquanto PENDING' },
        frequency: { type: 'string', enum: [AUTHORIZATION_FREQUENCY] },
        description: { type: 'string' },
        defaultAmount: MONEY,
        suggestedLimit: MONEY,
        approvedLimit: { type: ['string', 'null'], pattern: '^[0-9]+\\.[0-9]{2}$', description: 'Definido pelo pagador na aprovação; null antes dela' },
        currency: { type: 'string', enum: ['BRL'] },
        dueDay: { type: 'integer', minimum: 1, maximum: 31 },
        startDate: BUSINESS_DATE,
        endDate: { type: ['string', 'null'], pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' },
        counterpart: fields(PIX_RECIPIENT),
        createdAt: { type: 'string', format: 'date-time' },
        statusChangedAt: { type: ['string', 'null'], format: 'date-time' },
      }),
      PixKeyRequest: fields({
        type: { type: 'string', enum: [...PIX_KEY_TYPES], description: 'Só o tipo: CPF e telefone vêm da solicitação aprovada, e-mail da identidade, aleatória gerada no servidor' },
      }),
      PixKey: fields(PIX_KEY_FIELDS),
      PixKeyList: fields({ items: { type: 'array', maxItems: MAX_ACTIVE_KEYS, items: fields(PIX_KEY_FIELDS) } }),
      CustomerPixKeyList: fields({
        customerId: { type: 'string', format: 'uuid' },
        items: { type: 'array', maxItems: MAX_ACTIVE_KEYS, items: fields(PIX_KEY_FIELDS) },
      }),
      OwnAccount: fields({
        accountId: { type: 'string', format: 'uuid' },
        status: ACCOUNT_STATUS,
        integrityHold: INTEGRITY_HOLD,
        balance: MONEY,
        currency: { type: 'string', enum: ['BRL'] },
      }),
      SeedCatalog: fields({
        items: {
          type: 'array',
          items: fields({
            seedId: text,
            version: { type: 'integer', minimum: 1 },
            description: text,
            parameters: fields({
              customers: fields({ min: { type: 'integer' }, max: { type: 'integer' }, default: { type: 'integer' } }),
              initialCredit: fields({ min: MONEY, max: MONEY, default: MONEY }),
            }),
            creates: { type: 'array', items: text },
          }),
        },
      }),
      WorkspacePreparationRequest: fields({
        seedId: text,
        seedVersion: { type: 'integer', minimum: 1 },
        alias: { type: 'string', description: '3 a 40 letras minúsculas, números ou hífens; único' },
        modality: { type: 'string', enum: ['SHARED', 'ISOLATED'] },
        customers: { type: 'integer', description: 'Limites do seed (turma-basica: 1 a 10)' },
        initialCredit: { ...MONEY, description: 'Crédito inicial por cliente; 0.00 = nenhum; no máximo o limite por crédito' },
      }),
      WorkspacePreparation: fields(PREPARATION_FIELDS(false)),
      WorkspaceResetRequest: fields({
        confirmAlias: { type: 'string', description: 'Código atual da turma, digitado como confirmação' },
        customers: { type: 'integer', description: 'Limites do seed turma-basica: 1 a 10' },
        initialCredit: { ...MONEY, description: 'Crédito inicial por cliente; 0.00 = nenhum; no máximo o limite por crédito' },
      }),
      WorkspaceReset: fields(RESET_FIELDS(false)),
      ResetWorkspace: fields(RESET_FIELDS(true)),
      PreparedWorkspace: fields(PREPARATION_FIELDS(true)),
      Statement: fields({
        accountId: { type: 'string', format: 'uuid' },
        items: {
          type: 'array',
          items: fields({
            entryId: { type: 'string', format: 'uuid' },
            operationId: { type: 'string', format: 'uuid' },
            type: { type: 'string', enum: ['EDUCATIONAL_CREDIT', 'TRANSFER', 'REVERSAL'] },
            modality: { type: ['string', 'null'], enum: ['PIX_KEY', 'PIX_COPY_PASTE', 'PIX_QR_STATIC', null] },
            direction: { type: 'string', enum: ['CREDIT', 'DEBIT'] },
            amount: { ...MONEY, description: 'Sempre positivo; a direção diz se entrou ou saiu' },
            status: { type: 'string', enum: ['COMPLETED'] },
            reversesOperationId: { type: ['string', 'null'], format: 'uuid' },
            occurredAt: { type: 'string', format: 'date-time' },
          }),
        },
        nextCursor: { type: ['string', 'null'], description: 'Continuação; null na última página' },
      }),
      SimulationClock: fields({
        workspaceId: { type: 'string', format: 'uuid' },
        date: BUSINESS_DATE,
        revision: { type: 'integer', minimum: 0 },
        timeZone: { type: 'string', enum: [CLOCK_TIME_ZONE], description: 'Fuso de apresentação; a data não sofre conversão' },
      }),
      SimulationClockChange: fields({
        baseRevision: { type: 'integer', minimum: 0 },
        date: { type: 'string', description: `YYYY-MM-DD entre ${MIN_BUSINESS_DATE} e ${MAX_BUSINESS_DATE}` },
      }),
      CustomerPage: fields({
        items: { type: 'array', items: fields({ ...CUSTOMER_FIELDS, email: text }) },
        nextOffset: { type: ['integer', 'null'], description: 'Início da próxima página; null na última' },
      }),
      CustomerState: fields(CUSTOMER_FIELDS),
      ReconciliationRun: fields({
        runId: UUID_FIELD,
        workspaceId: UUID_FIELD,
        purpose: { type: 'string', enum: ['CHECK', 'RELEASE'], description: 'RELEASE: reconciliação nova feita pelo operador antes de liberar' },
        triggeredBy: { type: 'string', enum: ['FACILITATOR', 'OPERATOR'] },
        consistent: { type: 'boolean' },
        accountCount: { type: 'integer', minimum: 0 },
        operationCount: { type: 'integer', minimum: 0 },
        divergences: { type: 'array', items: DIVERGENCE },
        createdAt: { type: 'string', format: 'date-time' },
      }),
      IntegrityHold: fields({
        holdId: UUID_FIELD,
        scope: { type: 'string', enum: ['ACCOUNT', 'WORKSPACE'], description: 'WORKSPACE congela as movimentações da turma inteira' },
        accountId: NULLABLE_UUID,
        customerId: NULLABLE_UUID,
        reason: DIVERGENCE_TYPE,
        originRunId: UUID_FIELD,
        createdAt: { type: 'string', format: 'date-time' },
        status: { type: 'string', enum: ['ACTIVE', 'RELEASED'] },
        releasedAt: { type: ['string', 'null'], format: 'date-time' },
        releaseRunId: NULLABLE_UUID,
        releaseJustification: { type: ['string', 'null'] },
      }),
      ReconciliationOutcome: fields({
        run: { $ref: '#/components/schemas/ReconciliationRun' },
        createdHolds: { type: 'array', items: { $ref: '#/components/schemas/IntegrityHold' }, description: 'Só os criados agora; um bloqueio já ativo no escopo não se repete' },
      }),
      ReconciliationRunPage: fields({
        items: { type: 'array', items: { $ref: '#/components/schemas/ReconciliationRun' } },
        nextCursor: { type: ['string', 'null'], description: 'Opaco; null na última página' },
      }),
      IntegrityHoldPage: fields({
        items: { type: 'array', items: { $ref: '#/components/schemas/IntegrityHold' } },
        nextCursor: { type: ['string', 'null'], description: 'Opaco; null na última página' },
      }),
      Problem: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'title', 'status', 'code', 'correlationId'],
        properties: {
          type: { type: 'string', pattern: '^urn:finbank:problem:[a-z_]+$' },
          title: text,
          status: { type: 'integer' },
          code: { type: 'string', enum: Object.keys(PROBLEMS) },
          correlationId: { type: 'string', pattern: '^[A-Za-z0-9._-]{8,64}$' },
          errors: { type: 'array', items: fields({ field: text }) },
        },
      },
    },
  },
};
