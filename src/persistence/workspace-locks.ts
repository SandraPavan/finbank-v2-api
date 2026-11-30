import type { Prisma } from '../generated/prisma/client.js';

const workspaceKey = (id: string): string => `finbank:workspace:${id}`;

/**
 * Uso do workspace (movimentação, alteração do relógio): convive com outros usos e espera o arquivamento,
 * que pedirá a trava exclusiva. Consultiva porque a execução não tem UPDATE no workspace.
 */
export async function lockWorkspaceUse(tx: Pick<Prisma.TransactionClient, '$executeRaw'>, id: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${workspaceKey(id)}, 0))`;
}

/**
 * Congelamento do workspace (bloqueio de integridade, DEV-044): espera as movimentações em curso, que seguram a trava
 * compartilhada, e impede novas até o fim da transação. Depois do commit, toda movimentação vê o bloqueio.
 */
export async function lockWorkspaceExclusive(tx: Pick<Prisma.TransactionClient, '$executeRaw'>, id: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${workspaceKey(id)}, 0))`;
}
