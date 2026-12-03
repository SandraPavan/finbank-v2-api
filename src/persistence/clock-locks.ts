import type { Prisma } from '../generated/prisma/client.js';
import { CLOCK_TIME_ZONE } from '../simulation-clock/domain/business-date.js';

const clockKey = (id: string): string => `finbank:clock:${id}`;

/**
 * Mudança do relógio simulado (DEV-054): espera as operações que dependem da data vigente e impede novas até o fim da
 * transação. Os efeitos da nova data (ocorrências e expiração de autorizações do PIX Automático) são gravados na
 * mesma transação.
 */
export async function lockClockExclusive(tx: Pick<Prisma.TransactionClient, '$executeRaw'>, workspaceId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${clockKey(workspaceId)}, 0))`;
}

/**
 * Operação que depende da data vigente: convive com as demais e espera uma mudança do relógio em curso. Deve ser
 * pedida antes de travar linhas que a mudança do relógio também altera, para não haver espera circular.
 */
export async function lockClockShared(tx: Pick<Prisma.TransactionClient, '$executeRaw'>, workspaceId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${clockKey(workspaceId)}, 0))`;
}

/** Data simulada vigente (`YYYY-MM-DD`) e revisão, lidas na transação; revisão 0 = data de criação do workspace. */
export async function clockWithin(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, workspaceId: string): Promise<{ date: string; revision: number } | null> {
  const [row] = await tx.$queryRaw<{ date: string; revision: number }[]>`
    SELECT to_char(coalesce(r."business_date", (w."created_at" AT TIME ZONE ${CLOCK_TIME_ZONE})::date), 'YYYY-MM-DD') AS "date",
           coalesce(r."revision", 0) AS "revision"
      FROM "workspace" w
      LEFT JOIN LATERAL (
        SELECT "business_date", "revision" FROM "simulation_clock_revision"
         WHERE "workspace_id" = w."id" ORDER BY "revision" DESC LIMIT 1
      ) r ON true
     WHERE w."id" = ${workspaceId}::uuid`;
  return row ?? null;
}
