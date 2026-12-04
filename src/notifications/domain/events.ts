// Catálogo de eventos internos do PIX Automático (DEV-059, D64) e destinatários das notificações (D62). O evento é a
// consequência de um fato já confirmado, nunca um comando: seus dados são só identificadores e o mínimo para notificar,
// sem nome, CPF, e-mail, chave PIX ou texto livre.

export const NOTIFICATION_TYPES = [
  'AUTHORIZATION_REQUESTED',
  'AUTHORIZATION_APPROVED',
  'AUTHORIZATION_REJECTED',
  'AUTHORIZATION_CANCELLED',
  'AUTHORIZATION_EXPIRED',
  'OCCURRENCE_UPCOMING',
  'OCCURRENCE_COMPLETED',
  'OCCURRENCE_REJECTED',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export const EVENT_VERSION = 1;

export type AggregateType = 'PIX_AUTOMATIC_AUTHORIZATION' | 'PIX_AUTOMATIC_OCCURRENCE';

interface Definition {
  readonly eventType: string;
  readonly aggregateType: AggregateType;
}

/** Nome do evento por tipo de notificação; a versão vai à parte, no envelope (`eventVersion`). */
export const EVENT_DEFINITIONS: Readonly<Record<NotificationType, Definition>> = {
  AUTHORIZATION_REQUESTED: { eventType: 'pix.authorization.requested', aggregateType: 'PIX_AUTOMATIC_AUTHORIZATION' },
  AUTHORIZATION_APPROVED: { eventType: 'pix.authorization.approved', aggregateType: 'PIX_AUTOMATIC_AUTHORIZATION' },
  AUTHORIZATION_REJECTED: { eventType: 'pix.authorization.rejected', aggregateType: 'PIX_AUTOMATIC_AUTHORIZATION' },
  AUTHORIZATION_CANCELLED: { eventType: 'pix.authorization.cancelled', aggregateType: 'PIX_AUTOMATIC_AUTHORIZATION' },
  AUTHORIZATION_EXPIRED: { eventType: 'pix.authorization.expired', aggregateType: 'PIX_AUTOMATIC_AUTHORIZATION' },
  OCCURRENCE_UPCOMING: { eventType: 'pix.occurrence.upcoming', aggregateType: 'PIX_AUTOMATIC_OCCURRENCE' },
  OCCURRENCE_COMPLETED: { eventType: 'pix.occurrence.completed', aggregateType: 'PIX_AUTOMATIC_OCCURRENCE' },
  OCCURRENCE_REJECTED: { eventType: 'pix.occurrence.rejected', aggregateType: 'PIX_AUTOMATIC_OCCURRENCE' },
};

export type Party = 'PAYER' | 'RECEIVER';

/** Partes da autorização: os destinatários são resolvidos por elas, sem consultar o módulo de origem. */
export interface Parties {
  readonly authorizationId: string;
  readonly payerIdentityId: string;
  readonly receiverIdentityId: string;
}

export interface OccurrenceFacts extends Parties {
  readonly occurrenceId: string;
  readonly competence: string;
  readonly dueDate: string;
  readonly amountCents: bigint;
}

export type EventFacts =
  | { readonly type: 'AUTHORIZATION_REQUESTED' | 'AUTHORIZATION_APPROVED' | 'AUTHORIZATION_REJECTED' | 'AUTHORIZATION_EXPIRED'; readonly parties: Parties }
  | { readonly type: 'AUTHORIZATION_CANCELLED'; readonly parties: Parties; readonly actor: Party }
  | { readonly type: 'OCCURRENCE_UPCOMING' | 'OCCURRENCE_COMPLETED'; readonly occurrence: OccurrenceFacts }
  | { readonly type: 'OCCURRENCE_REJECTED'; readonly occurrence: OccurrenceFacts; readonly rejectionReason: string };

/** Envelope pronto para gravar (§17); `data` só com campos conhecidos, montado campo a campo. */
export interface OutboxEventInput {
  readonly eventType: string;
  readonly eventVersion: number;
  readonly aggregateType: AggregateType;
  readonly aggregateId: string;
  readonly correlationId: string;
  readonly data: Readonly<Record<string, string>>;
}

export function outboxEvent(facts: EventFacts, correlationId: string): OutboxEventInput {
  const definition = EVENT_DEFINITIONS[facts.type];
  const base = (parties: Parties) => ({
    authorizationId: parties.authorizationId,
    payerIdentityId: parties.payerIdentityId,
    receiverIdentityId: parties.receiverIdentityId,
  });
  const occurrence = (o: OccurrenceFacts) => ({
    ...base(o),
    occurrenceId: o.occurrenceId,
    competence: o.competence,
    dueDate: o.dueDate,
    amountCents: o.amountCents.toString(10),
  });
  let data: Record<string, string>;
  let aggregateId: string;
  switch (facts.type) {
    case 'AUTHORIZATION_CANCELLED':
      data = { ...base(facts.parties), actor: facts.actor };
      aggregateId = facts.parties.authorizationId;
      break;
    case 'OCCURRENCE_UPCOMING':
    case 'OCCURRENCE_COMPLETED':
      data = occurrence(facts.occurrence);
      aggregateId = facts.occurrence.occurrenceId;
      break;
    case 'OCCURRENCE_REJECTED':
      data = { ...occurrence(facts.occurrence), rejectionReason: facts.rejectionReason };
      aggregateId = facts.occurrence.occurrenceId;
      break;
    default:
      data = base(facts.parties);
      aggregateId = facts.parties.authorizationId;
  }
  return { eventType: definition.eventType, eventVersion: EVENT_VERSION, aggregateType: definition.aggregateType, aggregateId, correlationId, data };
}

/** Notificação a criar para um destinatário; os campos de ocorrência são nulos nas de autorização. */
export interface PlannedNotification {
  readonly identityId: string;
  readonly type: NotificationType;
  readonly authorizationId: string;
  readonly occurrenceId: string | null;
  readonly competence: string | null;
  readonly dueDate: string | null;
  readonly amountCents: bigint | null;
  readonly rejectionReason: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COMPETENCE = /^[0-9]{4}-(0[1-9]|1[0-2])$/;
const DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const AMOUNT = /^[1-9][0-9]{0,17}$/;
const REASON = /^[A-Z][A-Z_]{0,63}$/;

function text(data: Readonly<Record<string, unknown>>, key: string, pattern: RegExp): string | null {
  const value = data[key];
  return typeof value === 'string' && pattern.test(value) ? value : null;
}

/**
 * Destinatários do evento pela parte afetada (D62): solicitação ao pagador; aprovação, rejeição e expiração ao
 * recebedor; cancelamento à outra parte; aviso prévio ao pagador; resultado do pagamento às duas partes. Evento
 * desconhecido, de versão desconhecida ou com dados inválidos devolve null: estado que não deveria existir.
 */
export function plannedNotifications(eventType: string, eventVersion: number, data: unknown): readonly PlannedNotification[] | null {
  const type = NOTIFICATION_TYPES.find((t) => EVENT_DEFINITIONS[t].eventType === eventType);
  if (type === undefined || eventVersion !== EVENT_VERSION || typeof data !== 'object' || data === null || Array.isArray(data)) {
    return null;
  }
  const fields = data as Readonly<Record<string, unknown>>;
  const authorizationId = text(fields, 'authorizationId', UUID);
  const payer = text(fields, 'payerIdentityId', UUID);
  const receiver = text(fields, 'receiverIdentityId', UUID);
  if (authorizationId === null || payer === null || receiver === null || payer === receiver) {
    return null;
  }
  const occurrenceType = type.startsWith('OCCURRENCE_');
  const occurrenceId = occurrenceType ? text(fields, 'occurrenceId', UUID) : null;
  const competence = occurrenceType ? text(fields, 'competence', COMPETENCE) : null;
  const dueDate = occurrenceType ? text(fields, 'dueDate', DATE) : null;
  const amount = occurrenceType ? text(fields, 'amountCents', AMOUNT) : null;
  if (occurrenceType && (occurrenceId === null || competence === null || dueDate === null || amount === null)) {
    return null;
  }
  const rejectionReason = type === 'OCCURRENCE_REJECTED' ? text(fields, 'rejectionReason', REASON) : null;
  if (type === 'OCCURRENCE_REJECTED' && rejectionReason === null) {
    return null;
  }
  let recipients: readonly string[];
  switch (type) {
    case 'AUTHORIZATION_REQUESTED':
    case 'OCCURRENCE_UPCOMING':
      recipients = [payer];
      break;
    case 'AUTHORIZATION_APPROVED':
    case 'AUTHORIZATION_REJECTED':
    case 'AUTHORIZATION_EXPIRED':
      recipients = [receiver];
      break;
    case 'AUTHORIZATION_CANCELLED': {
      const actor = fields['actor'];
      if (actor !== 'PAYER' && actor !== 'RECEIVER') {
        return null;
      }
      recipients = [actor === 'PAYER' ? receiver : payer];
      break;
    }
    default:
      recipients = [payer, receiver];
  }
  return recipients.map((identityId) => ({
    identityId,
    type,
    authorizationId,
    occurrenceId,
    competence,
    dueDate,
    amountCents: amount === null ? null : BigInt(amount),
    rejectionReason,
  }));
}
