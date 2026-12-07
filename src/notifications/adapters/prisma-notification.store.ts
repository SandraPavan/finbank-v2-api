// Notificações do cliente em PostgreSQL (DEV-059): toda consulta e escrita filtra pelo workspace e pela identidade do
// vínculo validado. A leitura é registrada uma vez pelo banco; repetir não muda nada.
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { IdentityError } from '../../identity/domain/errors.js';
import { inSpan, markOutcome } from '../../observability/tracing.js';
import { databaseErrorCode } from '../../persistence/database-errors.js';
import type { NotificationStore, StoredNotification } from '../application/notification.service.js';
import type { NotificationPosition } from '../domain/delivery.js';
import { NOTIFICATION_TYPES } from '../domain/events.js';

interface NotificationRow {
  id: string;
  type: string;
  authorizationId: string;
  occurrenceId: string | null;
  competence: string | null;
  dueDate: string | null;
  amountCents: bigint | null;
  rejectionReason: string | null;
  createdAt: Date;
  readAt: Date | null;
}

const COLUMNS = Prisma.sql`
  "id"::text AS "id", "type"::text AS "type", "authorization_id"::text AS "authorizationId", "occurrence_id"::text AS "occurrenceId",
  "competence", to_char("due_date", 'YYYY-MM-DD') AS "dueDate", "amount_cents" AS "amountCents", "rejection_reason"::text AS "rejectionReason",
  "created_at" AS "createdAt", "read_at" AS "readAt"`;

function toNotification(row: NotificationRow): StoredNotification {
  const type = NOTIFICATION_TYPES.find((known) => known === row.type);
  if (type === undefined) {
    throw new IdentityError('ACCESS_CHECK_FAILED');
  }
  return { ...row, type };
}

export class PrismaNotificationStore implements NotificationStore {
  constructor(private readonly client: PrismaClient) {}

  list(workspaceId: string, identityId: string, unreadOnly: boolean, limit: number, after: NotificationPosition | null): Promise<readonly StoredNotification[]> {
    const unread = unreadOnly ? Prisma.sql`AND "read_at" IS NULL` : Prisma.empty;
    const position = after === null
      ? Prisma.empty
      : Prisma.sql`AND ("created_at", "id") < (${after.createdAt}::timestamptz, ${after.notificationId}::uuid)`;
    return this.guard(async () => {
      const rows = await this.client.$queryRaw<NotificationRow[]>`
        SELECT ${COLUMNS} FROM "notification"
         WHERE "workspace_id" = ${workspaceId}::uuid AND "identity_id" = ${identityId}::uuid ${unread} ${position}
         ORDER BY "created_at" DESC, "id" DESC
         LIMIT ${limit}`;
      return rows.map(toNotification);
    });
  }

  unreadCount(workspaceId: string, identityId: string): Promise<number> {
    return this.guard(async () => {
      const [row] = await this.client.$queryRaw<{ unread: number }[]>`
        SELECT count(*)::int AS "unread" FROM "notification"
         WHERE "workspace_id" = ${workspaceId}::uuid AND "identity_id" = ${identityId}::uuid AND "read_at" IS NULL`;
      return row?.unread ?? 0;
    });
  }

  markRead(workspaceId: string, identityId: string, notificationId: string): Promise<StoredNotification | null> {
    return inSpan('notification.read', () =>
      this.guard(async () => {
        await this.client.$executeRaw`
          UPDATE "notification" SET "read_at" = clock_timestamp()
           WHERE "id" = ${notificationId}::uuid AND "workspace_id" = ${workspaceId}::uuid AND "identity_id" = ${identityId}::uuid AND "read_at" IS NULL
             AND EXISTS (SELECT 1 FROM "workspace" w WHERE w."id" = ${workspaceId}::uuid AND w."status" = 'ACTIVE')`;
        const [row] = await this.client.$queryRaw<NotificationRow[]>`
          SELECT ${COLUMNS} FROM "notification"
           WHERE "id" = ${notificationId}::uuid AND "workspace_id" = ${workspaceId}::uuid AND "identity_id" = ${identityId}::uuid`;
        markOutcome({ result: row === undefined ? 'NOT_FOUND' : 'READ', workspaceId });
        return row === undefined ? null : toNotification(row);
      }),
    );
  }

  markAllRead(workspaceId: string, identityId: string): Promise<number> {
    return inSpan('notification.read', () =>
      this.guard(async () => {
        const updated = await this.client.$executeRaw`
          UPDATE "notification" SET "read_at" = clock_timestamp()
           WHERE "workspace_id" = ${workspaceId}::uuid AND "identity_id" = ${identityId}::uuid AND "read_at" IS NULL
             AND EXISTS (SELECT 1 FROM "workspace" w WHERE w."id" = ${workspaceId}::uuid AND w."status" = 'ACTIVE')`;
        markOutcome({ result: 'READ', count: updated, workspaceId });
        return updated;
      }),
    );
  }

  /** Falha de banco vira falha de verificação tipada, sem detalhes. */
  private async guard<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof IdentityError) {
        throw error;
      }
      throw new IdentityError('ACCESS_CHECK_FAILED', databaseErrorCode(error));
    }
  }
}
