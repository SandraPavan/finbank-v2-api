import { type ArgumentsHost, Body, Catch, Controller, type ExceptionFilter, Get, HttpCode, Param, Post, Query, Req, Res, UseFilters } from '@nestjs/common';
import { IdentityProblemFilter } from '../../access/http/access-problems.js';
import { CurrentWorkspace } from '../../access/http/operation-context.js';
import { noteOutcome } from '../../http/access-log.js';
import { CustomerAccess } from '../../http/access-policy.js';
import { type HttpRequest, type HttpResponse, header } from '../../http/http-types.js';
import { correlationIdOf, type ProblemCode, ProblemError, sendProblem } from '../../http/problem.js';
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import {
  type AuthorizationErrorCode,
  type AuthorizationView,
  PixAutomaticAuthorizationError,
  PixAutomaticAuthorizationService,
} from '../application/pix-automatic-authorization.service.js';
import { InvalidAuthorizationRequestError } from '../domain/authorization.js';

const CODES: Record<AuthorizationErrorCode, ProblemCode> = {
  NOT_FOUND: 'RESOURCE_NOT_FOUND',
  KEY_NOT_FOUND: 'PIX_KEY_NOT_FOUND',
  SELF_AUTHORIZATION: 'PIX_AUTOMATIC_SELF_AUTHORIZATION',
  ACCOUNT_BLOCKED: 'ACCOUNT_BLOCKED',
  ACCESS_LOST: 'RESOURCE_NOT_FOUND',
  WORKSPACE_ARCHIVED: 'WORKSPACE_ARCHIVED',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  FORBIDDEN: 'ACCESS_DENIED',
  INVALID_TRANSITION: 'INVALID_STATE_TRANSITION',
  LIMIT_OUT_OF_RANGE: 'PIX_AUTOMATIC_LIMIT_OUT_OF_RANGE',
  TERMS_INVALID: 'PIX_AUTOMATIC_TERMS_INVALID',
  AMOUNT_ABOVE_LIMIT: 'PIX_AUTOMATIC_AMOUNT_ABOVE_LIMIT',
};

function problemOf(error: PixAutomaticAuthorizationError | InvalidAuthorizationRequestError): ProblemError {
  if (error instanceof InvalidAuthorizationRequestError) {
    return new ProblemError('VALIDATION_ERROR', error.fields.length > 0 ? { fields: error.fields } : {});
  }
  return new ProblemError(CODES[error.code], error.fields.length > 0 ? { fields: error.fields } : {});
}

/** Erros da autorização e das ocorrências sem detalhe: nunca a chave, a descrição, os valores ou a chave de idempotência recebidos. */
@Catch(PixAutomaticAuthorizationError, InvalidAuthorizationRequestError)
export class PixAutomaticProblemFilter implements ExceptionFilter {
  catch(error: PixAutomaticAuthorizationError | InvalidAuthorizationRequestError, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    sendProblem(http.getRequest<HttpRequest>(), http.getResponse<HttpResponse>(), problemOf(error));
  }
}

const AUTHORIZATION_PARAM = 'authorizationId';

/**
 * Autorização de PIX Automático (DEV-054) do próprio cliente, recebedor ou pagador. Workspace e parte vêm da identidade
 * confirmada pela guarda; o pagador é indicado só pela chave ativa do mesmo workspace. Nada aqui movimenta saldo.
 */
@Controller('api/v1/pix/automatic/authorizations')
@CustomerAccess()
@UseFilters(IdentityProblemFilter, PixAutomaticProblemFilter)
export class PixAutomaticAuthorizationController {
  constructor(private readonly authorizations: PixAutomaticAuthorizationService) {}

  /** Solicitação pelo recebedor: 201 com a autorização PENDING, 200 na repetição da mesma chave e conteúdo. */
  @Post()
  async create(
    @CurrentWorkspace() access: WorkspaceAccess,
    @Body() body: unknown,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<AuthorizationView> {
    const result = await this.authorizations.create(access, header(request, 'idempotency-key'), body, correlationIdOf(request));
    response.status(result.replayed ? 200 : 201);
    noteOutcome(request, { result: result.replayed ? 'REPLAYED' : result.authorization.status, operationId: result.authorization.authorizationId });
    return result.authorization;
  }

  /** As autorizações em que o cliente é recebedor ou pagador, com filtros e cursor. */
  @Get()
  list(@CurrentWorkspace() access: WorkspaceAccess, @Query() query: Record<string, unknown>): Promise<{ items: readonly AuthorizationView[]; nextCursor: string | null }> {
    return this.authorizations.list(access, query);
  }

  @Get(`:${AUTHORIZATION_PARAM}`)
  find(@CurrentWorkspace() access: WorkspaceAccess, @Param(AUTHORIZATION_PARAM) id: string, @Query() query: Record<string, unknown>): Promise<AuthorizationView> {
    if (Object.keys(query).length > 0) {
      throw new InvalidAuthorizationRequestError([]);
    }
    return this.authorizations.find(access, id);
  }

  /** Aprovação pelo pagador, com o limite que ele define entre o valor padrão e o limite sugerido (D41). */
  @Post(`:${AUTHORIZATION_PARAM}/approve`)
  @HttpCode(200)
  async approve(@CurrentWorkspace() access: WorkspaceAccess, @Param(AUTHORIZATION_PARAM) id: string, @Body() body: unknown, @Req() request: HttpRequest): Promise<AuthorizationView> {
    return this.outcome(request, await this.authorizations.approve(access, id, body, correlationIdOf(request)));
  }

  /** Rejeição pelo pagador de uma solicitação PENDING. */
  @Post(`:${AUTHORIZATION_PARAM}/reject`)
  @HttpCode(200)
  async reject(@CurrentWorkspace() access: WorkspaceAccess, @Param(AUTHORIZATION_PARAM) id: string, @Body() body: unknown, @Req() request: HttpRequest): Promise<AuthorizationView> {
    return this.outcome(request, await this.authorizations.reject(access, id, body, correlationIdOf(request)));
  }

  /** Cancelamento: o recebedor encerra PENDING ou ACTIVE; o pagador, ACTIVE. */
  @Post(`:${AUTHORIZATION_PARAM}/cancel`)
  @HttpCode(200)
  async cancel(@CurrentWorkspace() access: WorkspaceAccess, @Param(AUTHORIZATION_PARAM) id: string, @Body() body: unknown, @Req() request: HttpRequest): Promise<AuthorizationView> {
    return this.outcome(request, await this.authorizations.cancel(access, id, body, correlationIdOf(request)));
  }

  private outcome(request: HttpRequest, result: { authorization: AuthorizationView; replayed: boolean }): AuthorizationView {
    noteOutcome(request, { result: result.replayed ? 'REPLAYED' : result.authorization.status, operationId: result.authorization.authorizationId });
    return result.authorization;
  }
}
