import { type ArgumentsHost, Body, Catch, Controller, Delete, type ExceptionFilter, Get, Param, Post, Query, Req, Res, UseFilters } from '@nestjs/common';
import { IdentityProblemFilter } from '../../access/http/access-problems.js';
import { CurrentWorkspace } from '../../access/http/operation-context.js';
import { CustomerAccess } from '../../http/access-policy.js';
import { type HttpRequest, type HttpResponse, header } from '../../http/http-types.js';
import { correlationIdOf, type ProblemCode, ProblemError, sendProblem } from '../../http/problem.js';
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import { PixKeyError, type PixKeyErrorCode, PixKeyService, type PixKeyView } from '../application/pix-key.service.js';
import { InvalidPixKeyRequestError } from '../domain/pix-key.js';

const CODES: Record<PixKeyErrorCode, ProblemCode> = {
  NOT_FOUND: 'RESOURCE_NOT_FOUND',
  ACCESS_LOST: 'RESOURCE_NOT_FOUND',
  WORKSPACE_ARCHIVED: 'WORKSPACE_ARCHIVED',
  ACCOUNT_BLOCKED: 'ACCOUNT_BLOCKED',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  DATA_UNAVAILABLE: 'PIX_KEY_DATA_UNAVAILABLE',
  LIMIT_EXCEEDED: 'PIX_KEY_LIMIT_EXCEEDED',
  ALREADY_REGISTERED: 'PIX_KEY_ALREADY_REGISTERED',
};

/** Erros das chaves sem detalhe: nunca o valor da chave, o tipo pedido ou a chave de idempotência. */
@Catch(PixKeyError, InvalidPixKeyRequestError)
export class PixKeyProblemFilter implements ExceptionFilter {
  catch(error: PixKeyError | InvalidPixKeyRequestError, host: ArgumentsHost): void {
    const problem =
      error instanceof InvalidPixKeyRequestError
        ? new ProblemError('VALIDATION_ERROR', error.fields.length > 0 ? { fields: error.fields } : {})
        : new ProblemError(CODES[error.code]);
    const http = host.switchToHttp();
    sendProblem(http.getRequest<HttpRequest>(), http.getResponse<HttpResponse>(), problem);
  }
}

const KEY_PARAM = 'keyId';

/**
 * Chaves PIX do próprio cliente. O cliente e o workspace são os da identidade confirmada pela guarda:
 * nenhum identificador de cliente, conta ou workspace é recebido, e o valor da chave vem do cadastro.
 */
@Controller('api/v1/pix/keys')
@CustomerAccess()
@UseFilters(IdentityProblemFilter, PixKeyProblemFilter)
export class PixKeyController {
  constructor(private readonly keys: PixKeyService) {}

  /** Cadastro: 201 quando nova, 200 quando é a repetição da mesma chave de idempotência e do mesmo conteúdo. */
  @Post()
  async create(
    @CurrentWorkspace() access: WorkspaceAccess,
    @Body() body: unknown,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<PixKeyView> {
    const result = await this.keys.create(access, header(request, 'idempotency-key'), body, correlationIdOf(request));
    response.status(result.replayed ? 200 : 201);
    return result.key;
  }

  @Get()
  list(@CurrentWorkspace() access: WorkspaceAccess, @Query() query: Record<string, unknown>): Promise<{ items: readonly PixKeyView[] }> {
    rejectQuery(query);
    return this.keys.listOwn(access);
  }

  @Get(`:${KEY_PARAM}`)
  one(@CurrentWorkspace() access: WorkspaceAccess, @Param(KEY_PARAM) keyId: string, @Query() query: Record<string, unknown>): Promise<PixKeyView> {
    rejectQuery(query);
    return this.keys.findOwn(access, keyId);
  }

  /** Exclusão lógica, idempotente pelo estado: repetir devolve a chave excluída. */
  @Delete(`:${KEY_PARAM}`)
  remove(@CurrentWorkspace() access: WorkspaceAccess, @Param(KEY_PARAM) keyId: string, @Req() request: HttpRequest): Promise<PixKeyView> {
    return this.keys.delete(access, keyId, correlationIdOf(request));
  }
}

/** As consultas não aceitam parâmetros: qualquer um é recusado, em vez de ignorado. */
export function rejectQuery(query: Record<string, unknown>): void {
  if (Object.keys(query).length > 0) {
    throw new InvalidPixKeyRequestError([]);
  }
}
