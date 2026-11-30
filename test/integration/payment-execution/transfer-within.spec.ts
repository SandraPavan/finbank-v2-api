// Transferência na transação de quem chama, em PostgreSQL real: mesma lógica de `execute` e recusa desfeita
// até um ponto de salvamento, sem desfazer o resto da transação.
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { Prisma } from '../../../src/generated/prisma/client.js';
import { transferWithin } from '../../../src/payment-execution/adapters/prisma-payment-execution.store.js';
import { PaymentExecutionError } from '../../../src/payment-execution/domain/errors.js';
import { balanceOf, counts, expectLedgerConsistent, fundedWorkspace, type Harness, harness, opKey } from './support.js';

const TX = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted };

describe('transferência na transação de quem chama', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await harness(inject('databaseUrl'), inject('appDatabaseUrl'));
  });

  afterAll(async () => {
    await h?.close();
  });

  it('executa como `execute`, com modalidade, e repete pela chave sem nova movimentação', async () => {
    const ws = await fundedWorkspace(h, [1_000n, 0n]);
    const [payer = '', payee = ''] = ws.accounts;
    const command = { workspaceId: ws.workspaceId, operationKey: opKey('pix'), debitAccountId: payer, creditAccountId: payee, amountCents: 300n, modality: 'PIX_KEY' };
    const first = await h.app.client.$transaction((tx) => transferWithin(tx, command), TX);
    expect(first).toMatchObject({ type: 'TRANSFER', modality: 'PIX_KEY', amountCents: 300n, replayed: false });
    const again = await h.app.client.$transaction((tx) => transferWithin(tx, command), TX);
    expect(again).toMatchObject({ operationId: first.operationId, replayed: true });
    expect([await balanceOf(h, payer), await balanceOf(h, payee)]).toEqual([700n, 300n]);
    await expectLedgerConsistent(h, ws.workspaceId);
  });

  it('recusa desfeita até o ponto de salvamento: nenhuma operação órfã, e o resto da transação vale', async () => {
    const ws = await fundedWorkspace(h, [100n, 0n]);
    const [payer = '', payee = ''] = ws.accounts;
    const before = await counts(h, ws.workspaceId);
    const key = opKey('pix');
    const outcome = await h.app.client.$transaction(async (tx) => {
      await tx.$executeRaw`SAVEPOINT pix_execution`;
      try {
        await transferWithin(tx, { workspaceId: ws.workspaceId, operationKey: key, debitAccountId: payer, creditAccountId: payee, amountCents: 500n, modality: 'PIX_KEY' });
        return 'executada';
      } catch (error) {
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT pix_execution`;
        // Depois de voltar ao ponto, a transação continua utilizável.
        const [row] = await tx.$queryRaw<{ ok: number }[]>`SELECT 1 AS "ok"`;
        return `${(error as PaymentExecutionError).code}:${row?.ok}`;
      }
    }, TX);
    expect(outcome).toBe('INSUFFICIENT_FUNDS:1');
    expect(await counts(h, ws.workspaceId)).toEqual(before);
    expect(await h.db.client.paymentOperation.count({ where: { workspaceId: ws.workspaceId, operationKey: key } })).toBe(0);
    expect([await balanceOf(h, payer), await balanceOf(h, payee)]).toEqual([100n, 0n]);
  });

  it('conta bloqueada informa o lado, sem valores', async () => {
    const ws = await fundedWorkspace(h, [100n, 0n]);
    const [payer = '', payee = ''] = ws.accounts;
    const attempt = (blocked: string) =>
      h.app.client.$transaction(async (tx) => {
        await h.db.client.account.update({ where: { id: blocked }, data: { status: 'BLOCKED' } });
        try {
          return await transferWithin(tx, { workspaceId: ws.workspaceId, operationKey: opKey('pix'), debitAccountId: payer, creditAccountId: payee, amountCents: 10n, modality: 'PIX_KEY' });
        } finally {
          await h.db.client.account.update({ where: { id: blocked }, data: { status: 'ACTIVE' } });
        }
      }, TX);
    await expect(attempt(payer)).rejects.toMatchObject({ code: 'ACCOUNT_BLOCKED', field: 'debit' });
    await expect(attempt(payee)).rejects.toMatchObject({ code: 'ACCOUNT_BLOCKED', field: 'credit' });
  });
});
