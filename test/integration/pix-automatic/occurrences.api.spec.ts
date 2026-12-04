// Ocorrências de PIX Automático por competência (DEV-055): geração na aprovação, na mudança do relógio e na varredura;
// vencimento pelo dia original; elegibilidade e retrocesso; validade da autorização; ajuste de valor; consultas e
// facilitador. PostgreSQL real, pelas rotas. Nada movimenta saldo.
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Browser, call, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness } from '../authentication/support.js';
import { authorizationKit, formattedCpf, problem, type Scenario } from './support.js';

describe('ocorrências por competência (PostgreSQL real)', () => {
  let h: AuthHarness;
  let server: { app: NestExpressApplication; url: string };
  let kit: ReturnType<typeof authorizationKit>;
  let s: Scenario;
  let receiver: Browser;
  let payer: Browser;
  let desk: Browser;

  const order = (scenario: Scenario, change: Record<string, unknown>) => ({
    payerKeyType: 'CPF', payerKey: formattedCpf(scenario.payerKey.value), description: 'Assinatura', defaultAmount: '10.00', suggestedLimit: '20.00',
    dueDay: 5, startDate: '2027-01-10', ...change,
  });
  /** Autorização aprovada com limite 15.00. */
  async function approved(change: Record<string, unknown> = {}, scenario: Scenario = s, as: { receiver: Browser; payer: Browser } = { receiver, payer }): Promise<string> {
    const created = await as.receiver.api('POST', '/pix/automatic/authorizations', order(scenario, change), { 'idempotency-key': `occ-${randomUUID()}` });
    expect(created.status).toBe(201);
    const id = created.body['authorizationId'] as string;
    expect((await as.payer.api('POST', `/pix/automatic/authorizations/${id}/approve`, { approvedLimit: '15.00' })).status).toBe(200);
    return id;
  }
  const occurrences = async (id: string, browser: Browser = receiver) => {
    const reply = await browser.api('GET', `/pix/automatic/authorizations/${id}/occurrences?limit=100`);
    expect(reply.status).toBe(200);
    return reply.body['items'] as Record<string, unknown>[];
  };
  const summary = async (id: string) => (await occurrences(id)).map((o) => `${o['competence'] as string}:${o['dueDate'] as string}:${o['status'] as string}`).reverse();
  const clock = async (date: string, workspaceId = s.workspaceId, browser = desk) => expect((await kit.setClock(browser, workspaceId, date)).status).toBe(200);
  const rows = (authorizationId: string) => h.db.client.pixAutomaticOccurrence.findMany({ where: { authorizationId }, orderBy: { competence: 'asc' } });
  const adjust = (occurrenceId: string, amount: unknown, browser: Browser = receiver) => browser.api('PATCH', `/pix/automatic/occurrences/${occurrenceId}/amount`, { amount });
  const rescan = (browser: Browser = desk, workspaceId = s.workspaceId) => browser.api('POST', `/facilitator/workspaces/${workspaceId}/scheduler/rescan`, {});

  beforeAll(async () => {
    h = await authHarness();
    server = await startApp({ COOKIE_TRANSPORT: 'local-http' });
    kit = authorizationKit(h, () => server);
  });

  beforeEach(async () => {
    s = await kit.scenario();
    receiver = await kit.signedIn(s.receiver.person);
    payer = await kit.signedIn(s.payer.person);
    desk = await kit.facilitatorOf(s.workspaceId);
    await clock('2027-01-01');
  });

  afterAll(async () => {
    await server?.app.close();
    await h?.close();
  });

  describe('geração e vencimento', () => {
    it('a aprovação gera a primeira competência (primeiro vencimento ≥ data inicial), SCHEDULED, com o valor padrão e sem dinheiro', async () => {
      const before = await kit.money(s.workspaceId);
      const id = await approved();
      const [first, ...rest] = await occurrences(id);
      expect(rest).toEqual([]);
      expect(first).toMatchObject({ authorizationId: id, competence: '2027-02', dueDate: '2027-02-05', amount: '10.00', currency: 'BRL', status: 'SCHEDULED', statusChangedBy: null, amountChangedAt: null });
      expect(await occurrences(id, payer)).toEqual([first]);
      expect(await kit.money(s.workspaceId)).toEqual(before);
      const [generated] = await kit.audits(s.workspaceId, 'PIX_AUTOMATIC_OCCURRENCE_GENERATE');
      const [approval] = await kit.audits(s.workspaceId, 'PIX_AUTOMATIC_AUTHORIZATION_APPROVE');
      expect(generated).toMatchObject({ actorType: 'SYSTEM', resourceType: 'PIX_AUTOMATIC_AUTHORIZATION', resourceId: id, correlationId: approval?.correlationId });
    });

    it('vencimento na própria data simulada: nasce DUE e a próxima competência já é gerada (D44)', async () => {
      await clock('2027-01-10');
      const id = await approved({ dueDay: 10 });
      expect(await summary(id)).toEqual(['2027-01:2027-01-10:DUE', '2027-02:2027-02-10:SCHEDULED']);
    });

    it('dia 31 num salto de vários meses: uma por competência, último dia nos meses menores, mais a próxima futura (§9, §15)', async () => {
      const id = await approved({ dueDay: 31 });
      expect(await summary(id)).toEqual(['2027-01:2027-01-31:SCHEDULED']);
      await clock('2027-04-30');
      expect(await summary(id)).toEqual([
        '2027-01:2027-01-31:DUE', '2027-02:2027-02-28:DUE', '2027-03:2027-03-31:DUE', '2027-04:2027-04-30:DUE', '2027-05:2027-05-31:SCHEDULED',
      ]);
      await clock('2028-02-29');
      expect((await summary(id)).slice(-2)).toEqual(['2028-02:2028-02-29:DUE', '2028-03:2028-03-31:SCHEDULED']);
      expect((await h.db.client.pixAutomaticAuthorization.findUniqueOrThrow({ where: { id } })).dueDay).toBe(31);
      expect(await kit.money(s.workspaceId)).toMatchObject({ operations: 0, entries: 0 });
    });

    it('elegibilidade pela data: DUE no vencimento, não antes; retrocesso volta a SCHEDULED sem remover; novo avanço não duplica (D38)', async () => {
      const id = await approved();
      await clock('2027-02-04');
      expect(await summary(id)).toEqual(['2027-02:2027-02-05:SCHEDULED']);
      await clock('2027-02-05');
      expect(await summary(id)).toEqual(['2027-02:2027-02-05:DUE', '2027-03:2027-03-05:SCHEDULED']);
      expect((await rows(id))[0]).toMatchObject({ status: 'DUE', statusChangedBy: 'SYSTEM' });
      await clock('2027-01-20');
      expect(await summary(id)).toEqual(['2027-02:2027-02-05:SCHEDULED', '2027-03:2027-03-05:SCHEDULED']);
      await clock('2027-03-05');
      expect(await summary(id)).toEqual(['2027-02:2027-02-05:DUE', '2027-03:2027-03-05:DUE', '2027-04:2027-04-05:SCHEDULED']);
      expect(await h.db.client.pixAutomaticOccurrence.count({ where: { authorizationId: id } })).toBe(3);
    });
  });

  describe('unicidade (§12; D39)', () => {
    it('varreduras e mudanças de relógio repetidas não duplicam; a restrição recusa a segunda ocorrência da competência', async () => {
      const id = await approved();
      await clock('2027-03-10');
      const first = await rescan();
      expect(first.status).toBe(200);
      expect(first.body).toEqual({ generated: 0, due: 0, scheduled: 0 });
      await clock('2027-03-11');
      expect((await rescan()).body).toEqual({ generated: 0, due: 0, scheduled: 0 });
      expect(await h.db.client.pixAutomaticOccurrence.count({ where: { authorizationId: id } })).toBe(3);
      await expect(h.db.client.pixAutomaticOccurrence.create({
        data: { workspaceId: s.workspaceId, authorizationId: id, competence: '2027-02', dueDate: new Date('2027-02-05'), amountCents: 1_000n, status: 'SCHEDULED', createdClockRevision: 0 },
      })).rejects.toThrow();
    });

    it('cancelada a autorização, nenhuma substituta nem competência nova é gerada', async () => {
      const id = await approved();
      expect((await receiver.api('POST', `/pix/automatic/authorizations/${id}/cancel`, {})).status).toBe(200);
      await clock('2027-06-01');
      await rescan();
      expect(await summary(id)).toEqual(['2027-02:2027-02-05:CANCELLED']);
    });
  });

  describe('validade da autorização (D45, D46)', () => {
    it('PENDING e REJECTED não geram ocorrências', async () => {
      const pending = await receiver.api('POST', '/pix/automatic/authorizations', order(s, {}), { 'idempotency-key': `occ-${randomUUID()}` });
      const rejected = await receiver.api('POST', '/pix/automatic/authorizations', order(s, {}), { 'idempotency-key': `occ-${randomUUID()}` });
      await payer.api('POST', `/pix/automatic/authorizations/${rejected.body['authorizationId'] as string}/reject`, {});
      await clock('2027-01-09');
      await rescan();
      expect(await h.db.client.pixAutomaticOccurrence.count({ where: { workspaceId: s.workspaceId } })).toBe(0);
      expect(pending.status).toBe(201);
    });

    it('salto além da data final: gera até a data final, expira a autorização e não cancela as ocorrências válidas', async () => {
      const id = await approved({ dueDay: 30, startDate: '2027-01-10', endDate: '2027-06-30' });
      await clock('2027-07-15');
      expect(await summary(id)).toEqual(['2027-01', '2027-02', '2027-03', '2027-04', '2027-05', '2027-06'].map((c) => {
        const due = c === '2027-02' ? '2027-02-28' : `${c}-30`;
        return `${c}:${due}:DUE`;
      }));
      expect((await h.db.client.pixAutomaticAuthorization.findUniqueOrThrow({ where: { id } })).status).toBe('EXPIRED');
      await clock('2027-12-01');
      await rescan();
      expect(await h.db.client.pixAutomaticOccurrence.count({ where: { authorizationId: id } })).toBe(6);
      const [last] = await occurrences(id);
      // Ocorrência pagável de autorização expirada continua ajustável (D46).
      expect((await adjust(last?.['occurrenceId'] as string, '12.00')).status).toBe(200);
    });

    it('o cancelamento cancela SCHEDULED e DUE, com a parte que cancelou, na mesma transação', async () => {
      const id = await approved();
      await clock('2027-02-05');
      expect((await payer.api('POST', `/pix/automatic/authorizations/${id}/cancel`, {})).status).toBe(200);
      expect(await summary(id)).toEqual(['2027-02:2027-02-05:CANCELLED', '2027-03:2027-03-05:CANCELLED']);
      expect((await rows(id)).map((r) => r.statusChangedBy)).toEqual(['PAYER', 'PAYER']);
      const other = await approved({ startDate: '2027-03-01' });
      expect((await receiver.api('POST', `/pix/automatic/authorizations/${other}/cancel`, {})).status).toBe(200);
      expect((await rows(other)).map((r) => `${r.competence}:${r.status}:${r.statusChangedBy ?? ''}`)).toEqual(['2027-03:CANCELLED:RECEIVER']);
    });
  });

  describe('ajuste de valor (§10)', () => {
    it('o recebedor ajusta até o limite aprovado; o mesmo valor repete sem gravar; o limite não muda', async () => {
      const id = await approved();
      const [occurrence] = await occurrences(id);
      const occurrenceId = occurrence?.['occurrenceId'] as string;
      const changed = await adjust(occurrenceId, '15.00');
      expect(changed.status).toBe(200);
      expect(changed.body).toMatchObject({ occurrenceId, amount: '15.00', status: 'SCHEDULED' });
      expect(changed.body['amountChangedAt']).not.toBeNull();
      expect((await adjust(occurrenceId, '15.00')).body).toEqual(changed.body);
      expect((await adjust(occurrenceId, '0.01')).body['amount']).toBe('0.01');
      expect(await kit.audits(s.workspaceId, 'PIX_AUTOMATIC_OCCURRENCE_ADJUST')).toHaveLength(2);
      expect((await h.db.client.pixAutomaticAuthorization.findUniqueOrThrow({ where: { id } })).approvedLimitCents).toBe(1_500n);
      await clock('2027-02-05');
      expect((await adjust(occurrenceId, '9.00')).body).toMatchObject({ amount: '9.00', status: 'DUE' });
    });

    it('recusas: acima do limite 422, formato 400, pagador 403, terceiro e outra turma 404, facilitador 403, cancelada 409', async () => {
      const id = await approved();
      const [occurrence] = await occurrences(id);
      const occurrenceId = occurrence?.['occurrenceId'] as string;
      problem(await adjust(occurrenceId, '15.01'), 422, 'PIX_AUTOMATIC_AMOUNT_ABOVE_LIMIT');
      for (const amount of ['0.00', '-1.00', '1.234', '1,00', 10]) {
        problem(await adjust(occurrenceId, amount), 400, 'VALIDATION_ERROR');
      }
      problem(await receiver.api('PATCH', `/pix/automatic/occurrences/${occurrenceId}/amount`, { amount: '1.00', x: 1 }), 400, 'VALIDATION_ERROR');
      problem(await adjust(occurrenceId, '12.00', payer), 403, 'ACCESS_DENIED');
      const third = await kit.signedIn((await kit.customerBeside(s.receiver.person)).person);
      problem(await adjust(occurrenceId, '12.00', third), 404, 'RESOURCE_NOT_FOUND');
      problem(await third.api('GET', `/pix/automatic/authorizations/${id}/occurrences`), 404, 'RESOURCE_NOT_FOUND');
      const elsewhere = await kit.scenario();
      const outsider = await kit.signedIn(elsewhere.receiver.person);
      problem(await adjust(occurrenceId, '12.00', outsider), 404, 'RESOURCE_NOT_FOUND');
      problem(await outsider.api('GET', `/pix/automatic/authorizations/${id}/occurrences`), 404, 'RESOURCE_NOT_FOUND');
      problem(await adjust(occurrenceId, '12.00', desk), 403, 'ACCESS_DENIED');
      problem(await adjust('nao-e-uuid', '12.00'), 404, 'RESOURCE_NOT_FOUND');
      await receiver.api('POST', `/pix/automatic/authorizations/${id}/cancel`, {});
      problem(await adjust(occurrenceId, '12.00'), 409, 'INVALID_STATE_TRANSITION');
      expect((await h.db.client.pixAutomaticOccurrence.findUniqueOrThrow({ where: { id: occurrenceId } })).amountCents).toBe(1_000n);
    });
  });

  describe('consultas', () => {
    it('filtro por estado e cursor, do vencimento mais recente para o mais antigo; parâmetros desconhecidos 400', async () => {
      const id = await approved();
      await clock('2027-04-05');
      const due = await receiver.api('GET', `/pix/automatic/authorizations/${id}/occurrences?status=DUE`);
      expect((due.body['items'] as Record<string, unknown>[]).map((o) => o['competence'])).toEqual(['2027-04', '2027-03', '2027-02']);
      const first = await receiver.api('GET', `/pix/automatic/authorizations/${id}/occurrences?limit=2`);
      expect((first.body['items'] as Record<string, unknown>[]).map((o) => o['competence'])).toEqual(['2027-05', '2027-04']);
      const second = await receiver.api('GET', `/pix/automatic/authorizations/${id}/occurrences?limit=2&cursor=${first.body['nextCursor'] as string}`);
      expect((second.body['items'] as Record<string, unknown>[]).map((o) => o['competence'])).toEqual(['2027-03', '2027-02']);
      expect(second.body['nextCursor']).toBeNull();
      problem(await receiver.api('GET', `/pix/automatic/authorizations/${id}/occurrences?role=PAYER`), 400, 'VALIDATION_ERROR');
      problem(await receiver.api('GET', `/pix/automatic/authorizations/${id}/occurrences?status=EXPIRED`), 400, 'VALIDATION_ERROR');
    });
  });

  describe('facilitador (§18)', () => {
    it('lista as ocorrências do workspace e pede varredura; outra turma não aparece; cliente e facilitador sem vínculo recusados', async () => {
      const id = await approved();
      const elsewhere = await kit.scenario();
      const elsewhereDesk = await kit.facilitatorOf(elsewhere.workspaceId);
      await clock('2027-01-01', elsewhere.workspaceId, elsewhereDesk);
      await approved({}, elsewhere, { receiver: await kit.signedIn(elsewhere.receiver.person), payer: await kit.signedIn(elsewhere.payer.person) });
      const list = await desk.api('GET', `/facilitator/workspaces/${s.workspaceId}/pix/automatic/occurrences`);
      expect(list.status).toBe(200);
      expect((list.body['items'] as Record<string, unknown>[]).map((o) => o['authorizationId'])).toEqual([id]);
      // P5 (DEV-061): descrição e e-mail das partes, no mesmo workspace; nunca CPF, nome ou chave, nem dados de outra turma.
      expect((list.body['items'] as Record<string, unknown>[]).map((o) => o['authorization'])).toEqual([
        { description: 'Assinatura', payerEmail: s.payer.person.email, receiverEmail: s.receiver.person.email },
      ]);
      expect(JSON.stringify(list.body)).not.toMatch(new RegExp(`${s.payer.cpf}|${s.receiver.cpf}|${elsewhere.payer.person.email}|${elsewhere.receiver.person.email}|Pessoa`));
      problem(await desk.api('GET', `/facilitator/workspaces/${elsewhere.workspaceId}/pix/automatic/occurrences`), 404, 'RESOURCE_NOT_FOUND');
      problem(await rescan(desk, elsewhere.workspaceId), 404, 'RESOURCE_NOT_FOUND');
      problem(await receiver.api('GET', `/facilitator/workspaces/${s.workspaceId}/pix/automatic/occurrences`), 403, 'ACCESS_DENIED');
      problem(await rescan(receiver), 403, 'ACCESS_DENIED');
      problem(await call(server.url, 'POST', `/api/v1/facilitator/workspaces/${s.workspaceId}/scheduler/rescan`), 401, 'AUTH_SESSION_REQUIRED');
      problem(await desk.api('POST', `/facilitator/workspaces/${s.workspaceId}/scheduler/rescan`, { force: true }), 400, 'VALIDATION_ERROR');
    });

    it('a varredura gera e promove o que falta pela data vigente e é auditada; workspace arquivado: 409 sem gravar', async () => {
      const id = await approved({ dueDay: 10 });
      // Estado deixado para trás de propósito pelo dono: a varredura recupera a elegibilidade pela data vigente.
      await clock('2027-01-09');
      await h.db.client.$executeRaw`ALTER TABLE "pix_automatic_occurrence" DISABLE TRIGGER "pix_automatic_occurrence_lifecycle"`;
      try {
        await h.db.client.pixAutomaticOccurrence.updateMany({ where: { authorizationId: id }, data: { status: 'DUE', statusChangedBy: 'SYSTEM' } });
      } finally {
        await h.db.client.$executeRaw`ALTER TABLE "pix_automatic_occurrence" ENABLE TRIGGER "pix_automatic_occurrence_lifecycle"`;
      }
      const reply = await rescan();
      expect(reply.body).toEqual({ generated: 0, due: 0, scheduled: 1 });
      const [audit] = await kit.audits(s.workspaceId, 'PIX_AUTOMATIC_SCHEDULER_RESCAN');
      expect(audit).toMatchObject({ resourceType: 'WORKSPACE', resourceId: s.workspaceId, result: 'CHANGED', correlationId: reply.headers['x-correlation-id'] });
      await h.db.client.workspace.update({ where: { id: s.workspaceId }, data: { status: 'ARCHIVED' } });
      problem(await rescan(), 409, 'WORKSPACE_ARCHIVED');
      expect(await kit.audits(s.workspaceId, 'PIX_AUTOMATIC_SCHEDULER_RESCAN')).toHaveLength(1);
    });
  });

  describe('restrições no banco (também para o dono)', () => {
    it('valor acima do limite, transição para processamento, competência alterada, remoção e criação para autorização não ativa são recusados', async () => {
      const id = await approved();
      const [row] = await rows(id);
      const occurrenceId = row?.id ?? '';
      const refused = async (work: Promise<unknown>) => expect(work).rejects.toThrow();
      await refused(h.db.client.pixAutomaticOccurrence.update({ where: { id: occurrenceId }, data: { amountCents: 1_501n } }));
      await refused(h.db.client.pixAutomaticOccurrence.update({ where: { id: occurrenceId }, data: { status: 'PROCESSING' } }));
      await refused(h.db.client.pixAutomaticOccurrence.update({ where: { id: occurrenceId }, data: { status: 'COMPLETED' } }));
      await refused(h.db.client.pixAutomaticOccurrence.update({ where: { id: occurrenceId }, data: { competence: '2027-03', dueDate: new Date('2027-03-05') } }));
      await refused(h.db.client.pixAutomaticOccurrence.delete({ where: { id: occurrenceId } }));
      await refused(h.db.client.pixAutomaticOccurrence.update({ where: { id: occurrenceId }, data: { status: 'CANCELLED', statusChangedBy: 'SYSTEM' } }));
      const pending = await receiver.api('POST', '/pix/automatic/authorizations', order(s, {}), { 'idempotency-key': `occ-${randomUUID()}` });
      await refused(h.db.client.pixAutomaticOccurrence.create({
        data: { workspaceId: s.workspaceId, authorizationId: pending.body['authorizationId'] as string, competence: '2027-02', dueDate: new Date('2027-02-05'), amountCents: 1_000n, status: 'SCHEDULED', createdClockRevision: 0 },
      }));
      await h.db.client.pixAutomaticOccurrence.update({ where: { id: occurrenceId }, data: { status: 'CANCELLED', statusChangedBy: 'RECEIVER' } });
      await refused(h.db.client.pixAutomaticOccurrence.update({ where: { id: occurrenceId }, data: { status: 'SCHEDULED', statusChangedBy: null } }));
    });
  });

  it('sigilo: auditoria só com identificadores e resultado; respostas sem dados pessoais', async () => {
    const id = await approved();
    const [occurrence] = await occurrences(id);
    await adjust(occurrence?.['occurrenceId'] as string, '12.00');
    await clock('2027-03-01');
    await rescan();
    const text = JSON.stringify(await kit.audits(s.workspaceId), (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
    expect(text).not.toMatch(new RegExp(`${s.payer.cpf}|${s.receiver.cpf}|Assinatura`));
    expect(JSON.stringify(await occurrences(id))).not.toMatch(new RegExp(`${s.payer.cpf}|${s.receiver.cpf}|Assinatura`));
  });
});
