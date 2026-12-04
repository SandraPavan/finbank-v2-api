// Entrega da outbox (DEV-059): espera exponencial só para falha transitória, limite de tentativas e consulta estrita.
import { describe, expect, it } from 'vitest';
import { deliveryStep, encodeNotificationCursor, InvalidNotificationQueryError, parseNotificationListQuery } from '../../../src/notifications/domain/delivery.js';

const POLICY = { attempts: 5, retrySeconds: 30 };

describe('deliveryStep', () => {
  it('transitória espera 30 s, 60 s, 120 s, 240 s e falha na quinta', () => {
    expect([0, 1, 2, 3].map((n) => deliveryStep(POLICY, n, 'CONTENTION'))).toEqual([30, 60, 120, 240].map((delaySeconds) => ({ kind: 'RETRY', delaySeconds })));
    expect(deliveryStep(POLICY, 4, 'TIMEOUT')).toEqual({ kind: 'FAIL' });
  });

  it('espera limitada a 1 h; uma tentativa só: falha direto', () => {
    expect(deliveryStep({ attempts: 20, retrySeconds: 3_600 }, 3, 'DATABASE_UNAVAILABLE')).toEqual({ kind: 'RETRY', delaySeconds: 3_600 });
    expect(deliveryStep({ attempts: 1, retrySeconds: 30 }, 0, 'CONTENTION')).toEqual({ kind: 'FAIL' });
  });

  it('permanente falha na primeira vez', () => {
    for (const failure of ['INCONSISTENT_STATE', 'CONSTRAINT_VIOLATION', 'UNKNOWN'] as const) {
      expect(deliveryStep(POLICY, 0, failure)).toEqual({ kind: 'FAIL' });
    }
  });
});

describe('parseNotificationListQuery', () => {
  const cursor = encodeNotificationCursor({ createdAt: '2027-02-05T10:00:00.000Z', notificationId: '11111111-1111-4111-8111-111111111111' });

  it('padrões e valores válidos', () => {
    expect(parseNotificationListQuery({})).toEqual({ unreadOnly: false, limit: 20, after: null });
    expect(parseNotificationListQuery({ unread: 'true', limit: '100', cursor })).toEqual({
      unreadOnly: true, limit: 100, after: { createdAt: '2027-02-05T10:00:00.000Z', notificationId: '11111111-1111-4111-8111-111111111111' },
    });
  });

  it.each([
    [{ unread: 'false' }, ['unread']], [{ unread: '1' }, ['unread']], [{ limit: '0' }, ['limit']], [{ limit: '101' }, ['limit']],
    [{ limit: ['1', '2'] }, ['limit']], [{ cursor: 'xyz' }, ['cursor']], [{ cursor: Buffer.from('2027|x').toString('base64url') }, ['cursor']],
    [{ other: '1' }, []],
  ])('recusa %j', (query, fields) => {
    let error: unknown;
    try {
      parseNotificationListQuery(query);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(InvalidNotificationQueryError);
    expect((error as InvalidNotificationQueryError).fields).toEqual(fields);
  });
});
