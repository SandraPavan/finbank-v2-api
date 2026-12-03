import { type ArgumentsHost, Body, Catch, Controller, type ExceptionFilter, Get, HttpCode, Param, Post, Query, Req, Res, UseFilters } from '@nestjs/common';
import { IdentityProblemFilter } from '../../access/http/access-problems.js';
import { BrCodeError } from '../../br-code/domain/br-code.js';
import { CurrentWorkspace } from '../../access/http/operation-context.js';
import { noteOutcome } from '../../http/access-log.js';
import { CustomerAccess } from '../../http/access-policy.js';
import { type HttpRequest, type HttpResponse, header } from '../../http/http-types.js';
import { correlationIdOf, type ProblemCode, ProblemError, sendProblem } from '../../http/problem.js';
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import { type PaymentView, PixPaymentError, type PixPaymentErrorCode, PixPaymentService, type PreviewView } from '../application/pix-payment.service.js';
import { InvalidPixPaymentRequestError } from '../domain/pix-payment.js';

const CODES: Record<PixPaymentErrorCode, ProblemCode> = {
  NOT_FOUND: 'RESOURCE_NOT_FOUND',
  KEY_NOT_FOUND: 'PIX_KEY_NOT_FOUND',
  SELF_TRANSFER: 'PIX_SELF_TRANSFER_NOT_ALLOWED',
  ACCOUNT_BLOCKED: 'ACCOUNT_BLOCKED',
  ACCESS_LOST: 'RESOURCE_NOT_FOUND',
  WORKSPACE_ARCHIVED: 'WORKSPACE_ARCHIVED',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
};

function problemOf(error: PixPaymentError | InvalidPixPaymentRequestError | BrCodeError): ProblemError {
  if (error instanceof InvalidPixPaymentRequestError) {
    return new ProblemError('VALIDATION_ERROR', error.fields.length > 0 ? { fields: error.fields } : {});
  }
  if (error instanceof BrCodeError) {
    return new ProblemError(error.code === 'INVALID' ? 'BRCODE_INVALID' : 'BRCODE_UNSUPPORTED');
  }
  return new ProblemError(CODES[error.code]);
}

/** Erros do pagamento sem detalhe: nunca a chave, o payload, o valor ou a chave de idempotência recebidos. */
@Catch(PixPaymentError, InvalidPixPaymentRequestError, BrCodeError)
export class PixPaymentProblemFilter implements ExceptionFilter {
  catch(error: PixPaymentError | InvalidPixPaymentRequestError | BrCodeError, host: ArgumentsHost): void {
    const problem = problemOf(error);
    const http = host.switchToHttp();
    sendProblem(http.getRequest<HttpRequest>(), http.getResponse<HttpResponse>(), problem);
  }
}

const PAYMENT_PARAM = 'paymentId';

/**
 * PIX por chave do próprio cliente. O pagador e o workspace são os da identidade confirmada pela guarda;
 * o destinatário vem só da chave ativa do mesmo workspace.
 */
@Controller('api/v1/pix/payments')
@CustomerAccess()
@UseFilters(IdentityProblemFilter, PixPaymentProblemFilter)
export class PixPaymentController {
  constructor(private readonly payments: PixPaymentService) {}

  /** Prévia: resolve o destinatário, sem movimentar saldo nem gravar nada. */
  @Post('preview')
  @HttpCode(200)
  preview(@CurrentWorkspace() access: WorkspaceAccess, @Body() body: unknown): Promise<PreviewView> {
    return this.payments.preview(access, body);
  }

  /**
   * Confirmação por chave ou por BR Code (o payload é interpretado de novo e a chave resolvida de novo): 201 com a
   * intenção gravada (concluída ou recusada), 200 na repetição da mesma chave e conteúdo.
   */
  @Post()
  async confirm(
    @CurrentWorkspace() access: WorkspaceAccess,
    @Body() body: unknown,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<PaymentView> {
    const result = await this.payments.confirm(access, header(request, 'idempotency-key'), body, correlationIdOf(request));
    response.status(result.replayed ? 200 : 201);
    noteOutcome(request, { result: result.payment.status, code: result.payment.rejectionReason, operationId: result.payment.paymentId, modality: result.payment.modality });
    return result.payment;
  }

  /** Histórico do próprio pagador: concluídas e recusadas, com período, status e cursor. */
  @Get()
  history(@CurrentWorkspace() access: WorkspaceAccess, @Query() query: Record<string, unknown>): Promise<{ items: readonly PaymentView[]; nextCursor: string | null }> {
    return this.payments.history(access, query);
  }

  @Get(`:${PAYMENT_PARAM}`)
  find(@CurrentWorkspace() access: WorkspaceAccess, @Param(PAYMENT_PARAM) paymentId: string, @Query() query: Record<string, unknown>): Promise<PaymentView> {
    if (Object.keys(query).length > 0) {
      throw new InvalidPixPaymentRequestError([]);
    }
    return this.payments.find(access, paymentId);
  }
}
