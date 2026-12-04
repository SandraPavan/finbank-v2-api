// Totais das filas do worker para as métricas (DEV-063): só leitura, somados em todas as turmas (nunca por turma, para
// não virar dimensão de alta cardinalidade). Lido pelo worker a cada ciclo agendado, só com as métricas ligadas.
import type { PrismaClient } from '../../generated/prisma/client.js';
import type { BacklogQueue } from '../../observability/metrics.js';

export class PrismaWorkerBacklogReader {
  constructor(private readonly client: PrismaClient) {}

  async read(): Promise<Record<BacklogQueue, number>> {
    const [row] = await this.client.$queryRaw<{ due: number; suspended: number; pending: number; retry: number }[]>`
      SELECT
        (SELECT count(*) FROM "pix_automatic_occurrence" o
          WHERE o."status" = 'DUE'
            AND NOT EXISTS (SELECT 1 FROM "pix_automatic_retry" r WHERE r."occurrence_id" = o."id" AND r."suspended_at" IS NOT NULL))::int AS "due",
        (SELECT count(*) FROM "pix_automatic_occurrence" o
           JOIN "pix_automatic_retry" r ON r."occurrence_id" = o."id" AND r."workspace_id" = o."workspace_id"
          WHERE o."status" = 'DUE' AND r."suspended_at" IS NOT NULL)::int AS "suspended",
        (SELECT count(*) FROM "outbox_event" WHERE "status" = 'PENDING')::int AS "pending",
        (SELECT count(*) FROM "outbox_event" WHERE "status" = 'RETRY_WAIT')::int AS "retry"`;
    return {
      OCCURRENCE_DUE: row?.due ?? 0,
      OCCURRENCE_SUSPENDED: row?.suspended ?? 0,
      OUTBOX_PENDING: row?.pending ?? 0,
      OUTBOX_RETRY: row?.retry ?? 0,
    };
  }
}
