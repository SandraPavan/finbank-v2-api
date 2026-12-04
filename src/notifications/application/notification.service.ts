// Notificações do próprio cliente (DEV-059): lista, contagem de não lidas e leitura. Workspace e identidade vêm sempre do
// vínculo validado; a notificação é consequência de um fato persistido, nunca fonte de verdade financeira.
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import { formatAmount } from '../../pix-payment/domain/pix-payment.js';
import {
  encodeNotificationCursor,
  isNotificationId,
  type NotificationPosition,
  parseNotificationListQuery,
} from '../domain/delivery.js';
import type { NotificationType } from '../domain/events.js';

export interface StoredNotification {
  readonly id: string;
  readonly type: NotificationType;
  readonly authorizationId: string;
  readonly occurrenceId: string | null;
  readonly competence: string | null;
  readonly dueDate: string | null;
  readonly amountCents: bigint | null;
  readonly rejectionReason: string | null;
  readonly createdAt: Date;
  readonly readAt: Date | null;
}

export interface NotificationStore {
  list(workspaceId: string, identityId: string, unreadOnly: boolean, limit: number, after: NotificationPosition | null): Promise<readonly StoredNotification[]>;
  unreadCount(workspaceId: string, identityId: string): Promise<number>;
  /** Marca uma notificação do próprio cliente; null se não existir para ele. Já lida: devolve como está. */
  markRead(workspaceId: string, identityId: string, notificationId: string): Promise<StoredNotification | null>;
  markAllRead(workspaceId: string, identityId: string): Promise<number>;
}

export interface NotificationView {
  readonly notificationId: string;
  readonly type: NotificationType;
  readonly authorizationId: string;
  readonly occurrenceId: string | null;
  readonly competence: string | null;
  readonly dueDate: string | null;
  readonly amount: string | null;
  readonly currency: 'BRL' | null;
  readonly rejectionReason: string | null;
  readonly createdAt: string;
  readonly readAt: string | null;
}

export interface NotificationPage {
  readonly items: readonly NotificationView[];
  readonly nextCursor: string | null;
}

export class NotificationNotFoundError extends Error {
  constructor() {
    super('notificação não encontrada');
    this.name = 'NotificationNotFoundError';
  }
}

function view(row: StoredNotification): NotificationView {
  return Object.freeze({
    notificationId: row.id,
    type: row.type,
    authorizationId: row.authorizationId,
    occurrenceId: row.occurrenceId,
    competence: row.competence,
    dueDate: row.dueDate,
    amount: row.amountCents === null ? null : formatAmount(row.amountCents),
    currency: row.amountCents === null ? null : 'BRL',
    rejectionReason: row.rejectionReason,
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt === null ? null : row.readAt.toISOString(),
  });
}

export class NotificationService {
  constructor(private readonly store: NotificationStore) {}

  async list(access: WorkspaceAccess, query: Readonly<Record<string, unknown>>): Promise<NotificationPage> {
    const { unreadOnly, limit, after } = parseNotificationListQuery(query);
    const rows = await this.store.list(access.workspaceId, access.identityId, unreadOnly, limit + 1, after);
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return {
      items: items.map(view),
      nextCursor: rows.length > limit && last !== undefined ? encodeNotificationCursor({ createdAt: last.createdAt.toISOString(), notificationId: last.id }) : null,
    };
  }

  async unreadCount(access: WorkspaceAccess): Promise<{ readonly unread: number }> {
    return { unread: await this.store.unreadCount(access.workspaceId, access.identityId) };
  }

  async markRead(access: WorkspaceAccess, notificationId: string): Promise<NotificationView> {
    if (!isNotificationId(notificationId)) {
      throw new NotificationNotFoundError();
    }
    const row = await this.store.markRead(access.workspaceId, access.identityId, notificationId);
    if (row === null) {
      throw new NotificationNotFoundError();
    }
    return view(row);
  }

  async markAllRead(access: WorkspaceAccess): Promise<{ readonly updated: number }> {
    return { updated: await this.store.markAllRead(access.workspaceId, access.identityId) };
  }
}
