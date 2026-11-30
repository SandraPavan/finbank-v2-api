// Suporte dos testes do bloqueio de integridade (somente teste). As divergências não surgem pelos caminhos normais:
// são criadas pelo dono do banco, dentro de uma transação, com os triggers desligados só nela quando preciso.
import { randomUUID } from 'node:crypto';
import type { WorkspaceAccess } from '../../../src/identity/domain/workspace-access.js';
import type { PrismaService } from '../../../src/persistence/prisma.service.js';
import { PrismaIntegrityStore } from '../../../src/reconciliation/adapters/prisma-integrity.store.js';
import { PrismaReconciliationReader } from '../../../src/reconciliation/adapters/prisma-reconciliation.reader.js';
import { IntegrityService } from '../../../src/reconciliation/application/integrity.service.js';
import type { AuthHarness, Person } from '../authentication/support.js';
import { paymentKit, type Scenario } from '../pix-payment/support.js';
import { neighbour, openAccount } from '../pix-key/support.js';

export const JUSTIFICATION = 'Saldo conferido depois da investigação';

/** Serviço como o da linha de comando (dono do esquema) ou o da API (usuário de execução). */
export function integrityOn(prisma: PrismaService): IntegrityService {
  return new IntegrityService(new PrismaReconciliationReader(prisma.client), new PrismaIntegrityStore(prisma.client));
}

export interface Classroom extends Scenario {
  /** Terceira conta da turma, fora das divergências, com saldo. */
  readonly bystander: { readonly person: Person; readonly accountId: string };
  readonly contra: string;
}

export function integrityKit(h: AuthHarness) {
  const kit = paymentKit(h);

  /** Pagador, recebedor (com chave CPF) e uma terceira conta, todos com saldo pelo PaymentExecution. */
  async function classroom(): Promise<Classroom> {
    const s = await kit.scenario({ payerBalance: 10_000n });
    await kit.fund(s.workspaceId, s.payee.accountId, 5_000n);
    const person = await neighbour(h, s.payer.person);
    const accountId = await openAccount(h, person);
    await kit.fund(s.workspaceId, accountId, 5_000n);
    const contra = (await h.db.client.account.findFirstOrThrow({ where: { workspaceId: s.workspaceId, kind: 'CONTRA' } })).id;
    return { ...s, bystander: { person, accountId }, contra };
  }

  /** Escrita indevida no saldo materializado (somente teste), numa transação: os deltas podem se compensar. */
  async function shiftBalances(shifts: readonly (readonly [string, bigint])[]): Promise<void> {
    await h.db.client.$transaction(async (tx) => {
      for (const [accountId, delta] of shifts) {
        await tx.$executeRaw`UPDATE "account" SET "balance_cents" = "balance_cents" + ${delta} WHERE "id" = ${accountId}::uuid`;
      }
    });
  }

  /** Operação sem lançamentos entre duas contas (somente teste): desequilibrada, sem mexer em saldo. */
  async function emptyOperation(workspaceId: string, debit: string, credit: string): Promise<string> {
    return h.db.client.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
      const [row] = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO "payment_operation" ("workspace_id", "operation_key", "fingerprint", "debit_account_id", "credit_account_id", "amount_cents")
        VALUES (${workspaceId}::uuid, ${`vazia-${randomUUID()}`}, ${'e'.repeat(64)}, ${debit}::uuid, ${credit}::uuid, ${5n})
        RETURNING "id"::text AS "id"`;
      return row?.id ?? '';
    });
  }

  /** Facilitador vinculado à turma, como acesso confirmado pela guarda. */
  async function deskOf(workspaceId: string): Promise<{ person: Person; access: WorkspaceAccess }> {
    const person = await h.facilitator();
    await h.db.client.workspaceMembership.create({ data: { workspaceId, identityId: person.id, role: 'FACILITATOR', status: 'ACTIVE' } });
    return { person, access: { identityId: person.id, workspaceId, role: 'FACILITATOR' } };
  }

  async function activeHolds(workspaceId: string) {
    return h.db.client.integrityHold.findMany({ where: { workspaceId, releasedAt: null }, orderBy: [{ scope: 'asc' }, { accountId: 'asc' }] });
  }

  async function financial(workspaceId: string) {
    const accounts = await h.db.client.account.findMany({ where: { workspaceId }, select: { id: true, balanceCents: true }, orderBy: { id: 'asc' } });
    return {
      operations: await h.db.client.paymentOperation.count({ where: { workspaceId } }),
      entries: await h.db.client.ledgerEntry.count({ where: { workspaceId } }),
      balances: accounts.map((a) => `${a.id}:${a.balanceCents}`),
    };
  }

  return { ...kit, classroom, shiftBalances, emptyOperation, deskOf, activeHolds, financial };
}
