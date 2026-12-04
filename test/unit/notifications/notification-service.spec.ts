// Serviço de notificações (DEV-059): escopo pelo vínculo, página com cursor, valor a partir de centavos e recusas.
import { describe, expect, it } from 'vitest';
import type { WorkspaceAccess } from '../../../src/identity/domain/workspace-access.js';
import { NotificationNotFoundError, NotificationService, type NotificationStore, type StoredNotification } from '../../../src/notifications/application/notification.service.js';

const access = { workspaceId: '55555555-5555-4555-8555-555555555555', identityId: '66666666-6666-4666-8666-666666666666', role: 'CUSTOMER' } as WorkspaceAccess;
const row = (id: string, minute: number, extra: Partial<StoredNotification> = {}): StoredNotification => ({
  id, type: 'OCCURRENCE_COMPLETED', authorizationId: '11111111-1111-4111-8111-111111111111', occurrenceId: '44444444-4444-4444-8444-444444444444',
  competence: '2027-02', dueDate: '2027-02-05', amountCents: 123_456_789_012n, rejectionReason: null,
  createdAt: new Date(Date.UTC(2027, 1, 5, 10, minute)), readAt: null, ...extra,
});

function service(rows: readonly StoredNotification[], seen: unknown[] = []) {
  const store: NotificationStore = {
    list: (...args) => (seen.push(args), Promise.resolve(rows.slice(0, args[3]))),
    unreadCount: (...args) => (seen.push(args), Promise.resolve(3)),
    markRead: (_ws, _id, notificationId) => Promise.resolve(rows.find((r) => r.id === notificationId) ?? null),
    markAllRead: () => Promise.resolve(2),
  };
  return new NotificationService(store);
}

describe('NotificationService', () => {
  it('página: limite + 1 no store, cursor da última e valor sem perder precisão', async () => {
    const seen: unknown[] = [];
    const rows = [row('a1111111-1111-4111-8111-111111111111', 3), row('b1111111-1111-4111-8111-111111111111', 2), row('c1111111-1111-4111-8111-111111111111', 1)];
    const page = await service(rows, seen).list(access, { limit: '2', unread: 'true' });
    expect(seen[0]).toEqual([access.workspaceId, access.identityId, true, 3, null]);
    expect(page.items.map((i) => i.notificationId)).toEqual(['a1111111-1111-4111-8111-111111111111', 'b1111111-1111-4111-8111-111111111111']);
    expect(page.items[0]).toMatchObject({ amount: '1234567890.12', currency: 'BRL', createdAt: '2027-02-05T10:03:00.000Z', readAt: null });
    expect(page.nextCursor).not.toBeNull();
    expect((await service(rows.slice(0, 2)).list(access, { limit: '2' })).nextCursor).toBeNull();
  });

  it('notificação de autorização: valor e moeda nulos', async () => {
    const [item] = (await service([row('a1111111-1111-4111-8111-111111111111', 1, { type: 'AUTHORIZATION_APPROVED', occurrenceId: null, competence: null, dueDate: null, amountCents: null })]).list(access, {})).items;
    expect(item).toMatchObject({ type: 'AUTHORIZATION_APPROVED', amount: null, currency: null, occurrenceId: null });
  });

  it('contagem e leitura pelo vínculo; inexistente ou malformada: não encontrada', async () => {
    const seen: unknown[] = [];
    expect(await service([], seen).unreadCount(access)).toEqual({ unread: 3 });
    expect(seen[0]).toEqual([access.workspaceId, access.identityId]);
    expect(await service([]).markAllRead(access)).toEqual({ updated: 2 });
    await expect(service([]).markRead(access, 'a1111111-1111-4111-8111-111111111111')).rejects.toBeInstanceOf(NotificationNotFoundError);
    await expect(service([]).markRead(access, 'nao-e-uuid')).rejects.toBeInstanceOf(NotificationNotFoundError);
    expect((await service([row('a1111111-1111-4111-8111-111111111111', 1)]).markRead(access, 'a1111111-1111-4111-8111-111111111111')).notificationId).toBe('a1111111-1111-4111-8111-111111111111');
  });
});
