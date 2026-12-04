// Entrega da outbox pelo worker (DEV-059): pelo menos uma vez, idempotente. A entrega cria notificações no mesmo banco,
// na mesma transação que marca o evento: entregue e notificado são confirmados juntos.
import type { DeliveryPolicy } from '../domain/delivery.js';

export const DELIVERY_OUTCOMES = ['PROCESSED', 'RETRY_WAIT', 'FAILED'] as const;
export type DeliveryOutcome = (typeof DELIVERY_OUTCOMES)[number];

export interface DeliveryReport {
  readonly outcomes: Readonly<Record<DeliveryOutcome, number>>;
}

export interface OutboxDeliveryStore {
  /** Um lote de eventos disponíveis, sem disputar os travados por outro worker. */
  deliverBatch(batch: number, policy: DeliveryPolicy): Promise<DeliveryReport>;
}

export interface DeliveryRequest {
  readonly batch: number;
  readonly policy: DeliveryPolicy;
}

export class OutboxDeliveryService {
  constructor(
    private readonly store: OutboxDeliveryStore,
    private readonly request: DeliveryRequest,
  ) {}

  deliver(): Promise<DeliveryReport> {
    return this.store.deliverBatch(this.request.batch, this.request.policy);
  }
}
