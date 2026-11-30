// Cenários de PIX por chave preparados pelo dono do banco; dinheiro só pelo PaymentExecution (crédito educacional).
import { randomUUID } from 'node:crypto';
import { PrismaPaymentExecutionStore } from '../../../src/payment-execution/adapters/prisma-payment-execution.store.js';
import { PaymentExecutionService } from '../../../src/payment-execution/application/payment-execution.service.js';
import type { AuthHarness, Person } from '../authentication/support.js';
import { approvedRequest, neighbour, openAccount, syntheticCpf } from '../pix-key/support.js';

export interface Party {
  readonly person: Person;
  readonly accountId: string;
  readonly cpf: string | null;
}

export interface Scenario {
  readonly workspaceId: string;
  readonly payer: Party;
  readonly payee: Party;
  /** Chave CPF ativa do recebedor. */
  readonly key: { readonly id: string; readonly value: string };
}

export function paymentKit(h: AuthHarness) {
  const pe = new PaymentExecutionService(new PrismaPaymentExecutionStore(h.app.client));

  async function fund(workspaceId: string, accountId: string, amountCents: bigint): Promise<void> {
    if (amountCents > 0n) {
      await pe.credit({ workspaceId, operationKey: `fundo-${randomUUID()}`, accountId, amountCents });
    }
  }

  /** Chave ativa gravada pelo dono para o cliente; devolve o identificador do registro. */
  async function keyOf(party: Party, type: 'CPF' | 'EMAIL' | 'RANDOM', value: string): Promise<string> {
    const row = await h.db.client.pixKey.create({
      data: {
        workspaceId: party.person.workspaceId ?? '', identityId: party.person.id, accountId: party.accountId, type, value, status: 'ACTIVE',
        idempotencyKey: `estado-${randomUUID()}`, requestFingerprint: 'a'.repeat(64),
      },
      select: { id: true },
    });
    return row.id;
  }

  /** Pagador (com senha, se `password` não for null) e recebedor na mesma turma; recebedor com chave CPF. */
  async function scenario(options: { payerBalance?: bigint; payeeRegistered?: boolean; password?: string | null } = {}): Promise<Scenario> {
    const payerPerson = await h.customer(options.password === undefined ? {} : { password: options.password });
    const workspaceId = payerPerson.workspaceId ?? '';
    await pe.openAccount(workspaceId, 'CONTRA');
    const payerAccount = await openAccount(h, payerPerson);
    const payerData = await approvedRequest(h, payerPerson);
    const payeePerson = await neighbour(h, payerPerson);
    const payeeAccount = await openAccount(h, payeePerson);
    const payeeCpf = syntheticCpf();
    if (options.payeeRegistered !== false) {
      await approvedRequest(h, payeePerson, { cpf: payeeCpf });
    }
    const payer: Party = { person: payerPerson, accountId: payerAccount, cpf: payerData.cpf };
    const payee: Party = { person: payeePerson, accountId: payeeAccount, cpf: options.payeeRegistered === false ? null : payeeCpf };
    await fund(workspaceId, payerAccount, options.payerBalance ?? 10_000n);
    const value = options.payeeRegistered === false ? randomUUID() : payeeCpf;
    const id = await keyOf(payee, options.payeeRegistered === false ? 'RANDOM' : 'CPF', value);
    return { workspaceId, payer, payee, key: { id, value } };
  }

  async function balance(accountId: string): Promise<bigint> {
    return (await h.db.client.account.findUniqueOrThrow({ where: { id: accountId } })).balanceCents;
  }

  async function totals(workspaceId: string) {
    return {
      operations: await h.db.client.paymentOperation.count({ where: { workspaceId } }),
      entries: await h.db.client.ledgerEntry.count({ where: { workspaceId } }),
      payments: await h.db.client.pixPayment.count({ where: { workspaceId } }),
      audits: await h.db.client.auditRecord.count({ where: { workspaceId, operation: 'PIX_PAYMENT_CONFIRM' } }),
    };
  }

  return { pe, fund, keyOf, scenario, balance, totals };
}
