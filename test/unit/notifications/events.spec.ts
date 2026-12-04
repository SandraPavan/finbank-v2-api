// Catálogo de eventos e destinatários (DEV-059, D62, D64): envelope mínimo, dados só com campos conhecidos e a parte
// afetada por fato.
import { describe, expect, it } from 'vitest';
import { EVENT_DEFINITIONS, NOTIFICATION_TYPES, outboxEvent, plannedNotifications } from '../../../src/notifications/domain/events.js';

const AUTH = '11111111-1111-4111-8111-111111111111';
const PAYER = '22222222-2222-4222-8222-222222222222';
const RECEIVER = '33333333-3333-4333-8333-333333333333';
const OCC = '44444444-4444-4444-8444-444444444444';
const parties = { authorizationId: AUTH, payerIdentityId: PAYER, receiverIdentityId: RECEIVER };
const occurrence = { ...parties, occurrenceId: OCC, competence: '2027-02', dueDate: '2027-02-05', amountCents: 1000n };

describe('outboxEvent', () => {
  it('envelope versionado com agregado e só os campos conhecidos, em texto', () => {
    expect(outboxEvent({ type: 'AUTHORIZATION_REQUESTED', parties: { ...parties, name: 'Fulano' } as never }, 'corr-0000001')).toEqual({
      eventType: 'pix.authorization.requested', eventVersion: 1, aggregateType: 'PIX_AUTOMATIC_AUTHORIZATION', aggregateId: AUTH, correlationId: 'corr-0000001',
      data: { authorizationId: AUTH, payerIdentityId: PAYER, receiverIdentityId: RECEIVER },
    });
    expect(outboxEvent({ type: 'AUTHORIZATION_CANCELLED', parties, actor: 'PAYER' }, 'corr-0000001').data).toEqual({ ...parties, actor: 'PAYER' });
    expect(outboxEvent({ type: 'OCCURRENCE_REJECTED', occurrence, rejectionReason: 'INSUFFICIENT_FUNDS' }, 'corr-0000001')).toMatchObject({
      eventType: 'pix.occurrence.rejected', aggregateType: 'PIX_AUTOMATIC_OCCURRENCE', aggregateId: OCC,
      data: { ...parties, occurrenceId: OCC, competence: '2027-02', dueDate: '2027-02-05', amountCents: '1000', rejectionReason: 'INSUFFICIENT_FUNDS' },
    });
  });

  it('nomes no padrão do baseline 06 §18, um por tipo', () => {
    const names = NOTIFICATION_TYPES.map((t) => EVENT_DEFINITIONS[t].eventType);
    expect(new Set(names).size).toBe(NOTIFICATION_TYPES.length);
    expect(names.every((n) => /^pix\.(authorization|occurrence)\.[a-z]+$/.test(n))).toBe(true);
  });
});

describe('plannedNotifications (D62)', () => {
  const recipients = (type: (typeof NOTIFICATION_TYPES)[number], extra: Record<string, string> = {}) => {
    const facts = type.startsWith('OCCURRENCE_')
      ? { type, occurrence, rejectionReason: 'INSUFFICIENT_FUNDS' }
      : { type, parties, actor: 'RECEIVER' };
    const event = outboxEvent(facts as never, 'corr-0000001');
    return plannedNotifications(event.eventType, event.eventVersion, { ...event.data, ...extra })?.map((n) => n.identityId);
  };

  it.each([
    ['AUTHORIZATION_REQUESTED', [PAYER]],
    ['AUTHORIZATION_APPROVED', [RECEIVER]],
    ['AUTHORIZATION_REJECTED', [RECEIVER]],
    ['AUTHORIZATION_EXPIRED', [RECEIVER]],
    ['OCCURRENCE_UPCOMING', [PAYER]],
    ['OCCURRENCE_COMPLETED', [PAYER, RECEIVER]],
    ['OCCURRENCE_REJECTED', [PAYER, RECEIVER]],
  ] as const)('%s → %j', (type, expected) => {
    expect(recipients(type)).toEqual(expected);
  });

  it('cancelamento vai à outra parte, nunca a quem cancelou', () => {
    expect(recipients('AUTHORIZATION_CANCELLED', { actor: 'RECEIVER' })).toEqual([PAYER]);
    expect(recipients('AUTHORIZATION_CANCELLED', { actor: 'PAYER' })).toEqual([RECEIVER]);
    expect(recipients('AUTHORIZATION_CANCELLED', { actor: 'SYSTEM' })).toBeUndefined();
  });

  it('campos da ocorrência e motivo na notificação; nulos nas de autorização', () => {
    const event = outboxEvent({ type: 'OCCURRENCE_REJECTED', occurrence, rejectionReason: 'PAYER_ACCOUNT_BLOCKED' }, 'corr-0000001');
    expect(plannedNotifications(event.eventType, 1, event.data)?.[0]).toEqual({
      identityId: PAYER, type: 'OCCURRENCE_REJECTED', authorizationId: AUTH, occurrenceId: OCC, competence: '2027-02', dueDate: '2027-02-05', amountCents: 1000n, rejectionReason: 'PAYER_ACCOUNT_BLOCKED',
    });
    const approved = outboxEvent({ type: 'AUTHORIZATION_APPROVED', parties }, 'corr-0000001');
    expect(plannedNotifications(approved.eventType, 1, approved.data)?.[0]).toMatchObject({ occurrenceId: null, competence: null, amountCents: null, rejectionReason: null });
  });

  it('desconhecido, outra versão ou dados inválidos: null (estado incoerente)', () => {
    const event = outboxEvent({ type: 'OCCURRENCE_COMPLETED', occurrence }, 'corr-0000001');
    expect(plannedNotifications('pix.payment.completed', 1, event.data)).toBeNull();
    expect(plannedNotifications(event.eventType, 2, event.data)).toBeNull();
    expect(plannedNotifications(event.eventType, 1, null)).toBeNull();
    expect(plannedNotifications(event.eventType, 1, [])).toBeNull();
    expect(plannedNotifications(event.eventType, 1, { ...event.data, amountCents: '0' })).toBeNull();
    expect(plannedNotifications(event.eventType, 1, { ...event.data, payerIdentityId: RECEIVER })).toBeNull();
    expect(plannedNotifications(event.eventType, 1, { ...event.data, occurrenceId: 'x' })).toBeNull();
    const rejected = outboxEvent({ type: 'OCCURRENCE_REJECTED', occurrence, rejectionReason: 'INSUFFICIENT_FUNDS' }, 'corr-0000001');
    expect(plannedNotifications(rejected.eventType, 1, { ...rejected.data, rejectionReason: undefined })).toBeNull();
  });
});
