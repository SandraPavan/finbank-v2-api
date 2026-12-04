// Entrega da outbox (DEV-059): próximo passo depois de uma falha e consulta das notificações do cliente.
import { type FailureClass, isTransient } from '../../shared/failure-class.js';

/** Parâmetros por ambiente; cinco tentativas são a referência inicial do baseline 06 §21. */
export interface DeliveryPolicy {
  readonly attempts: number;
  /** Espera depois da primeira falha; dobra a cada falha seguinte, até `MAX_RETRY_SECONDS`. */
  readonly retrySeconds: number;
}

export const MAX_RETRY_SECONDS = 3_600;

export type DeliveryStep = { readonly kind: 'RETRY'; readonly delaySeconds: number } | { readonly kind: 'FAIL' };

/**
 * Falha permanente encerra o evento como FAILED; transitória espera e tenta de novo até o limite de tentativas, contando
 * esta. A espera vem do tempo real do banco, no adaptador.
 */
export function deliveryStep(policy: DeliveryPolicy, failedBefore: number, failure: FailureClass): DeliveryStep {
  const attempt = failedBefore + 1;
  if (!isTransient(failure) || attempt >= policy.attempts) {
    return { kind: 'FAIL' };
  }
  return { kind: 'RETRY', delaySeconds: Math.min(policy.retrySeconds * 2 ** (attempt - 1), MAX_RETRY_SECONDS) };
}

export const NOTIFICATION_DEFAULT_LIMIT = 20;
export const NOTIFICATION_MAX_LIMIT = 100;

/** Posição na lista: do mais recente para o mais antigo, desempate pelo id. */
export interface NotificationPosition {
  readonly createdAt: string;
  readonly notificationId: string;
}

export interface NotificationListQuery {
  readonly unreadOnly: boolean;
  readonly limit: number;
  readonly after: NotificationPosition | null;
}

export class InvalidNotificationQueryError extends Error {
  constructor(readonly fields: readonly string[]) {
    super('consulta de notificações inválida');
    this.name = 'InvalidNotificationQueryError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INSTANT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;

export function isNotificationId(value: string): boolean {
  return UUID.test(value);
}

export function encodeNotificationCursor(position: NotificationPosition): string {
  return Buffer.from(`${position.createdAt}|${position.notificationId}`, 'utf8').toString('base64url');
}

function decodeNotificationCursor(raw: string): NotificationPosition | null {
  const [createdAt, id, ...rest] = Buffer.from(raw, 'base64url').toString('utf8').split('|');
  if (rest.length > 0 || createdAt === undefined || id === undefined || !INSTANT.test(createdAt) || !UUID.test(id) || Number.isNaN(Date.parse(createdAt))) {
    return null;
  }
  return { createdAt, notificationId: id };
}

/** `unread=true`, `limit` (1 a 100) e `cursor`, opcionais e estritos; outro parâmetro ou valor é 400. */
export function parseNotificationListQuery(query: Readonly<Record<string, unknown>>): NotificationListQuery {
  if (Object.keys(query).some((key) => !['cursor', 'limit', 'unread'].includes(key))) {
    throw new InvalidNotificationQueryError([]);
  }
  const wrong: string[] = [];
  const rawUnread = query['unread'];
  if (rawUnread !== undefined && rawUnread !== 'true') {
    wrong.push('unread');
  }
  const rawLimit = query['limit'];
  const limit = rawLimit === undefined ? NOTIFICATION_DEFAULT_LIMIT : typeof rawLimit === 'string' && /^[1-9][0-9]{0,2}$/.test(rawLimit) ? Number(rawLimit) : 0;
  if (limit < 1 || limit > NOTIFICATION_MAX_LIMIT) {
    wrong.push('limit');
  }
  const rawCursor = query['cursor'];
  const after = rawCursor === undefined ? null : typeof rawCursor === 'string' && rawCursor.length <= 200 ? decodeNotificationCursor(rawCursor) : null;
  if (rawCursor !== undefined && after === null) {
    wrong.push('cursor');
  }
  if (wrong.length > 0) {
    throw new InvalidNotificationQueryError(wrong.sort());
  }
  return { unreadOnly: rawUnread === 'true', limit, after };
}
