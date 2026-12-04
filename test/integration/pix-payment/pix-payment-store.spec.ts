// PIX por chave no PostgreSQL real, pelo usuário de execução: resultado, recusas persistidas sem lançamento,
// repetição, restrições do banco, ausência de estado parcial e concorrência.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkspaceAccess } from '../../../src/identity/domain/workspace-access.js';
import { PrismaPixKeyStore } from '../../../src/pix-key/adapters/prisma-pix-key.store.js';
import { PrismaPixPaymentStore } from '../../../src/pix-payment/adapters/prisma-pix-payment.store.js';
import type { ConfirmResult } from '../../../src/pix-payment/application/pix-payment.service.js';
import { type PaymentModality, paymentFingerprint, paymentOperationKey } from '../../../src/pix-payment/domain/pix-payment.js';
import { PrismaReconciliationReader } from '../../../src/reconciliation/adapters/prisma-reconciliation.reader.js';
import { ReconciliationService } from '../../../src/reconciliation/application/reconciliation.service.js';
import { withAuditFailure } from '../administration/support.js';
import { type AuthHarness, authHarness, type Person } from '../authentication/support.js';
import { sqlState } from '../payment-execution/support.js';
import { type Party, paymentKit, type Scenario } from './support.js';

const REPETITIONS = 20;

