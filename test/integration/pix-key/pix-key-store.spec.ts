// Chaves PIX no PostgreSQL real, pelo usuário de execução: restrições, limite e unicidade sob concorrência,
// idempotência e ausência de estado parcial.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkspaceAccess } from '../../../src/identity/domain/workspace-access.js';
import { databaseErrorCode } from '../../../src/persistence/database-errors.js';
import { PrismaPixKeyStore } from '../../../src/pix-key/adapters/prisma-pix-key.store.js';
import type { CreateInput, CreateResult } from '../../../src/pix-key/application/pix-key.service.js';
import { type PixKeyType, requestFingerprint } from '../../../src/pix-key/domain/pix-key.js';
import { withAuditFailure } from '../administration/support.js';
import { type AuthHarness, authHarness, type Person } from '../authentication/support.js';
import { sqlState } from '../payment-execution/support.js';
import { approvedRequest, neighbour, openAccount, syntheticMobile } from './support.js';

const REPETITIONS = 20;

describe('chaves PIX no PostgreSQL real', () => {
  let h: AuthHarness;
  let store: PrismaPixKeyStore;
  let counter = 0;

  const accessOf = (p: Person): WorkspaceAccess => ({ identityId: p.id, workspaceId: p.workspaceId ?? '', role: 'CUSTOMER' });
  const input = (type: PixKeyType, key = `chave-${(counter += 1)}-${Date.now()}`): CreateInput => ({ type, idempotencyKey: key, fingerprint: requestFingerprint({ type }) });
  const create = (p: Person, type: PixKeyType, key?: string): Promise<CreateResult> => store.create(accessOf(p), input(type, key), 'corr-store-0001');
  const active = (p: Person) => h.db.client.pixKey.count({ where: { identityId: p.id, status: 'ACTIVE' } });

  async function ready(data?: { phone?: string }): Promise<Person> {
    const person = await h.customer({ password: null });
    await openAccount(h, person);
    await approvedRequest(h, person, data);
    return person;
  }

  async function withRandomKeys(person: Person, total: number): Promise<void> {
    for (let i = 0; i < total; i += 1) {
      expect((await create(person, 'RANDOM')).kind).toBe('CREATED');
    }
  }

  beforeAll(async () => {
    h = await authHarness();
    store = new PrismaPixKeyStore(h.app.client);
  });

  afterAll(async () => {
    await h?.close();
  });

  describe('restrições do banco', () => {
    it('REQUESTED nunca é gravado; valor fora do formato do tipo é recusado', async () => {
      const person = await ready();
      const account = (await h.db.client.customerAccount.findUniqueOrThrow({ where: { identityId: person.id } })).accountId;
      const row = (type: 'CPF' | 'PHONE' | 'RANDOM' | 'EMAIL', value: string, status: 'REQUESTED' | 'ACTIVE' = 'ACTIVE') =>
        h.db.client.pixKey.create({
          data: { workspaceId: person.workspaceId ?? '', identityId: person.id, accountId: account, type, value, status, idempotencyKey: `manual-${counter += 1}`, requestFingerprint: 'a'.repeat(64) },
        });
      expect(await sqlState(row('RANDOM', '3f2a6c1e-8b4d-4e2f-9a7c-1d2e3f4a5b6c', 'REQUESTED'))).toBe('23514');
      for (const [type, value] of [['CPF', '123'], ['PHONE', '+551133334444'], ['PHONE', '11987654321'], ['RANDOM', 'nao-uuid'], ['EMAIL', 'Maiuscula@example.test']] as const) {
        expect(await sqlState(row(type, value)), `${type} ${value}`).toBe('23514');
      }
    });

    it('só ACTIVE → DELETED; sem reativação, edição, remoção ou truncamento', async () => {
      const person = await ready();
      const created = await create(person, 'EMAIL');
      if (created.kind !== 'CREATED') {
        throw new Error(created.kind);
      }
      const id = created.key.id;
      expect(await sqlState(h.db.client.pixKey.update({ where: { id }, data: { value: 'outra@example.test' } }))).toBe('23001');
      expect(await sqlState(h.db.client.pixKey.update({ where: { id }, data: { status: 'DELETED' } }))).toBeDefined();
      expect(await sqlState(h.db.client.pixKey.delete({ where: { id } }))).toBe('23001');
      // Truncamento recusado: desde os pagamentos PIX, pela chave estrangeira que referencia a chave (0A000), antes do trigger.
      expect(await sqlState(h.db.client.$executeRawUnsafe('TRUNCATE "pix_key"'))).toBe('0A000');
      expect((await store.delete(accessOf(person), id, 'corr-store-0002')).kind).toBe('DELETED');
      expect(await sqlState(h.db.client.pixKey.update({ where: { id }, data: { status: 'ACTIVE', deletedAt: null } }))).toBe('23001');
      expect(await h.db.client.pixKey.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'DELETED', value: person.email });
    });

    it('o usuário de execução não altera valor, dono nem datas de criação', async () => {
      const person = await ready();
      const created = await create(person, 'RANDOM');
      if (created.kind !== 'CREATED') {
        throw new Error(created.kind);
      }
      for (const column of ['value', 'identity_id', 'created_at']) {
        expect(await sqlState(h.app.client.$executeRawUnsafe(`UPDATE "pix_key" SET "${column}" = "${column}" WHERE "id" = $1::uuid`, created.key.id)), column).toBe('42501');
      }
      expect(await sqlState(h.app.client.$executeRawUnsafe('DELETE FROM "pix_key" WHERE "id" = $1::uuid', created.key.id))).toBe('42501');
    });

    it('o trigger recusa a sexta chave ativa mesmo sem a aplicação, também em inserções simultâneas', async () => {
      for (let rep = 0; rep < 5; rep += 1) {
        const person = await ready();
        await withRandomKeys(person, 4);
        const account = (await h.db.client.customerAccount.findUniqueOrThrow({ where: { identityId: person.id } })).accountId;
        const insert = (n: number) =>
          h.db.client.$executeRaw`
            INSERT INTO "pix_key" ("workspace_id", "identity_id", "account_id", "type", "value", "status", "idempotency_key", "request_fingerprint")
            VALUES (${person.workspaceId}::uuid, ${person.id}::uuid, ${account}::uuid, 'RANDOM', gen_random_uuid()::text, 'ACTIVE', ${`direta-${rep}-${n}`}, ${'b'.repeat(64)})`;
        const outcomes = await Promise.allSettled([insert(1), insert(2)]);
        expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
        const rejected = outcomes.find((o) => o.status === 'rejected');
        expect(databaseErrorCode((rejected as PromiseRejectedResult).reason)).toBe('PK001');
        expect(await active(person)).toBe(5);
      }
    });
  });

  describe('concorrência pela aplicação', () => {
    it(`limite: quatro ativas e dois cadastros simultâneos, ${REPETITIONS} vezes — um vence, o cliente fica com cinco`, async () => {
      for (let rep = 0; rep < REPETITIONS; rep += 1) {
        const person = await ready();
        await withRandomKeys(person, 4);
        const results = await Promise.all([create(person, 'EMAIL'), create(person, 'CPF')]);
        expect(results.map((r) => r.kind).sort(), `repetição ${rep}`).toEqual(['CREATED', 'LIMIT']);
        expect(await active(person)).toBe(5);
      }
    });

    it(`unicidade: dois clientes do workspace pedem o mesmo celular ao mesmo tempo, ${REPETITIONS} vezes — um só vínculo`, async () => {
      for (let rep = 0; rep < REPETITIONS; rep += 1) {
        const phone = syntheticMobile();
        const first = await ready({ phone });
        const second = await neighbour(h, first);
        await openAccount(h, second);
        await approvedRequest(h, second, { phone });
        const results = await Promise.all([create(first, 'PHONE'), create(second, 'PHONE')]);
        expect(results.map((r) => r.kind).sort(), `repetição ${rep}`).toEqual(['CREATED', 'DUPLICATE']);
        expect(await h.db.client.pixKey.count({ where: { workspaceId: first.workspaceId ?? '', value: `+55${phone}`, status: 'ACTIVE' } })).toBe(1);
      }
    });

    it('o mesmo celular em outro workspace é aceito', async () => {
      const phone = syntheticMobile();
      const first = await ready({ phone });
      const other = await ready({ phone });
      expect((await create(first, 'PHONE')).kind).toBe('CREATED');
      expect((await create(other, 'PHONE')).kind).toBe('CREATED');
    });

    it('cinco repetições simultâneas da mesma chave de idempotência: um registro, a mesma chave para todas', async () => {
      const person = await ready();
      const results = await Promise.all(Array.from({ length: 5 }, () => create(person, 'RANDOM', 'mesma-intencao-01')));
      const ids = new Set(results.map((r) => (r.kind === 'CREATED' ? r.key.id : r.kind)));
      expect(ids.size).toBe(1);
      expect(results.filter((r) => r.kind === 'CREATED' && !r.replayed)).toHaveLength(1);
      expect(await h.db.client.pixKey.count({ where: { identityId: person.id } })).toBe(1);
      expect(await h.db.client.auditRecord.count({ where: { actorIdentityId: person.id, operation: 'PIX_KEY_CREATE' } })).toBe(1);
    });
  });

  describe('falha técnica sem estado parcial', () => {
    it('falha na auditoria do cadastro: nenhuma chave nem auditoria', async () => {
      const person = await ready();
      await withAuditFailure(h, 'PIX_KEY_CREATE', async () => {
        await expect(create(person, 'EMAIL')).rejects.toThrow();
      });
      expect(await h.db.client.pixKey.count({ where: { identityId: person.id } })).toBe(0);
      expect(await h.db.client.auditRecord.count({ where: { actorIdentityId: person.id } })).toBe(0);
    });

    it('falha na auditoria da exclusão: a chave continua ativa', async () => {
      const person = await ready();
      const created = await create(person, 'EMAIL');
      if (created.kind !== 'CREATED') {
        throw new Error(created.kind);
      }
      await withAuditFailure(h, 'PIX_KEY_DELETE', async () => {
        await expect(store.delete(accessOf(person), created.key.id, 'corr-store-0003')).rejects.toThrow();
      });
      expect(await h.db.client.pixKey.findUniqueOrThrow({ where: { id: created.key.id } })).toMatchObject({ status: 'ACTIVE', deletedAt: null });
      expect(await h.db.client.auditRecord.count({ where: { actorIdentityId: person.id, operation: 'PIX_KEY_DELETE' } })).toBe(0);
    });
  });

  it('nenhuma escrita em contas, operações ou ledger', async () => {
    const person = await ready();
    const ws = person.workspaceId ?? '';
    const before = {
      operations: await h.db.client.paymentOperation.count({ where: { workspaceId: ws } }),
      entries: await h.db.client.ledgerEntry.count({ where: { workspaceId: ws } }),
      balances: (await h.db.client.account.findMany({ where: { workspaceId: ws }, select: { id: true, balanceCents: true, status: true } })),
    };
    const created = await create(person, 'CPF');
    if (created.kind !== 'CREATED') {
      throw new Error(created.kind);
    }
    await store.delete(accessOf(person), created.key.id, 'corr-store-0004');
    expect({
      operations: await h.db.client.paymentOperation.count({ where: { workspaceId: ws } }),
      entries: await h.db.client.ledgerEntry.count({ where: { workspaceId: ws } }),
      balances: (await h.db.client.account.findMany({ where: { workspaceId: ws }, select: { id: true, balanceCents: true, status: true } })),
    }).toEqual(before);
  });
});
