import { type ArgumentsHost, Catch, Controller, type ExceptionFilter, Get, HttpCode, Param, Post, Query, Req, UseFilters } from '@nestjs/common';
import { IdentityProblemFilter } from '../../access/http/access-problems.js';
import { CurrentWorkspace } from '../../access/http/operation-context.js';
import { noteOutcome } from '../../http/access-log.js';
import { FacilitatorWorkspaceAccess, WORKSPACE_PARAM } from '../../http/access-policy.js';
import type { HttpRequest, HttpResponse } from '../../http/http-types.js';
import { correlationIdOf, type ProblemCode, ProblemError, sendProblem } from '../../http/problem.js';
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import { IntegrityService, type Page, type ReconciliationOutcome } from '../application/integrity.service.js';
import { StoredDivergenceError } from '../domain/integrity-hold.js';
import { type HoldView, IntegrityError, type IntegrityErrorCode, InvalidIntegrityQueryError, type RunView } from '../domain/integrity-view.js';
import { ReconciliationError } from '../domain/errors.js';

/** Inexistente, de outra turma ou sem vínculo: o mesmo 404. Falha de banco: indisponível, sem detalhes. */
const CODES: Record<IntegrityErrorCode, ProblemCode> = {
  INVALID_INPUT: 'VALIDATION_ERROR',
  INVALID_JUSTIFICATION: 'VALIDATION_ERROR',
  WORKSPACE_NOT_FOUND: 'RESOURCE_NOT_FOUND',
  NOT_FOUND: 'RESOURCE_NOT_FOUND',
  ACCESS_LOST: 'RESOURCE_NOT_FOUND',
  HOLD_NOT_FOUND: 'RESOURCE_NOT_FOUND',
  SCOPE_DIVERGENT: 'INTERNAL_ERROR',
  WORKSPACE_ARCHIVED: 'WORKSPACE_ARCHIVED',
  INTEGRITY_FAILED: 'TEMPORARY_UNAVAILABLE',
};

type IntegrityProblem = IntegrityError | InvalidIntegrityQueryError | ReconciliationError | StoredDivergenceError;

function problemOf(error: IntegrityProblem): ProblemError {
  if (error instanceof InvalidIntegrityQueryError) {
    return new ProblemError('VALIDATION_ERROR', error.fields.length > 0 ? { fields: error.fields } : {});
  }
  if (error instanceof IntegrityError) {
    return new ProblemError(CODES[error.code]);
  }
  if (error instanceof ReconciliationError) {
    return new ProblemError(error.code === 'RECONCILIATION_FAILED' ? 'TEMPORARY_UNAVAILABLE' : 'RESOURCE_NOT_FOUND');
  }
  return new ProblemError('INTERNAL_ERROR');
}

/** Erros da reconciliação sem detalhe: nunca valores, contas ou mensagens do banco. */
@Catch(IntegrityError, InvalidIntegrityQueryError, ReconciliationError, StoredDivergenceError)
export class IntegrityProblemFilter implements ExceptionFilter {
  catch(error: IntegrityProblem, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    sendProblem(http.getRequest<HttpRequest>(), http.getResponse<HttpResponse>(), problemOf(error));
  }
}

const RUN_PARAM = 'runId';

/**
 * Reconciliação e investigação da turma pelo facilitador vinculado (DEV-044). Reconciliar pode criar bloqueios de
 * integridade; nenhuma rota libera bloqueio: a liberação é só do operador, pela linha de comando.
 */
@Controller(`api/v1/facilitator/workspaces/:${WORKSPACE_PARAM}`)
@FacilitatorWorkspaceAccess()
@UseFilters(IdentityProblemFilter, IntegrityProblemFilter)
export class IntegrityController {
  constructor(private readonly integrity: IntegrityService) {}

  /** Repetir é seguro: grava nova evidência e não duplica bloqueio ativo. */
  @Post('reconciliations')
  @HttpCode(201)
  async reconcile(@CurrentWorkspace() access: WorkspaceAccess, @Req() request: HttpRequest): Promise<ReconciliationOutcome> {
    const outcome = await this.integrity.reconcileAsFacilitator(access, correlationIdOf(request));
    noteOutcome(request, { result: outcome.run.consistent ? 'CONSISTENT' : 'DIVERGENT', operationId: outcome.run.runId, count: outcome.createdHolds.length });
    return outcome;
  }

  @Get('reconciliations')
  runs(@CurrentWorkspace() access: WorkspaceAccess, @Query() query: Record<string, unknown>): Promise<Page<RunView>> {
    return this.integrity.listRuns(access, query);
  }

  @Get(`reconciliations/:${RUN_PARAM}`)
  run(@CurrentWorkspace() access: WorkspaceAccess, @Param(RUN_PARAM) runId: string): Promise<RunView> {
    return this.integrity.run(access, runId);
  }

  @Get('integrity-holds')
  holds(@CurrentWorkspace() access: WorkspaceAccess, @Query() query: Record<string, unknown>): Promise<Page<HoldView>> {
    return this.integrity.listHolds(access, query);
  }
}
