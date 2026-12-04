// Gravação de um evento interno (DEV-059) na transação do fato que o produz: se a transação for desfeita, o evento
// também é. Chamado pelos adaptadores dos casos de uso, como a auditoria.
import type { Prisma } from '../../generated/prisma/client.js';
import { EVENT_DEFINITIONS, type EventFacts, outboxEvent } from '../domain/events.js';

type Tx = Prisma.TransactionClient;

/** Nome do evento de aviso prévio, para quem procura ocorrências ainda sem aviso. */
export const UPCOMING_EVENT_TYPE = EVENT_DEFINITIONS.OCCURRENCE_UPCOMING.eventType;

/** Grava o evento do fato. A repetição de um fato já gravado é estado incoerente e falha (unicidade por tipo e agregado). */
export async function insertOutboxEvent(tx: Tx, workspaceId: string, facts: EventFacts, correlationId: string): Promise<void> {
  const event = outboxEvent(facts, correlationId);
  await tx.$executeRaw`
    INSERT INTO "outbox_event" ("workspace_id", "event_type", "event_version", "aggregate_type", "aggregate_id", "correlation_id", "data")
    VALUES (${workspaceId}::uuid, ${event.eventType}, ${event.eventVersion}::int, ${event.aggregateType}, ${event.aggregateId}::uuid, ${event.correlationId}, ${JSON.stringify(event.data)}::jsonb)`;
}

/** Tamanho de cada INSERT em lote: um salto longo do relógio pode observar milhares de fatos de uma vez. */
const BULK_CHUNK = 2_000;

/**
 * Grava em lote fatos que podem ser observados de novo (aviso prévio): cada evento é montado pelo domínio, como em
 * `insertOutboxEvent`, e a repetição de um fato já gravado não grava nada. Devolve quantos gravou.
 */
export async function insertOutboxEventsOnce(tx: Tx, workspaceId: string, facts: readonly EventFacts[], correlationId: string): Promise<number> {
  let inserted = 0;
  for (let start = 0; start < facts.length; start += BULK_CHUNK) {
    const events = facts.slice(start, start + BULK_CHUNK).map((fact) => outboxEvent(fact, correlationId));
    inserted += await tx.$executeRaw`
      INSERT INTO "outbox_event" ("workspace_id", "event_type", "event_version", "aggregate_type", "aggregate_id", "correlation_id", "data")
      SELECT ${workspaceId}::uuid, e."event_type", e."event_version", e."aggregate_type", e."aggregate_id", ${correlationId}, e."data"
        FROM unnest(${events.map((e) => e.eventType)}::text[], ${events.map((e) => e.eventVersion)}::int[], ${events.map((e) => e.aggregateType)}::text[],
                    ${events.map((e) => e.aggregateId)}::uuid[], ${events.map((e) => JSON.stringify(e.data))}::jsonb[])
             AS e("event_type", "event_version", "aggregate_type", "aggregate_id", "data")
      ON CONFLICT ("workspace_id", "event_type", "aggregate_id") DO NOTHING`;
  }
  return inserted;
}
