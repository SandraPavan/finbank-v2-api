import { type ArgumentsHost, Body, Catch, Controller, type ExceptionFilter, Get, Param, Post, Req, UseFilters } from '@nestjs/common';
import { IdentityProblemFilter } from '../../access/http/access-problems.js';
import { CurrentSession } from '../../access/http/operation-context.js';
import type { ActiveSession } from '../../authentication/domain/session.js';
import { FacilitatorAccess } from '../../http/access-policy.js';
import type { HttpRequest, HttpResponse } from '../../http/http-types.js';
import { correlationIdOf, type ProblemCode, ProblemError, sendProblem } from '../../http/problem.js';
import {
  type PreparationView,
  type PreparedView,
  type SeedCatalogView,
  WorkspacePreparationError,
  type WorkspacePreparationErrorCode,
  WorkspacePreparationService,
} from '../application/workspace-preparation.service.js';
import { InvalidPreparationError, PreparationCreditLimitError } from '../domain/seed.js';

const CODES: Record<WorkspacePreparationErrorCode, ProblemCode> = {
  ALIAS_TAKEN: 'WORKSPACE_ALIAS_TAKEN',
  ACCESS_LOST: 'ACCESS_DENIED',
  NOT_FOUND: 'RESOURCE_NOT_FOUND',
};

type PreparationProblem = InvalidPreparationError | PreparationCreditLimitError | WorkspacePreparationError;

/** Recusas sem eco: só nomes de campos, nunca alias, e-mails, valores ou credenciais. */
@Catch(InvalidPreparationError, PreparationCreditLimitError, WorkspacePreparationError)
export class WorkspacePreparationProblemFilter implements ExceptionFilter {
  catch(error: PreparationProblem, host: ArgumentsHost): void {
    const problem =
      error instanceof InvalidPreparationError
        ? new ProblemError('VALIDATION_ERROR', error.fields.length > 0 ? { fields: error.fields } : {})
        : error instanceof PreparationCreditLimitError
          ? new ProblemError('CREDIT_LIMIT_EXCEEDED', { fields: ['initialCredit'] })
          : new ProblemError(CODES[error.code]);
    const http = host.switchToHttp();
    sendProblem(http.getRequest<HttpRequest>(), http.getResponse<HttpResponse>(), problem);
  }
}

const PREPARATION_PARAM = 'preparationId';

/** Preparação de turma nova a partir de seed pelo facilitador (DEV-036); sem reset de turma existente. */
@Controller('api/v1/facilitator')
@FacilitatorAccess()
@UseFilters(IdentityProblemFilter, WorkspacePreparationProblemFilter)
export class WorkspacePreparationController {
  constructor(private readonly preparations: WorkspacePreparationService) {}

  @Get('seed-catalog')
  catalog(): SeedCatalogView {
    return this.preparations.catalog();
  }

  /** 201 com o relatório e as credenciais temporárias, mostradas só nesta resposta. */
  @Post('workspace-preparations')
  prepare(@CurrentSession() session: ActiveSession, @Body() body: unknown, @Req() request: HttpRequest): Promise<PreparedView> {
    return this.preparations.prepare(session.identityId, body, correlationIdOf(request));
  }

  @Get(`workspace-preparations/:${PREPARATION_PARAM}`)
  report(@CurrentSession() session: ActiveSession, @Param(PREPARATION_PARAM) preparationId: string): Promise<PreparationView> {
    return this.preparations.report(session.identityId, preparationId);
  }
}
