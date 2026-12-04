import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Req, UseFilters } from '@nestjs/common';
import { IdentityProblemFilter } from '../../access/http/access-problems.js';
import { CurrentWorkspace } from '../../access/http/operation-context.js';
import { noteOutcome } from '../../http/access-log.js';
import { CustomerAccess, FacilitatorWorkspaceAccess, WORKSPACE_PARAM } from '../../http/access-policy.js';
import type { HttpRequest } from '../../http/http-types.js';
import { correlationIdOf } from '../../http/problem.js';
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import {
  type FacilitatorOccurrencePage,
  type FacilitatorOccurrenceView,
  type OccurrencePage,
  type OccurrenceView,
  PixAutomaticOccurrenceService,
  type SyncCounts,
} from '../application/pix-automatic-occurrence.service.js';
import { PixAutomaticSchedulerService, type ProcessingStateView } from '../application/pix-automatic-processing.service.js';
import { InvalidAuthorizationRequestError } from '../domain/authorization.js';
import { PixAutomaticProblemFilter } from './pix-automatic-authorization.controller.js';

const AUTHORIZATION_PARAM = 'authorizationId';
const OCCURRENCE_PARAM = 'occurrenceId';

/**
 * Ocorrências de PIX Automático (DEV-055) para as partes da autorização: consulta por recebedor e pagador e ajuste de
 * valor pelo recebedor. Workspace e parte vêm da identidade confirmada pela guarda. Nada aqui movimenta saldo.
 */
@Controller('api/v1/pix/automatic')
@CustomerAccess()
@UseFilters(IdentityProblemFilter, PixAutomaticProblemFilter)
export class PixAutomaticOccurrenceController {
  constructor(private readonly occurrences: PixAutomaticOccurrenceService) {}

  @Get(`authorizations/:${AUTHORIZATION_PARAM}/occurrences`)
  list(@CurrentWorkspace() access: WorkspaceAccess, @Param(AUTHORIZATION_PARAM) id: string, @Query() query: Record<string, unknown>): Promise<OccurrencePage> {
    return this.occurrences.listForParty(access, id, query);
  }

  /** Ajuste do valor de uma competência ainda não processada, até o limite aprovado. */
  @Patch(`occurrences/:${OCCURRENCE_PARAM}/amount`)
  async adjust(
    @CurrentWorkspace() access: WorkspaceAccess,
    @Param(OCCURRENCE_PARAM) id: string,
    @Body() body: unknown,
    @Query() query: Record<string, unknown>,
    @Req() request: HttpRequest,
  ): Promise<OccurrenceView> {
    if (Object.keys(query).length > 0) {
      throw new InvalidAuthorizationRequestError([]);
    }
    const result = await this.occurrences.adjust(access, id, body, correlationIdOf(request));
    noteOutcome(request, { result: result.replayed ? 'REPLAYED' : 'CHANGED', operationId: result.occurrence.occurrenceId });
    return result.occurrence;
  }
}

/** Sem corpo (ou objeto vazio) e sem consulta, nas ações do facilitador. */
function requireEmpty(body: unknown, query: Record<string, unknown>): void {
  if (Object.keys(query).length > 0 || !(body === undefined || (typeof body === 'object' && body !== null && !Array.isArray(body) && Object.keys(body).length === 0))) {
    throw new InvalidAuthorizationRequestError([]);
  }
}

/**
 * Ocorrências do workspace pelo facilitador vinculado (baseline 04 §18): consulta, varredura que gera as competências,
 * atualiza a elegibilidade agora e pede um ciclo imediato ao worker (D50), estado, pausa e retomada do processamento
 * da turma (D49) e, desde a DEV-058, a série técnica de cada ocorrência e a nova série de uma suspensa (D56). Não há rota
 * para processar ou forçar pagamento.
 */
@Controller(`api/v1/facilitator/workspaces/:${WORKSPACE_PARAM}`)
@FacilitatorWorkspaceAccess()
@UseFilters(IdentityProblemFilter, PixAutomaticProblemFilter)
export class FacilitatorPixAutomaticController {
  constructor(
    private readonly occurrences: PixAutomaticOccurrenceService,
    private readonly scheduler: PixAutomaticSchedulerService,
  ) {}

  @Get('pix/automatic/occurrences')
  list(@CurrentWorkspace() access: WorkspaceAccess, @Query() query: Record<string, unknown>): Promise<FacilitatorOccurrencePage> {
    return this.occurrences.listForWorkspace(access, query);
  }

  /**
   * Nova série de tentativas para uma ocorrência suspensa por falha técnica (D56). Não força pagamento: a tentativa
   * seguinte passa por todas as regras e pode pagar, rejeitar, esperar ou falhar de novo.
   */
  @Post(`pix/automatic/occurrences/:${OCCURRENCE_PARAM}/retry`)
  @HttpCode(200)
  async retry(
    @CurrentWorkspace() access: WorkspaceAccess,
    @Param(OCCURRENCE_PARAM) id: string,
    @Body() body: unknown,
    @Query() query: Record<string, unknown>,
    @Req() request: HttpRequest,
  ): Promise<FacilitatorOccurrenceView> {
    requireEmpty(body, query);
    const occurrence = await this.occurrences.retry(access, id, correlationIdOf(request));
    noteOutcome(request, { result: 'CHANGED', operationId: occurrence.occurrenceId });
    return occurrence;
  }

  @Post('scheduler/rescan')
  @HttpCode(200)
  async rescan(@CurrentWorkspace() access: WorkspaceAccess, @Body() body: unknown, @Query() query: Record<string, unknown>, @Req() request: HttpRequest): Promise<SyncCounts> {
    requireEmpty(body, query);
    const counts = await this.occurrences.rescan(access, correlationIdOf(request));
    noteOutcome(request, { result: 'DONE' });
    return counts;
  }

  /** Estado do processamento da turma: pausado, última mudança, último ciclo e reivindicações vigentes. */
  @Get('scheduler')
  state(@CurrentWorkspace() access: WorkspaceAccess, @Query() query: Record<string, unknown>): Promise<ProcessingStateView> {
    if (Object.keys(query).length > 0) {
      throw new InvalidAuthorizationRequestError([]);
    }
    return this.scheduler.state(access);
  }

  /** Pausa da turma: nenhuma reivindicação nova; a tentativa em curso termina. Repetida, não muda nada. */
  @Post('scheduler/pause')
  @HttpCode(200)
  pause(@CurrentWorkspace() access: WorkspaceAccess, @Body() body: unknown, @Query() query: Record<string, unknown>, @Req() request: HttpRequest): Promise<ProcessingStateView> {
    return this.setPaused(access, true, body, query, request);
  }

  /** Retomada da turma: volta a reivindicar no ciclo seguinte. Repetida, não muda nada. */
  @Post('scheduler/resume')
  @HttpCode(200)
  resume(@CurrentWorkspace() access: WorkspaceAccess, @Body() body: unknown, @Query() query: Record<string, unknown>, @Req() request: HttpRequest): Promise<ProcessingStateView> {
    return this.setPaused(access, false, body, query, request);
  }

  private async setPaused(access: WorkspaceAccess, paused: boolean, body: unknown, query: Record<string, unknown>, request: HttpRequest): Promise<ProcessingStateView> {
    requireEmpty(body, query);
    const result = await this.scheduler.setPaused(access, paused, correlationIdOf(request));
    noteOutcome(request, { result: result.replayed ? 'REPLAYED' : 'CHANGED' });
    return result.state;
  }
}
