// Cenários da autorização de PIX Automático, preparados pelo dono do banco: recebedor e pagador com senha, conta, cadastro
// aprovado e chave CPF ativa do pagador. Nenhum dinheiro: a autorização não movimenta saldo; o crédito educacional pela
// rota do facilitador (PaymentExecution) prepara o saldo para a execução recorrente (DEV-057).
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { expect } from 'vitest';
import { Argon2PasswordHasher } from '../../../src/authentication/adapters/argon2-password-hasher.js';
import { Browser, type Reply } from '../authentication/http-support.js';
import { type AuthHarness, PASSWORD, type Person } from '../authentication/support.js';
import { approvedRequest, neighbour, openAccount, syntheticCpf } from '../pix-key/support.js';

export interface Party {
  readonly person: Person;
  readonly accountId: string;
  readonly cpf: string;
}

export interface Scenario {
  readonly workspaceId: string;
  readonly receiver: Party;
  readonly payer: Party;
  /** Chave CPF ativa do pagador. */
  readonly payerKey: { readonly id: string; readonly value: string };
}

export const formattedCpf = (cpf: string): string => cpf.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');

export function problem(reply: Reply, status: number, code: string): void {
  expect({ status: reply.status, code: reply.body['code'] }).toEqual({ status, code });
}

export function authorizationKit(h: AuthHarness, server: () => { app: NestExpressApplication; url: string }) {
  const hasher = new Argon2PasswordHasher();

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

  /** Cliente da mesma turma, com senha, conta e cadastro aprovado. */
  async function customerBeside(person: Person): Promise<Party> {
    const other = await neighbour(h, person);
    await h.db.client.passwordCredential.create({ data: { identityId: other.id, hash: await hasher.hash(PASSWORD) } });
    const accountId = await openAccount(h, other);
    const cpf = syntheticCpf();
    await approvedRequest(h, other, { cpf });
    return { person: other, accountId, cpf };
  }

  async function scenario(): Promise<Scenario> {
    const receiverPerson = await h.customer();
    const workspaceId = receiverPerson.workspaceId ?? '';
    const receiverAccount = await openAccount(h, receiverPerson);
    const receiverData = await approvedRequest(h, receiverPerson);
    const receiver: Party = { person: receiverPerson, accountId: receiverAccount, cpf: receiverData.cpf };
    const payer = await customerBeside(receiverPerson);
    const id = await keyOf(payer, 'CPF', payer.cpf);
    return { workspaceId, receiver, payer, payerKey: { id, value: payer.cpf } };
  }

  async function signedIn(person: Person): Promise<Browser> {
    const browser = new Browser(server().url);
    expect((await browser.login(person, PASSWORD)).status).toBe(200);
    return browser;
  }

  async function facilitatorOf(workspaceId: string): Promise<Browser> {
    const facilitator = await h.facilitator();
    await h.db.client.workspaceMembership.create({ data: { workspaceId, identityId: facilitator.id, role: 'FACILITATOR', status: 'ACTIVE' } });
    return signedIn(facilitator);
  }

  /** Muda o relógio da turma pela rota do facilitador (mesma transação que expira as autorizações). */
  async function setClock(desk: Browser, workspaceId: string, date: string): Promise<Reply> {
    const current = await desk.api('GET', `/facilitator/workspaces/${workspaceId}/clock`);
    return desk.api('PATCH', `/facilitator/workspaces/${workspaceId}/clock`, { baseRevision: current.body['revision'], date });
  }

  /** Crédito educacional pela rota do facilitador, com chave nova. */
  async function credit(desk: Browser, workspaceId: string, party: Party, amount: string): Promise<void> {
    const reply = await desk.api('POST', `/facilitator/workspaces/${workspaceId}/customers/${party.person.id}/account/educational-credits`, { amount, justification: 'Saldo inicial da atividade' }, { 'idempotency-key': `credito-${randomUUID()}` });
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
  }

  /** Movimentação financeira e saldos do workspace: a autorização nunca os altera. */
  async function money(workspaceId: string) {
    return {
      operations: await h.db.client.paymentOperation.count({ where: { workspaceId } }),
      entries: await h.db.client.ledgerEntry.count({ where: { workspaceId } }),
      balances: (await h.db.client.account.findMany({ where: { workspaceId }, select: { id: true, balanceCents: true }, orderBy: { id: 'asc' } }))
        .map((a) => `${a.id}:${a.balanceCents.toString()}`),
    };
  }

  async function audits(workspaceId: string, operation?: string) {
    return h.db.client.auditRecord.findMany({
      where: { workspaceId, ...(operation === undefined ? { operation: { startsWith: 'PIX_AUTOMATIC_' } } : { operation }) },
      orderBy: { occurredAt: 'asc' },
    });
  }

  return { keyOf, customerBeside, scenario, signedIn, facilitatorOf, setClock, credit, money, audits };
}
