import { type ArgumentsHost, Body, Catch, Controller, type ExceptionFilter, Get, HttpCode, Param, Post, Query, Req, UseFilters } from '@nestjs/common';
import { IdentityProblemFilter } from '../../access/http/access-problems.js';
import { CurrentWorkspace } from '../../access/http/operation-context.js';
import { noteOutcome } from '../../http/access-log.js';
import { CustomerAccess } from '../../http/access-policy.js';
import type { HttpRequest, HttpResponse } from '../../http/http-types.js';
import { ProblemError, sendProblem } from '../../http/problem.js';
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import { NotificationNotFoundError, type NotificationPage, NotificationService, type NotificationView } from '../application/notification.service.js';
import { InvalidNotificationQueryError } from '../domain/delivery.js';

/** Erros das notificações sem detalhe: consulta inválida 400; inexistente ou de outro cliente 404, sem distinguir. */
@Catch(InvalidNotificationQueryError, NotificationNotFoundError)
export class NotificationProblemFilter implements ExceptionFilter {
  catch(error: InvalidNotificationQueryError | NotificationNotFoundError, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const problem = error instanceof InvalidNotificationQueryError
      ? new ProblemError('VALIDATION_ERROR', error.fields.length > 0 ? { fields: error.fields } : {})
      : new ProblemError('RESOURCE_NOT_FOUND');
    sendProblem(http.getRequest<HttpRequest>(), http.getResponse<HttpResponse>(), problem);
  }
}

function requireEmpty(body: unknown, query: Record<string, unknown>): void {
  if (Object.keys(query).length > 0 || !(body === undefined || (typeof body === 'object' && body !== null && !Array.isArray(body) && Object.keys(body).length === 0))) {
    throw new InvalidNotificationQueryError([]);
  }
}

const NOTIFICATION_PARAM = 'notificationId';

/**
 * Notificações internas do próprio cliente (DEV-059): lista, contagem de não lidas e leitura. Workspace e identidade
 * vêm da identidade confirmada pela guarda; nada aqui movimenta saldo nem muda o fato notificado.
 */
@Controller('api/v1/notifications')
@CustomerAccess()
@UseFilters(IdentityProblemFilter, NotificationProblemFilter)
export class NotificationController {
  constructor(private readonly notifications: NotificationService) {}

  @Get()
  list(@CurrentWorkspace() access: WorkspaceAccess, @Query() query: Record<string, unknown>): Promise<NotificationPage> {
    return this.notifications.list(access, query);
  }

  @Get('unread-count')
  unreadCount(@CurrentWorkspace() access: WorkspaceAccess, @Query() query: Record<string, unknown>): Promise<{ readonly unread: number }> {
    requireEmpty(undefined, query);
    return this.notifications.unreadCount(access);
  }

  /** Marca todas como lidas; repetir devolve zero. */
  @Post('read-all')
  @HttpCode(200)
  async readAll(
    @CurrentWorkspace() access: WorkspaceAccess,
    @Body() body: unknown,
    @Query() query: Record<string, unknown>,
    @Req() request: HttpRequest,
  ): Promise<{ readonly updated: number }> {
    requireEmpty(body, query);
    const result = await this.notifications.markAllRead(access);
    noteOutcome(request, { result: result.updated > 0 ? 'CHANGED' : 'UNCHANGED' });
    return result;
  }

  /** Marca uma notificação como lida; já lida, devolve como está (primeira leitura preservada). */
  @Post(`:${NOTIFICATION_PARAM}/read`)
  @HttpCode(200)
  async read(
    @CurrentWorkspace() access: WorkspaceAccess,
    @Param(NOTIFICATION_PARAM) id: string,
    @Body() body: unknown,
    @Query() query: Record<string, unknown>,
    @Req() request: HttpRequest,
  ): Promise<NotificationView> {
    requireEmpty(body, query);
    const notification = await this.notifications.markRead(access, id);
    noteOutcome(request, { result: 'READ', operationId: notification.notificationId });
    return notification;
  }
}
