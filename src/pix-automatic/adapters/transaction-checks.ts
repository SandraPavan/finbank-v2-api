// Conferências comuns às transações do PIX Automático: cliente ou facilitador vinculado e workspace ativos, data
// simulada vigente.
import type { Prisma } from '../../generated/prisma/client.js';
import { IdentityError } from '../../identity/domain/errors.js';
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import { clockWithin } from '../../persistence/clock-locks.js';
import { lockFacilitatorUse } from '../../persistence/facilitator-locks.js';
import { lockWorkspaceUse } from '../../persistence/workspace-locks.js';
import { type BusinessDate, parseBusinessDate } from '../../simulation-clock/domain/business-date.js';

type Tx = Prisma.TransactionClient;

/** Data lida do banco; fora do formato é falha de verificação, nunca uma data adivinhada. */
export function businessDate(raw: string): BusinessDate {
  try {
    return parseBusinessDate(raw);
  } catch {
    throw new IdentityError('ACCESS_CHECK_FAILED');
  }
}

/** Cliente ativo do workspace e workspace ativo, reconferidos na transação. */
export async function customerIn(tx: Tx, access: WorkspaceAccess): Promise<'OK' | 'DENIED' | 'ARCHIVED'> {
  const allowed = await tx.$queryRaw<unknown[]>`
    SELECT 1 AS "ok" FROM "user_identity"
     WHERE "id" = ${access.identityId}::uuid AND "status" = 'ACTIVE' AND "profile" = 'CUSTOMER' AND "workspace_id" = ${access.workspaceId}::uuid`;
  if (allowed.length !== 1) {
    return 'DENIED';
  }
  await lockWorkspaceUse(tx, access.workspaceId);
  const [workspace] = await tx.$queryRaw<{ status: string }[]>`
    SELECT "status"::text AS "status" FROM "workspace" WHERE "id" = ${access.workspaceId}::uuid`;
  return workspace?.status === 'ACTIVE' ? 'OK' : 'ARCHIVED';
}

/** Facilitador ativo vinculado ao workspace e workspace ativo, reconferidos na transação. */
export async function facilitatorIn(tx: Tx, access: WorkspaceAccess): Promise<'OK' | 'DENIED' | 'ARCHIVED'> {
  await lockFacilitatorUse(tx, access.identityId);
  const allowed = await tx.$queryRaw<unknown[]>`
    SELECT 1 AS "ok" FROM "user_identity" f
      JOIN "workspace_membership" m ON m."identity_id" = f."id" AND m."status" = 'ACTIVE'
     WHERE f."id" = ${access.identityId}::uuid AND f."status" = 'ACTIVE' AND f."profile" = 'FACILITATOR'
       AND m."workspace_id" = ${access.workspaceId}::uuid`;
  if (allowed.length !== 1) {
    return 'DENIED';
  }
  await lockWorkspaceUse(tx, access.workspaceId);
  const [workspace] = await tx.$queryRaw<{ status: string }[]>`
    SELECT "status"::text AS "status" FROM "workspace" WHERE "id" = ${access.workspaceId}::uuid`;
  return workspace?.status === 'ACTIVE' ? 'OK' : 'ARCHIVED';
}

/** Data simulada vigente lida na transação, depois da trava do relógio. */
export async function todayIn(tx: Tx, workspaceId: string): Promise<{ date: BusinessDate; revision: number }> {
  const clock = await clockWithin(tx, workspaceId);
  if (clock === null) {
    throw new IdentityError('ACCESS_CHECK_FAILED');
  }
  return { date: businessDate(clock.date), revision: clock.revision };
}
