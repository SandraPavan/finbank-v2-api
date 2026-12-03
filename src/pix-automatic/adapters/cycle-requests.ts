// Pedido de ciclo imediato do worker (D50), gravado na transação de quem pede e consumido uma vez pelo worker.
import type { Prisma } from '../../generated/prisma/client.js';

/** Na transação da varredura e com a correlação dela; o worker processa a turma sem esperar o intervalo. */
export async function requestCycleWithin(tx: Prisma.TransactionClient, workspaceId: string, correlationId: string): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO "pix_automatic_cycle_request" ("workspace_id", "correlation_id") VALUES (${workspaceId}::uuid, ${correlationId})`;
}
