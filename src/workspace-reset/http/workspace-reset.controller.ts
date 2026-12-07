import { type ArgumentsHost, Body, Catch, Controller, type ExceptionFilter, Post, Req, Res, UseFilters } from '@nestjs/common';
import { IdentityProblemFilter } from '../../access/http/access-problems.js';
import { CurrentWorkspace } from '../../access/http/operation-context.js';
import { noteOutcome } from '../../http/access-log.js';
import { FacilitatorWorkspaceAccess, WORKSPACE_PARAM } from '../../http/access-policy.js';
import { type HttpRequest, type HttpResponse, header } from '../../http/http-types.js';
import { correlationIdOf, type ProblemCode, ProblemError, sendProblem } from '../../http/problem.js';
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import { type ResetResponse, WorkspaceResetError, type WorkspaceResetErrorCode, WorkspaceResetService } from '../application/workspace-reset.service.js';
import { InvalidResetRequestError, ResetCreditLimitError } from '../domain/reset-request.js';

const CODES: Record<WorkspaceResetErrorCode, ProblemCode> = {
  ACCESS_LOST: 'RESOURCE_NOT_FOUND',
  WORKSPACE_ARCHIVED: 'WORKSPACE_ARCHIVED',
  CONFIRMATION_MISMATCH: 'CONFIRMATION_MISMATCH',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
};

type ResetProblem = InvalidResetRequestError | ResetCreditLimitError | WorkspaceResetError;

function problemOf(error: ResetProblem): ProblemError {
  if (error instanceof InvalidResetRequestError) {
    return new ProblemError('VALIDATION_ERROR', error.fields.length > 0 ? { fields: error.fields } : {});
  }
  if (error instanceof ResetCreditLimitError) {
    return new ProblemError('CREDIT_LIMIT_EXCEEDED', { fields: ['initialCredit'] });
  }
  return new ProblemError(CODES[error.code], error.code === 'CONFIRMATION_MISMATCH' ? { fields: ['confirmAlias'] } : {});
}

/** Recusas sem eco: só nomes de campos, nunca alias, e-mails, valores, chave ou credenciais. */
@Catch(InvalidResetRequestError, ResetCreditLimitError, WorkspaceResetError)
export class WorkspaceResetProblemFilter implements ExceptionFilter {
  catch(error: ResetProblem, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    sendProblem(http.getRequest<HttpRequest>(), http.getResponse<HttpResponse>(), problemOf(error));
  }
}

/** Reiniciar turma pelo facilitador vinculado (DEV-075): turma nova com o mesmo código; a anterior arquivada. */
@Controller(`api/v1/facilitator/workspaces/:${WORKSPACE_PARAM}`)
@FacilitatorWorkspaceAccess()
@UseFilters(IdentityProblemFilter, WorkspaceResetProblemFilter)
export class WorkspaceResetController {
  constructor(private readonly resets: WorkspaceResetService) {}

  /** 201 com a turma nova e as credenciais temporárias, mostradas só nesta resposta; 200 na repetição, sem elas. */
  @Post('reset')
  async reset(
    @CurrentWorkspace() access: WorkspaceAccess,
    @Body() body: unknown,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<ResetResponse['view']> {
    const result = await this.resets.reset(access, header(request, 'idempotency-key'), body, correlationIdOf(request));
    response.status(result.replayed ? 200 : 201);
    noteOutcome(request, { result: result.replayed ? 'REPLAYED' : 'RESET', operationId: result.view.resetId });
    return result.view;
  }
}
