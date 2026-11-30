// Dados fictícios para os testes de chaves PIX: clientes, contas e solicitações aprovadas, preparados pelo dono do banco.
import { randomUUID } from 'node:crypto';
import type { AuthHarness, Person } from '../authentication/support.js';

/** CPF sintético com dígitos verificadores válidos, derivado de um número qualquer. */
export function syntheticCpf(seed: number = Math.floor(Math.random() * 1e9)): string {
  const base = [...String(Math.abs(seed) % 1e9).padStart(9, '1')].map(Number);
  if (base.every((digit) => digit === base[0])) {
    base[8] = ((base[8] ?? 0) + 1) % 10;
  }
  const check = (digits: number[]): number => {
    const sum = digits.reduce((total, digit, i) => total + digit * (digits.length + 1 - i), 0);
    const rest = (sum * 10) % 11;
    return rest === 10 ? 0 : rest;
  };
  const first = check(base);
  return [...base, first, check([...base, first])].join('');
}

/** Celular sintético: DDD 11, nono dígito e oito dígitos. */
export const syntheticMobile = (): string => `119${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;

/** Conta comum do cliente, aberta pelo dono (o cliente de teste nasce sem conta). Devolve o id da conta. */
export async function openAccount(h: AuthHarness, person: Person): Promise<string> {
  const account = await h.db.client.account.create({ data: { workspaceId: person.workspaceId ?? '', kind: 'STANDARD' } });
  await h.db.client.customerAccount.create({ data: { identityId: person.id, workspaceId: person.workspaceId ?? '', accountId: account.id } });
  return account.id;
}

/** Solicitação de abertura aprovada e vinculada ao cliente, com CPF e telefone do cadastro. */
export async function approvedRequest(h: AuthHarness, person: Person, data: { cpf?: string; phone?: string } = {}): Promise<{ cpf: string; phone: string }> {
  const cpf = data.cpf ?? syntheticCpf();
  const phone = data.phone ?? syntheticMobile();
  await h.db.client.onboardingRequest.create({
    data: {
      workspaceId: person.workspaceId ?? '',
      status: 'APPROVED',
      name: 'Pessoa Ficticia de Teste',
      cpf,
      birthDate: new Date('1990-01-01'),
      email: person.email,
      phone,
      passwordHash: `$argon2id$v=19$m=19456,t=2,p=1$${'A'.repeat(22)}$${'A'.repeat(43)}`,
      businessDate: new Date('2026-01-01'),
      clockRevision: 0,
      identityId: person.id,
      decidedAt: new Date(),
    },
  });
  return { cpf, phone };
}

/** Outro cliente no mesmo workspace, sem senha (para os testes do adaptador, que não fazem login). */
export async function neighbour(h: AuthHarness, person: Person): Promise<Person> {
  const email = `vizinho-${randomUUID()}@example.test`;
  const { id } = await h.db.client.userIdentity.create({
    data: { profile: 'CUSTOMER', status: 'ACTIVE', email, workspaceId: person.workspaceId ?? '' },
    select: { id: true },
  });
  return { id, email, workspaceId: person.workspaceId, alias: person.alias };
}
