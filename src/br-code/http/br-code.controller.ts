import { type ArgumentsHost, Body, Catch, Controller, type ExceptionFilter, HttpCode, Inject, Post, Req, UseFilters } from '@nestjs/common';
import { IdentityProblemFilter } from '../../access/http/access-problems.js';
import { CurrentWorkspace, operationContext } from '../../access/http/operation-context.js';
import { DEFECT_SWITCH, type DefectSwitch } from '../../education/application/defect-switch.js';
import { noteOutcome } from '../../http/access-log.js';
import { CustomerAccess } from '../../http/access-policy.js';
import type { HttpRequest, HttpResponse } from '../../http/http-types.js';
import { type ProblemCode, ProblemError, sendProblem } from '../../http/problem.js';
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import { inSpan } from '../../observability/tracing.js';
import {
  BrCodeService,
  BrCodeServiceError,
  type BrCodeServiceErrorCode,
  type GeneratedView,
  InvalidBrCodeRequestError,
  type InterpretedView,
} from '../application/br-code.service.js';
import { BrCodeError, BrCodeKeyNotRepresentableError } from '../domain/br-code.js';

const CODES: Record<BrCodeServiceErrorCode, ProblemCode> = {
  NOT_FOUND: 'RESOURCE_NOT_FOUND',
  KEY_NOT_FOUND: 'PIX_KEY_NOT_FOUND',
  SELF_TRANSFER: 'PIX_SELF_TRANSFER_NOT_ALLOWED',
  ACCOUNT_BLOCKED: 'ACCOUNT_BLOCKED',
  WORKSPACE_ARCHIVED: 'WORKSPACE_ARCHIVED',
};

type BrCodeFailure = BrCodeServiceError | InvalidBrCodeRequestError | BrCodeError | BrCodeKeyNotRepresentableError;

function problemOf(error: BrCodeFailure): ProblemError {
  if (error instanceof InvalidBrCodeRequestError) {
    return new ProblemError('VALIDATION_ERROR', error.fields.length > 0 ? { fields: error.fields } : {});
  }
  if (error instanceof BrCodeError) {
    return new ProblemError(error.code === 'INVALID' ? 'BRCODE_INVALID' : 'BRCODE_UNSUPPORTED');
  }
  if (error instanceof BrCodeKeyNotRepresentableError) {
    return new ProblemError('BRCODE_KEY_NOT_REPRESENTABLE');
  }
  return new ProblemError(CODES[error.code]);
}

function codeOf(error: unknown): string | undefined {
  return error instanceof BrCodeServiceError || error instanceof InvalidBrCodeRequestError || error instanceof BrCodeError || error instanceof BrCodeKeyNotRepresentableError
    ? problemOf(error).code
    : undefined;
}

/** Variante educacional, ativa só pela configuração da turma (catálogo em src/education). */
const RESPONSE_VARIANT = 'd-dcd4090f3d2d86d3';

/** Erros do BR Code sem detalhe: nunca o payload, a chave, o nome ou o valor recebidos. */
@Catch(BrCodeServiceError, InvalidBrCodeRequestError, BrCodeError, BrCodeKeyNotRepresentableError)
export class BrCodeProblemFilter implements ExceptionFilter {
  constructor(@Inject(DEFECT_SWITCH) private readonly defects: DefectSwitch) {}

  async catch(error: BrCodeFailure, host: ArgumentsHost): Promise<void> {
    const http = host.switchToHttp();
    const request = http.getRequest<HttpRequest>();
    const problem = problemOf(error);
    noteOutcome(request, { result: 'REJECTED', code: problem.code });
    const status = problem.code === 'BRCODE_UNSUPPORTED' && (await this.variant(request)) ? 200 : undefined;
    sendProblem(request, http.getResponse<HttpResponse>(), problem, status);
  }

  /** Turma do acesso confirmado; sem acesso ou com falha na consulta, o padrão. */
  private async variant(request: HttpRequest): Promise<boolean> {
    const { workspace } = operationContext(request);
    if (workspace === null) {
      return false;
    }
    try {
      return await this.defects.isActive({ workspaceId: workspace.workspaceId }, 'BR_CODE_INTERPRET', RESPONSE_VARIANT);
    } catch {
      return false;
    }
  }
}

/**
 * BR Code estático do próprio cliente. O cliente e o workspace são os da identidade confirmada pela guarda; a geração
 * usa só chave própria e ativa, e a interpretação resolve a chave do código no mesmo workspace. Nada é gravado.
 */
@Controller('api/v1/pix/br-codes')
@CustomerAccess()
@UseFilters(IdentityProblemFilter, BrCodeProblemFilter)
export class BrCodeController {
  constructor(private readonly brCodes: BrCodeService) {}

  /** Payload Copia e Cola da própria chave, com valor opcional; a imagem QR é feita na interface. */
  @Post('generate')
  @HttpCode(200)
  async generate(@CurrentWorkspace() access: WorkspaceAccess, @Body() body: unknown, @Req() request: HttpRequest): Promise<GeneratedView> {
    const view = await inSpan('brcode.generate', () => this.brCodes.generate(access, body), codeOf);
    noteOutcome(request, { result: 'GENERATED', code: null });
    return view;
  }

  /** Interpretação: valida o código, resolve o destinatário no workspace e devolve a revisão, sem efeito. */
  @Post('interpret')
  @HttpCode(200)
  async interpret(@CurrentWorkspace() access: WorkspaceAccess, @Body() body: unknown, @Req() request: HttpRequest): Promise<InterpretedView> {
    const view = await inSpan('brcode.interpret', () => this.brCodes.interpret(access, body), codeOf);
    noteOutcome(request, { result: 'RESOLVED', code: null });
    return view;
  }
}