describe('PIX por chave no PostgreSQL real', () => {
  let h: AuthHarness;
  let store: PrismaPixPaymentStore;
  let kit: ReturnType<typeof paymentKit>;

  const accessOf = (p: Person): WorkspaceAccess => ({ identityId: p.id, workspaceId: p.workspaceId ?? '', role: 'CUSTOMER' });
  const confirm = (s: Scenario, options: { from?: Party; amountCents?: bigint; keyRef?: string; key?: string; idem?: string; keyType?: 'CPF' | 'RANDOM' | 'EMAIL'; modality?: PaymentModality } = {}): Promise<ConfirmResult> => {
    const from = options.from ?? s.payer;
    const idempotencyKey = options.idem ?? `pix-${randomUUID()}`;
    const request = { keyType: options.keyType ?? 'CPF', key: options.key ?? s.key.value, amountCents: options.amountCents ?? 1_000n, keyRef: options.keyRef ?? s.key.id, modality: options.modality ?? 'PIX_KEY' } as const;
    return store.confirm(accessOf(from.person), { request, idempotencyKey, fingerprint: paymentFingerprint(request), operationKey: paymentOperationKey(from.person.id, idempotencyKey) }, 'corr-pix-0001');
  };
  const recorded = (r: ConfirmResult) => {
    if (r.kind !== 'RECORDED') {
      throw new Error(r.kind);
    }
    return r;
  };

  beforeAll(async () => {
    h = await authHarness();
    store = new PrismaPixPaymentStore(h.app.client);
    kit = paymentKit(h);
  });

  afterAll(async () => {
    await h?.close();
  });

  it('concluído: transferência PIX_KEY em dupla entrada, intenção ligada à operação, auditoria e reconciliação', async () => {
    const s = await kit.scenario({ payerBalance: 5_000n, password: null });
    const result = recorded(await confirm(s, { amountCents: 1_507n }));
    expect(result).toMatchObject({ replayed: false, payment: { status: 'COMPLETED', rejectionReason: null, amountCents: 1_507n, keyType: 'CPF' } });
    const row = await h.db.client.pixPayment.findUniqueOrThrow({ where: { id: result.payment.id } });
    const op = await h.db.client.paymentOperation.findUniqueOrThrow({ where: { id: row.operationId ?? '' } });
    expect(op).toMatchObject({ type: 'TRANSFER', modality: 'PIX_KEY', debitAccountId: s.payer.accountId, creditAccountId: s.payee.accountId, amountCents: 1_507n });
    expect([await kit.balance(s.payer.accountId), await kit.balance(s.payee.accountId)]).toEqual([3_493n, 1_507n]);
    expect(await h.db.client.auditRecord.findMany({ where: { resourceId: result.payment.id } })).toMatchObject([{ operation: 'PIX_PAYMENT_CONFIRM', resourceType: 'PIX_PAYMENT', result: 'CHANGED' }]);
    expect(await new ReconciliationService(new PrismaReconciliationReader(h.app.client)).reconcile(s.workspaceId)).toMatchObject({ consistent: true });
  });

  it.each(['PIX_COPY_PASTE', 'PIX_QR_STATIC'] as const)('concluído por BR Code (%s): operação e intenção na modalidade de origem; reconciliação consistente', async (modality) => {
    const s = await kit.scenario({ payerBalance: 5_000n, password: null });
    const result = recorded(await confirm(s, { amountCents: 2_000n, modality }));
    expect(result.payment).toMatchObject({ status: 'COMPLETED', modality });
    const row = await h.db.client.pixPayment.findUniqueOrThrow({ where: { id: result.payment.id }, select: { modality: true, operation: { select: { modality: true, type: true, amountCents: true } } } });
    expect(row).toEqual({ modality, operation: { modality, type: 'TRANSFER', amountCents: 2_000n } });
    expect(await new ReconciliationService(new PrismaReconciliationReader(h.app.client)).reconcile(s.workspaceId)).toMatchObject({ consistent: true });
  });

  describe('recusas persistidas sem lançamento', () => {
    async function rejected(s: Scenario, reason: string, run: () => Promise<ConfirmResult>): Promise<void> {
      const before = { ...(await kit.totals(s.workspaceId)), payer: await kit.balance(s.payer.accountId), payee: await kit.balance(s.payee.accountId) };
      const result = recorded(await run());
      expect(result.payment).toMatchObject({ status: 'REJECTED', rejectionReason: reason });
      const after = await kit.totals(s.workspaceId);
      expect({ operations: after.operations, entries: after.entries }).toEqual({ operations: before.operations, entries: before.entries });
      expect({ payments: after.payments, audits: after.audits }).toEqual({ payments: before.payments + 1, audits: before.audits + 1 });
      expect([await kit.balance(s.payer.accountId), await kit.balance(s.payee.accountId)]).toEqual([before.payer, before.payee]);
      const row = await h.db.client.pixPayment.findUniqueOrThrow({ where: { id: result.payment.id } });
      expect(row.operationId).toBeNull();
      expect(await h.db.client.auditRecord.findFirstOrThrow({ where: { resourceId: row.id } })).toMatchObject({ result: 'UNCHANGED' });
    }

    it('saldo insuficiente: nenhuma operação órfã do núcleo', async () => {
      const s = await kit.scenario({ payerBalance: 999n, password: null });
      await rejected(s, 'INSUFFICIENT_FUNDS', () => confirm(s, { amountCents: 1_000n }));
    });

    it('conta de origem bloqueada / conta de destino bloqueada / identidade do destino desativada', async () => {
      const a = await kit.scenario({ password: null });
      await h.db.client.account.update({ where: { id: a.payer.accountId }, data: { status: 'BLOCKED' } });
      await rejected(a, 'PAYER_ACCOUNT_BLOCKED', () => confirm(a));
      const b = await kit.scenario({ password: null });
      await h.db.client.account.update({ where: { id: b.payee.accountId }, data: { status: 'BLOCKED' } });
      await rejected(b, 'RECIPIENT_UNAVAILABLE', () => confirm(b));
      const c = await kit.scenario({ password: null });
      await h.db.client.userIdentity.update({ where: { id: c.payee.person.id }, data: { status: 'DISABLED' } });
      await rejected(c, 'RECIPIENT_UNAVAILABLE', () => confirm(c));
    });

    it('destinatário mudou (L9): chave excluída, ou excluída e cadastrada de novo por outra conta', async () => {
      const a = await kit.scenario({ password: null });
      await h.db.client.pixKey.update({ where: { id: a.key.id }, data: { status: 'DELETED', deletedAt: new Date() } });
      await rejected(a, 'RECIPIENT_CHANGED', () => confirm(a));
      const b = await kit.scenario({ password: null });
      await h.db.client.pixKey.update({ where: { id: b.key.id }, data: { status: 'DELETED', deletedAt: new Date() } });
      // Mesmo valor, outro registro, agora apontando para a conta do próprio pagador.
      await kit.keyOf(b.payer, 'CPF', b.key.value);
      await rejected(b, 'RECIPIENT_CHANGED', () => confirm(b));
      expect(await h.db.client.pixPayment.findFirstOrThrow({ where: { workspaceId: b.workspaceId } })).toMatchObject({ recipientKeyId: null, reviewedKeyId: b.key.id });
    });

    it('própria chave: SELF_TRANSFER', async () => {
      const s = await kit.scenario({ password: null });
      const own = randomUUID();
      const ownId = await kit.keyOf(s.payer, 'RANDOM', own);
      await rejected(s, 'SELF_TRANSFER', () => confirm(s, { keyType: 'RANDOM', key: own, keyRef: ownId }));
    });
  });

  describe('idempotência por intenção', () => {
    it('repetição devolve o gravado mesmo depois de o saldo mudar; outro conteúdo é conflito; outro pagador é independente', async () => {
      const s = await kit.scenario({ payerBalance: 500n, password: null });
      const first = recorded(await confirm(s, { idem: 'intencao-0001', amountCents: 1_000n }));
      expect(first.payment.rejectionReason).toBe('INSUFFICIENT_FUNDS');
      await kit.fund(s.workspaceId, s.payer.accountId, 10_000n);
      const before = await kit.totals(s.workspaceId);
      const again = recorded(await confirm(s, { idem: 'intencao-0001', amountCents: 1_000n }));
      expect(again).toMatchObject({ replayed: true, payment: { id: first.payment.id, status: 'REJECTED' } });
      expect(await kit.totals(s.workspaceId)).toEqual(before);
      expect((await confirm(s, { idem: 'intencao-0001', amountCents: 2_000n })).kind).toBe('CONFLICT');
      // Outra chave com o mesmo conteúdo é outra intenção (N13).
      expect(recorded(await confirm(s, { idem: 'intencao-0002', amountCents: 1_000n })).payment.status).toBe('COMPLETED');
    });
  });

  describe('restrições do banco', () => {
    it('intenção concluída sem a operação correspondente é recusada; registro imutável', async () => {
      const s = await kit.scenario({ password: null });
      const done = recorded(await confirm(s));
      const other = await kit.scenario({ password: null });
      const otherDone = recorded(await confirm(other));
      const otherOp = (await h.db.client.pixPayment.findUniqueOrThrow({ where: { id: otherDone.payment.id } })).operationId;
      const forged = (operationId: string | null, status: 'COMPLETED' | 'REJECTED', rejectionReason: 'INSUFFICIENT_FUNDS' | null, modality: PaymentModality = 'PIX_KEY') =>
        h.db.client.pixPayment.create({
          data: {
            workspaceId: s.workspaceId, payerIdentityId: s.payer.person.id, payerAccountId: s.payer.accountId, idempotencyKey: `forjada-${randomUUID()}`,
            requestFingerprint: 'b'.repeat(64), keyType: 'CPF', amountCents: 1_000n, reviewedKeyId: s.key.id, recipientKeyId: s.key.id, status, rejectionReason, operationId, modality,
          },
        });
      // Operação de outra turma: o trigger recusa antes da chave estrangeira.
      expect(await sqlState(forged(otherOp, 'COMPLETED', null))).toBe('23514');
      expect(await sqlState(forged(null, 'COMPLETED', null))).toBe('23514');
      expect(await sqlState(forged(null, 'REJECTED', null))).toBe('23514');
      // Modalidade (DEV-049): com a mesma operação, a modalidade certa passa pelo trigger e para no índice único;
      // a errada é recusada pelo trigger.
      const doneOp = (await h.db.client.pixPayment.findUniqueOrThrow({ where: { id: done.payment.id } })).operationId ?? '';
      expect(await sqlState(forged(doneOp, 'COMPLETED', null, 'PIX_KEY'))).toBe('23505');
      expect(await sqlState(forged(doneOp, 'COMPLETED', null, 'PIX_QR_STATIC'))).toBe('23514');
      expect(await sqlState(forged(doneOp, 'COMPLETED', null, 'PIX_COPY_PASTE'))).toBe('23514');
      expect(await sqlState(h.db.client.pixPayment.update({ where: { id: done.payment.id }, data: { amountCents: 1n } }))).toBe('23001');
      expect(await sqlState(h.db.client.pixPayment.delete({ where: { id: done.payment.id } }))).toBe('23001');
      expect(await sqlState(h.app.client.$executeRawUnsafe('UPDATE "pix_payment" SET "status" = "status"'))).toBe('42501');
    });
  });

  describe('falha técnica sem estado parcial', () => {
    it('falha na auditoria: nenhuma intenção, operação ou lançamento; a repetição depois executa uma vez', async () => {
      const s = await kit.scenario({ password: null });
      const before = await kit.totals(s.workspaceId);
      await withAuditFailure(h, 'PIX_PAYMENT_CONFIRM', async () => {
        await expect(confirm(s, { idem: 'depois-da-falha' })).rejects.toThrow();
      });
      expect(await kit.totals(s.workspaceId)).toEqual(before);
      expect(recorded(await confirm(s, { idem: 'depois-da-falha' })).payment.status).toBe('COMPLETED');
      expect((await kit.totals(s.workspaceId)).operations).toBe(before.operations + 1);
    });
  });

  describe('concorrência', () => {
    it(`mesma chave de idempotência, cinco confirmações simultâneas, ${REPETITIONS} vezes: uma execução`, async () => {
      for (let rep = 0; rep < REPETITIONS; rep += 1) {
        const s = await kit.scenario({ password: null });
        const before = await kit.totals(s.workspaceId);
        const results = (await Promise.all(Array.from({ length: 5 }, () => confirm(s, { idem: 'simultanea-01' })))).map(recorded);
        expect(new Set(results.map((r) => r.payment.id)).size, `repetição ${rep}`).toBe(1);
        expect(results.filter((r) => !r.replayed)).toHaveLength(1);
        const after = await kit.totals(s.workspaceId);
        expect({ operations: after.operations - before.operations, payments: after.payments - before.payments }).toEqual({ operations: 1, payments: 1 });
      }
    });

    it(`duas intenções com saldo para uma, ${REPETITIONS} vezes: uma conclui, a outra é recusada; saldo exato`, async () => {
      for (let rep = 0; rep < REPETITIONS; rep += 1) {
        const s = await kit.scenario({ payerBalance: 1_500n, password: null });
        const results = (await Promise.all([confirm(s), confirm(s)])).map(recorded);
        expect(results.map((r) => r.payment.rejectionReason ?? r.payment.status).sort(), `repetição ${rep}`).toEqual(['COMPLETED', 'INSUFFICIENT_FUNDS']);
        expect([await kit.balance(s.payer.accountId), await kit.balance(s.payee.accountId)]).toEqual([500n, 1_000n]);
      }
    });

    it(`transferências cruzadas simultâneas, ${REPETITIONS} vezes: sem impasse, saldos coerentes`, async () => {
      for (let rep = 0; rep < REPETITIONS; rep += 1) {
        const s = await kit.scenario({ payerBalance: 2_000n, password: null });
        await kit.fund(s.workspaceId, s.payee.accountId, 2_000n);
        const back = randomUUID();
        const backId = await kit.keyOf(s.payer, 'RANDOM', back);
        const results = (await Promise.all([
          confirm(s, { amountCents: 700n }),
          confirm(s, { from: s.payee, keyType: 'RANDOM', key: back, keyRef: backId, amountCents: 300n }),
        ])).map(recorded);
        expect(results.map((r) => r.payment.status), `repetição ${rep}`).toEqual(['COMPLETED', 'COMPLETED']);
        expect([await kit.balance(s.payer.accountId), await kit.balance(s.payee.accountId)]).toEqual([1_600n, 2_400n]);
      }
    });

    it(`exclusão da chave junto com a confirmação, ${REPETITIONS} vezes: crédito só se a chave estava ativa no ponto de decisão`, async () => {
      const keys = new PrismaPixKeyStore(h.app.client);
      const outcomes = new Set<string>();
      for (let rep = 0; rep < REPETITIONS; rep += 1) {
        const s = await kit.scenario({ password: null });
        const [payment, removal] = await Promise.all([confirm(s), keys.delete(accessOf(s.payee.person), s.key.id, 'corr-pix-0002')]);
        expect(removal.kind).toBe('DELETED');
        const result = recorded(payment);
        outcomes.add(result.payment.rejectionReason ?? result.payment.status);
        const key = await h.db.client.pixKey.findUniqueOrThrow({ where: { id: s.key.id } });
        const row = await h.db.client.pixPayment.findUniqueOrThrow({ where: { id: result.payment.id } });
        if (result.payment.status === 'COMPLETED') {
          // A exclusão esperou a confirmação: foi registrada depois da intenção.
          expect(key.deletedAt?.getTime() ?? 0, `repetição ${rep}`).toBeGreaterThanOrEqual(row.createdAt.getTime());
          expect(await kit.balance(s.payee.accountId)).toBe(1_000n);
        } else {
          expect(result.payment.rejectionReason).toBe('RECIPIENT_CHANGED');
          expect(await kit.balance(s.payee.accountId)).toBe(0n);
        }
      }
      expect([...outcomes].every((o) => o === 'COMPLETED' || o === 'RECIPIENT_CHANGED')).toBe(true);
    });

    it('exclusão que espera a trava de uma confirmação registra o instante depois da espera', async () => {
      const keys = new PrismaPixKeyStore(h.app.client);
      const s = await kit.scenario({ password: null });
      let released = 0;
      let removal: ReturnType<PrismaPixKeyStore['delete']> | undefined;
      // A transação do teste faz o papel da confirmação: trava a chave como ela (FOR SHARE) e só libera depois que a
      // exclusão estiver de fato esperando por essa trava.
      await h.db.client.$transaction(async (tx) => {
        const [holder] = await tx.$queryRaw<{ xid: string }[]>`SELECT txid_current()::text AS "xid"`;
        const xid = holder?.xid ?? '';
        await tx.$queryRaw`SELECT 1 FROM "pix_key" WHERE "id" = ${s.key.id}::uuid FOR SHARE`;
        removal = keys.delete(accessOf(s.payee.person), s.key.id, 'corr-pix-0003');
        const deadline = Date.now() + 4_000;
        for (;;) {
          const [lock] = await h.db.client.$queryRaw<{ waiting: number }[]>`
            SELECT count(*)::int AS "waiting" FROM pg_locks WHERE "locktype" = 'transactionid' AND NOT "granted" AND "transactionid"::text = ${xid}`;
          if ((lock?.waiting ?? 0) > 0) {
            break;
          }
          if (Date.now() > deadline) {
            throw new Error('a exclusão não chegou a esperar pela trava');
          }
          await new Promise((resolveWait) => setTimeout(resolveWait, 20));
        }
        await new Promise((resolveWait) => setTimeout(resolveWait, 50));
        const [now] = await tx.$queryRaw<{ at: Date }[]>`SELECT clock_timestamp() AS "at"`;
        released = now?.at.getTime() ?? Number.POSITIVE_INFINITY;
      }, { timeout: 10_000 });
      const result = await removal;
      expect(result?.kind).toBe('DELETED');
      const key = await h.db.client.pixKey.findUniqueOrThrow({ where: { id: s.key.id } });
      expect(key.deletedAt?.getTime() ?? 0).toBeGreaterThanOrEqual(released);
    });
  });
});
