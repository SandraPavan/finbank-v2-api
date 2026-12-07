// Reconciliação que bloqueia (DEV-044) em PostgreSQL real: alcance D18, recusa no PaymentExecution, idempotência,
// liberação D17, imutabilidade, privilégios e concorrência. Serviços reais; dono do banco só para preparar e inspecionar.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaPaymentExecutionStore } from '../../../src/payment-execution/adapters/prisma-payment-execution.store.js';
import { PaymentExecutionService } from '../../../src/payment-execution/application/payment-execution.service.js';
import { PaymentExecutionError } from '../../../src/payment-execution/domain/errors.js';
import type { IntegrityService } from '../../../src/reconciliation/application/integrity.service.js';
import { IntegrityError } from '../../../src/reconciliation/domain/integrity-view.js';
import { type AuthHarness, authHarness } from '../authentication/support.js';
import { settle, sqlState } from '../payment-execution/support.js';
import { type Classroom, integrityKit, integrityOn, JUSTIFICATION } from './support.js';

describe('bloqueio por divergência (PostgreSQL real)', () => {
  let h: AuthHarness;
  let kit: ReturnType<typeof integrityKit>;
  let operator: IntegrityService;
  let api: IntegrityService;
  let pe: PaymentExecutionService;

  beforeAll(async () => {
    h = await authHarness();
    kit = integrityKit(h);
    operator = integrityOn(h.db);
    api = integrityOn(h.app);
    pe = new PaymentExecutionService(new PrismaPaymentExecutionStore(h.app.client));
  });

  afterAll(async () => {
    await h?.close();
  });

  const key = (prefix = 'op') => `${prefix}-${randomUUID()}`;
  const transfer = (c: Classroom, debit: string, credit: string, amountCents = 100n) =>
    pe.execute({ workspaceId: c.workspaceId, operationKey: key(), debitAccountId: debit, creditAccountId: credit, amountCents });
  const credit = (c: Classroom, accountId: string, amountCents = 100n) => pe.credit({ workspaceId: c.workspaceId, operationKey: key('credito'), accountId, amountCents });

  async function refused(promise: Promise<unknown>): Promise<PaymentExecutionError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(PaymentExecutionError);
      return error as PaymentExecutionError;
    }
    throw new Error('esperava recusa');
  }

  async function integrityFailure(promise: Promise<unknown>): Promise<IntegrityError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(IntegrityError);
      return error as IntegrityError;
    }
    throw new Error('esperava recusa');
  }

  const audits = (workspaceId: string) =>
    h.db.client.auditRecord.findMany({ where: { workspaceId, operation: { in: ['RECONCILIATION_RUN', 'INTEGRITY_HOLD_CREATE', 'INTEGRITY_HOLD_RELEASE'] } }, orderBy: { occurredAt: 'asc' } });

  describe('AC-01 — turma consistente', () => {
    it('operador e facilitador vinculado reconciliam: evidência registrada, nenhum bloqueio, nada corrigido', async () => {
      const c = await kit.classroom();
      const desk = await kit.deskOf(c.workspaceId);
      const before = await kit.financial(c.workspaceId);
      const byOperator = await operator.reconcileAsOperator(c.payer.person.alias, `c-${randomUUID()}`);
      const byDesk = await api.reconcileAsFacilitator(desk.access, `c-${randomUUID()}`);
      for (const [outcome, triggeredBy] of [[byOperator, 'OPERATOR'], [byDesk, 'FACILITATOR']] as const) {
        expect(outcome.run).toMatchObject({ workspaceId: c.workspaceId, purpose: 'CHECK', triggeredBy, consistent: true, accountCount: 4, divergences: [] });
        expect(outcome.createdHolds).toEqual([]);
      }
      const runs = await h.db.client.reconciliationRun.findMany({ where: { workspaceId: c.workspaceId }, orderBy: { createdAt: 'asc' } });
      expect(runs.map((r) => [r.actorType, r.actorIdentityId, r.consistent])).toEqual([['OPERATOR', null, true], ['IDENTITY', desk.person.id, true]]);
      expect(await kit.activeHolds(c.workspaceId)).toEqual([]);
      expect(await kit.financial(c.workspaceId)).toEqual(before);
      expect((await audits(c.workspaceId)).map((a) => [a.operation, a.actorType])).toEqual([['RECONCILIATION_RUN', 'OPERATOR'], ['RECONCILIATION_RUN', 'IDENTITY']]);
    });

    it('turma inexistente e código malformado são recusados sem gravar', async () => {
      expect((await integrityFailure(operator.reconcileAsOperator(`t-${randomUUID()}`, 'corr-dev044-nenhum'))).code).toBe('WORKSPACE_NOT_FOUND');
      await expect(operator.reconcileAsOperator('NAO VALE', 'corr-dev044-nenhum')).rejects.toMatchObject({ code: 'INVALID_ALIAS' });
    });

    it('facilitador sem vínculo ativo é recusado na transação de escrita, sem evidência', async () => {
      const c = await kit.classroom();
      const desk = await kit.deskOf(c.workspaceId);
      await h.db.client.workspaceMembership.updateMany({ where: { workspaceId: c.workspaceId, identityId: desk.person.id }, data: { status: 'REVOKED' } });
      expect((await integrityFailure(api.reconcileAsFacilitator(desk.access, 'corr-dev044-perdido'))).code).toBe('ACCESS_LOST');
      expect(await h.db.client.reconciliationRun.count({ where: { workspaceId: c.workspaceId } })).toBe(0);
    });
  });

  describe('AC-02 a AC-04 — alcance (D18)', () => {
    it('AC-02: saldos diferentes do ledger bloqueiam aquelas contas; as outras continuam movimentando', async () => {
      const c = await kit.classroom();
      // Ajustes que se compensam: o total segue zero, então a turma não congela.
      await kit.shiftBalances([[c.payer.accountId, 7n], [c.payee.accountId, -7n]]);
      const outcome = await operator.reconcileAsOperator(c.payer.person.alias, 'corr-dev044-ac02');
      expect(outcome.run.divergences.map((d) => d.type)).toEqual(['BALANCE_MISMATCH', 'BALANCE_MISMATCH']);
      const mismatch = outcome.run.divergences.find((d) => d.type === 'BALANCE_MISMATCH' && d.accountId === c.payer.accountId);
      expect(mismatch).toEqual({ type: 'BALANCE_MISMATCH', accountId: c.payer.accountId, customerId: c.payer.person.id, recorded: '100.07', ledger: '100.00', difference: '0.07' });
      expect(outcome.createdHolds.map((hold) => [hold.scope, hold.accountId, hold.reason]).sort()).toEqual(
        [['ACCOUNT', c.payer.accountId, 'BALANCE_MISMATCH'], ['ACCOUNT', c.payee.accountId, 'BALANCE_MISMATCH']].sort(),
      );
      expect((await refused(transfer(c, c.payer.accountId, c.bystander.accountId))).code).toBe('INTEGRITY_HOLD');
      expect((await refused(transfer(c, c.bystander.accountId, c.payee.accountId))).field).toBe('credit');
      await expect(credit(c, c.bystander.accountId)).resolves.toMatchObject({ replayed: false });
    });

    it('AC-03: operação desequilibrada bloqueia as contas da operação, sem congelar a turma', async () => {
      const c = await kit.classroom();
      const operationId = await kit.emptyOperation(c.workspaceId, c.payer.accountId, c.payee.accountId);
      const outcome = await operator.reconcileAsOperator(c.payer.person.alias, 'corr-dev044-ac03');
      expect(outcome.run.divergences).toEqual([
        {
          type: 'UNBALANCED_OPERATION', operationId, entryCount: 0, sum: '0.00',
          accounts: [c.payer.accountId, c.payee.accountId].sort().map((accountId) => ({ accountId, customerId: accountId === c.payer.accountId ? c.payer.person.id : c.payee.person.id })),
        },
      ]);
      expect(outcome.createdHolds.map((hold) => [hold.scope, hold.accountId, hold.reason]).sort()).toEqual(
        [['ACCOUNT', c.payer.accountId, 'UNBALANCED_OPERATION'], ['ACCOUNT', c.payee.accountId, 'UNBALANCED_OPERATION']].sort(),
      );
      expect((await refused(credit(c, c.payee.accountId))).code).toBe('INTEGRITY_HOLD');
      await expect(credit(c, c.bystander.accountId)).resolves.toMatchObject({ replayed: false });
    });

    it('AC-04: total da turma diferente de zero congela a turma inteira, inclusive contas sem divergência', async () => {
      const c = await kit.classroom();
      await kit.shiftBalances([[c.payee.accountId, 7n]]);
      const outcome = await operator.reconcileAsOperator(c.payer.person.alias, 'corr-dev044-ac04');
      expect(outcome.run.divergences.map((d) => d.type)).toEqual(['BALANCE_MISMATCH', 'WORKSPACE_TOTAL_NONZERO']);
      expect(outcome.run.divergences[1]).toEqual({ type: 'WORKSPACE_TOTAL_NONZERO', total: '0.07' });
      expect(outcome.createdHolds.map((hold) => [hold.scope, hold.accountId, hold.reason])).toEqual([
        ['ACCOUNT', c.payee.accountId, 'BALANCE_MISMATCH'],
        ['WORKSPACE', null, 'WORKSPACE_TOTAL_NONZERO'],
      ]);
      const frozen = await refused(credit(c, c.bystander.accountId));
      expect([frozen.code, frozen.field]).toEqual(['INTEGRITY_HOLD', 'workspace']);
      expect((await refused(transfer(c, c.bystander.accountId, c.payer.accountId))).field).toBe('workspace');
    });
  });

  describe('AC-05 — movimentação sob bloqueio', () => {
    it('transferência, crédito e estorno são recusados na transação, sem lançamento nem mudança de saldo', async () => {
      const c = await kit.classroom();
      const earlier = await transfer(c, c.payer.accountId, c.payee.accountId, 300n);
      await kit.shiftBalances([[c.payer.accountId, 7n], [c.payee.accountId, -7n]]);
      await operator.reconcileAsOperator(c.payer.person.alias, 'corr-dev044-ac05');
      const before = await kit.financial(c.workspaceId);
      const attempts = [
        transfer(c, c.payer.accountId, c.bystander.accountId),
        credit(c, c.payee.accountId),
        pe.reverse({ workspaceId: c.workspaceId, operationKey: key('estorno'), originalOperationId: earlier.operationId }),
      ];
      // As três correm juntas; cada recusa é tratada desde o início, em qualquer ordem de término.
      for (const error of await Promise.all(attempts.map(refused))) {
        expect(error.code).toBe('INTEGRITY_HOLD');
      }
      expect(await kit.financial(c.workspaceId)).toEqual(before);
    });

    it('a repetição de uma operação já executada é devolvida sem movimentar, como antes', async () => {
      const c = await kit.classroom();
      const command = { workspaceId: c.workspaceId, operationKey: key(), debitAccountId: c.payer.accountId, creditAccountId: c.bystander.accountId, amountCents: 100n };
      const first = await pe.execute(command);
      await kit.shiftBalances([[c.payer.accountId, 7n], [c.payee.accountId, -7n]]);
      await operator.reconcileAsOperator(c.payer.person.alias, 'corr-dev044-repeticao');
      const before = await kit.financial(c.workspaceId);
      expect(await pe.execute(command)).toEqual({ ...first, replayed: true });
      expect(await kit.financial(c.workspaceId)).toEqual(before);
    });
  });

  describe('AC-06 — idempotência dos bloqueios', () => {
    it('repetir com a mesma divergência mantém um bloqueio ativo por escopo e grava a evidência de cada execução', async () => {
      const c = await kit.classroom();
      await kit.shiftBalances([[c.payee.accountId, 7n]]);
      const first = await operator.reconcileAsOperator(c.payer.person.alias, 'corr-dev044-ac06-1');
      const desk = await kit.deskOf(c.workspaceId);
      const second = await api.reconcileAsFacilitator(desk.access, 'corr-dev044-ac06-2');
      expect(first.createdHolds).toHaveLength(2);
      expect(second.createdHolds).toEqual([]);
      const active = await kit.activeHolds(c.workspaceId);
      expect(active.map((hold) => hold.id).sort()).toEqual(first.createdHolds.map((hold) => hold.holdId).sort());
      expect(active.every((hold) => hold.originRunId === first.run.runId)).toBe(true);
      expect(await h.db.client.reconciliationRun.count({ where: { workspaceId: c.workspaceId } })).toBe(2);
      expect((await audits(c.workspaceId)).filter((a) => a.operation === 'INTEGRITY_HOLD_CREATE')).toHaveLength(2);
    });
  });

  describe('AC-08 — liberação pelo operador (D17)', () => {
    it('escopo ainda divergente: recusa e mantém o bloqueio; depois de consistente, libera com justificativa e a conta volta a movimentar', async () => {
      const c = await kit.classroom();
      await kit.shiftBalances([[c.payer.accountId, 7n], [c.payee.accountId, -7n]]);
      const { createdHolds } = await operator.reconcileAsOperator(c.payer.person.alias, 'corr-dev044-ac08');
      const payerHold = createdHolds.find((hold) => hold.accountId === c.payer.accountId);
      const target = { scope: 'ACCOUNT', accountId: c.payer.accountId } as const;

      expect((await integrityFailure(operator.releaseAsOperator(c.payer.person.alias, target, JUSTIFICATION, 'corr-dev044-ac08-recusa'))).code).toBe('SCOPE_DIVERGENT');
      expect((await kit.activeHolds(c.workspaceId)).map((hold) => hold.id)).toContain(payerHold?.holdId);
      const refusal = await h.db.client.auditRecord.findFirstOrThrow({ where: { correlationId: 'corr-dev044-ac08-recusa', operation: 'INTEGRITY_HOLD_RELEASE' } });
      expect([refusal.result, refusal.resourceId, refusal.actorType]).toEqual(['UNCHANGED', payerHold?.holdId, 'OPERATOR']);
      expect(await h.db.client.reconciliationRun.count({ where: { workspaceId: c.workspaceId, purpose: 'RELEASE' } })).toBe(1);

      // Somente teste: desfaz o ajuste indevido (o produto não repara saldo).
      await kit.shiftBalances([[c.payer.accountId, -7n], [c.payee.accountId, 7n]]);
      expect((await integrityFailure(operator.releaseAsOperator(c.payer.person.alias, target, 'curta', 'corr-dev044-x'))).code).toBe('INVALID_JUSTIFICATION');
      const released = await operator.releaseAsOperator(c.payer.person.alias, target, `  ${JUSTIFICATION}  `, 'corr-dev044-ac08-libera');
      expect(released.hold).toMatchObject({ holdId: payerHold?.holdId, status: 'RELEASED', releaseJustification: JUSTIFICATION, releaseRunId: released.run.runId });
      expect(released.run).toMatchObject({ purpose: 'RELEASE', triggeredBy: 'OPERATOR', consistent: true });
      await expect(transfer(c, c.payer.accountId, c.bystander.accountId)).resolves.toMatchObject({ replayed: false });
      // O recebedor continua bloqueado até ser liberado: cada bloqueio é liberado por si.
      expect((await refused(credit(c, c.payee.accountId))).code).toBe('INTEGRITY_HOLD');
      const history = await h.db.client.integrityHold.findUniqueOrThrow({ where: { id: payerHold?.holdId ?? '' } });
      expect(history.releasedAt).not.toBeNull();
      expect((await integrityFailure(operator.releaseAsOperator(c.payer.person.alias, target, JUSTIFICATION, 'corr-dev044-ac08-de-novo'))).code).toBe('HOLD_NOT_FOUND');
      const done = await h.db.client.auditRecord.findFirstOrThrow({ where: { correlationId: 'corr-dev044-ac08-libera', operation: 'INTEGRITY_HOLD_RELEASE' } });
      expect(done.result).toBe('CHANGED');
    });

    it('congelamento da turma só se libera com a reconciliação inteira consistente', async () => {
      const c = await kit.classroom();
      await kit.shiftBalances([[c.payee.accountId, 7n]]);
      await operator.reconcileAsOperator(c.payer.person.alias, 'corr-dev044-congela');
      // Compensa o total, mas mantém duas contas divergentes: a turma não pode ser liberada.
      await kit.shiftBalances([[c.payer.accountId, -7n]]);
      expect((await integrityFailure(operator.releaseAsOperator(c.payer.person.alias, { scope: 'WORKSPACE' }, JUSTIFICATION, 'corr-dev044-congela-1'))).code).toBe('SCOPE_DIVERGENT');
      await kit.shiftBalances([[c.payer.accountId, 7n], [c.payee.accountId, -7n]]);
      await operator.releaseAsOperator(c.payer.person.alias, { scope: 'WORKSPACE' }, JUSTIFICATION, 'corr-dev044-congela-2');
      await expect(credit(c, c.bystander.accountId)).resolves.toMatchObject({ replayed: false });
      expect((await refused(credit(c, c.payee.accountId))).field).toBe('credit');
    });

    it('a liberação nunca passa pelo usuário de execução: sem privilégio de UPDATE no bloqueio', async () => {
      const c = await kit.classroom();
      await kit.shiftBalances([[c.payee.accountId, 7n]]);
      await operator.reconcileAsOperator(c.payer.person.alias, 'corr-dev044-privilegio');
      // Mesmo com a turma consistente de novo, o papel da API não consegue liberar.
      await kit.shiftBalances([[c.payee.accountId, -7n]]);
      expect((await integrityFailure(api.releaseAsOperator(c.payer.person.alias, { scope: 'WORKSPACE' }, JUSTIFICATION, 'corr-dev044-api'))).technicalCode).toBe('42501');
      expect(await kit.activeHolds(c.workspaceId)).toHaveLength(2);
    });
  });

  describe('AC-10 — imutabilidade e privilégios', () => {
    it('evidência e bloqueio só de inserção, salvo a marcação de liberação, uma vez e com execução de liberação consistente', async () => {
      const c = await kit.classroom();
      await kit.shiftBalances([[c.payee.accountId, 7n]]);
      const { run, createdHolds } = await operator.reconcileAsOperator(c.payer.person.alias, 'corr-dev044-ac10');
      const holdId = createdHolds.find((hold) => hold.scope === 'WORKSPACE')?.holdId ?? '';
      const owner = h.db.client;
      expect(await sqlState(owner.$executeRaw`UPDATE "reconciliation_run" SET "consistent" = true WHERE "id" = ${run.runId}::uuid`)).toBe('23001');
      expect(await sqlState(owner.$executeRaw`DELETE FROM "reconciliation_run" WHERE "id" = ${run.runId}::uuid`)).toBe('23001');
      expect(await sqlState(owner.$executeRaw`TRUNCATE "reconciliation_run" CASCADE`)).toBe('23001');
      expect(await sqlState(owner.$executeRaw`DELETE FROM "integrity_hold" WHERE "id" = ${holdId}::uuid`)).toBe('23001');
      expect(await sqlState(owner.$executeRaw`TRUNCATE "integrity_hold"`)).toBe('23001');
      expect(await sqlState(owner.$executeRaw`UPDATE "integrity_hold" SET "reason" = 'BALANCE_MISMATCH', "scope" = 'ACCOUNT' WHERE "id" = ${holdId}::uuid`)).toBe('23001');
      // Liberar apontando para a própria execução de verificação (não é de liberação e é divergente): recusado.
      expect(await sqlState(owner.$executeRaw`
        UPDATE "integrity_hold" SET "released_at" = clock_timestamp(), "release_run_id" = ${run.runId}::uuid, "release_justification" = ${JUSTIFICATION}
         WHERE "id" = ${holdId}::uuid`)).toBe('23514');
      const app = h.app.client;
      expect(await sqlState(app.$executeRaw`UPDATE "integrity_hold" SET "released_at" = clock_timestamp() WHERE "id" = ${holdId}::uuid`)).toBe('42501');
      expect(await sqlState(app.$executeRaw`DELETE FROM "integrity_hold" WHERE "id" = ${holdId}::uuid`)).toBe('42501');
      expect(await sqlState(app.$executeRaw`DELETE FROM "reconciliation_run" WHERE "id" = ${run.runId}::uuid`)).toBe('42501');
      expect(await sqlState(app.$executeRaw`
        INSERT INTO "integrity_hold" ("workspace_id", "scope", "reason", "origin_run_id", "released_at")
        VALUES (${c.workspaceId}::uuid, 'WORKSPACE', 'WORKSPACE_TOTAL_NONZERO', ${run.runId}::uuid, clock_timestamp())`)).toBe('42501');

      await kit.shiftBalances([[c.payee.accountId, -7n]]);
      await operator.releaseAsOperator(c.payer.person.alias, { scope: 'WORKSPACE' }, JUSTIFICATION, 'corr-dev044-ac10-libera');
      expect(await sqlState(owner.$executeRaw`UPDATE "integrity_hold" SET "release_justification" = ${'Outra justificativa longa'} WHERE "id" = ${holdId}::uuid`)).toBe('23001');
    });

    it('a reconciliação não corrige saldo nem lançamento: o ajuste indevido continua lá', async () => {
      const c = await kit.classroom();
      await kit.shiftBalances([[c.payee.accountId, 7n]]);
      const before = await kit.financial(c.workspaceId);
      await operator.reconcileAsOperator(c.payer.person.alias, 'corr-dev044-sem-reparo');
      await operator.reconcileAsOperator(c.payer.person.alias, 'corr-dev044-sem-reparo-2');
      expect(await kit.financial(c.workspaceId)).toEqual(before);
    });
  });

  describe('AC-11 — concorrência', () => {
    it.each([1, 2, 3])('reconciliação durante movimentações termina sem impasse; depois dela, toda movimentação na conta é recusada (rodada %i)', async () => {
      const c = await kit.classroom();
      await kit.shiftBalances([[c.payer.accountId, 7n], [c.payee.accountId, -7n]]);
      const movements = Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? transfer(c, c.payer.accountId, c.bystander.accountId, 10n) : credit(c, c.payer.accountId, 10n)));
      const [moved, checked] = await Promise.all([settle(movements), settle([operator.reconcileAsOperator(c.payer.person.alias, `c-corrida-${randomUUID()}`)])]);
      expect(checked.errors).toEqual([]);
      for (const error of moved.errors) {
        expect(error).toBeInstanceOf(PaymentExecutionError);
        expect((error as PaymentExecutionError).code).toBe('INTEGRITY_HOLD');
      }
      expect((await refused(transfer(c, c.payer.accountId, c.bystander.accountId, 10n))).code).toBe('INTEGRITY_HOLD');
      expect((await refused(credit(c, c.payer.accountId, 10n))).code).toBe('INTEGRITY_HOLD');
    });

    it('congelamento durante créditos na turma: sem impasse, e nenhum crédito depois dele', async () => {
      const c = await kit.classroom();
      await kit.shiftBalances([[c.payee.accountId, 7n]]);
      const movements = Array.from({ length: 12 }, (_, i) => credit(c, i % 2 === 0 ? c.bystander.accountId : c.payer.accountId, 10n));
      const [, checked] = await Promise.all([settle(movements), settle([operator.reconcileAsOperator(c.payer.person.alias, `c-congela-${randomUUID()}`)])]);
      expect(checked.errors).toEqual([]);
      expect((await refused(credit(c, c.bystander.accountId, 10n))).field).toBe('workspace');
    });

    it('reconciliações simultâneas não duplicam bloqueio ativo', async () => {
      const c = await kit.classroom();
      await kit.shiftBalances([[c.payee.accountId, 7n]]);
      const desk = await kit.deskOf(c.workspaceId);
      const runs = Array.from({ length: 10 }, (_, i) =>
        i % 2 === 0 ? operator.reconcileAsOperator(c.payer.person.alias, `corr-dev044-sim-${i}`) : api.reconcileAsFacilitator(desk.access, `corr-dev044-sim-${i}`),
      );
      const { ok, errors } = await settle(runs);
      expect(errors).toEqual([]);
      expect(ok.flatMap((outcome) => outcome.createdHolds)).toHaveLength(2);
      expect((await kit.activeHolds(c.workspaceId)).map((hold) => [hold.scope, hold.accountId])).toEqual([
        ['ACCOUNT', c.payee.accountId],
        ['WORKSPACE', null],
      ]);
      expect(await h.db.client.reconciliationRun.count({ where: { workspaceId: c.workspaceId } })).toBe(10);
    });
  });

  describe('AC-12 — auditoria e sigilo', () => {
    it('reconciliação, criação e liberação auditadas só com identificadores; erros sem valores', async () => {
      const c = await kit.classroom();
      await kit.shiftBalances([[c.payer.accountId, 7n], [c.payee.accountId, -7n]]);
      const { run, createdHolds } = await operator.reconcileAsOperator(c.payer.person.alias, 'corr-dev044-ac12');
      const records = await audits(c.workspaceId);
      expect(records.map((r) => [r.operation, r.resourceType]).sort()).toEqual(
        [['INTEGRITY_HOLD_CREATE', 'INTEGRITY_HOLD'], ['INTEGRITY_HOLD_CREATE', 'INTEGRITY_HOLD'], ['RECONCILIATION_RUN', 'RECONCILIATION_RUN']].sort(),
      );
      expect(records.map((r) => r.resourceId).sort()).toEqual([run.runId, ...createdHolds.map((hold) => hold.holdId)].sort());
      const text = JSON.stringify(records);
      for (const secret of [c.payer.person.email, c.payee.person.email, c.payer.cpf ?? '-', c.payee.cpf ?? '-', '100.07']) {
        expect(text).not.toContain(secret);
      }
      const error = await integrityFailure(operator.releaseAsOperator(c.payer.person.alias, { scope: 'ACCOUNT', accountId: c.payer.accountId }, JUSTIFICATION, 'corr-dev044-ac12-r'));
      expect(error.message).not.toMatch(/[0-9a-f]{8}-|100\.07|0\.07/);
    });
  });
});
