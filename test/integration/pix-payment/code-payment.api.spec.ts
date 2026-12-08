// Pagamento por BR Code (Copia e Cola e QR estático) por HTTP: PactumJS, contrato OpenAPI conferido em cada resposta e
// PostgreSQL real. Mesma transação e mesmas recusas do PIX por chave, com a modalidade de origem na operação e na intenção.
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeStaticBrCode } from '../../../src/br-code/domain/br-code.js';
import { DEFECT_CATALOG } from '../../../src/education/defect-catalog.js';
import { Browser, type Reply, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness, PASSWORD, type Person } from '../authentication/support.js';
import { neighbour, openAccount, syntheticCpf, approvedRequest } from '../pix-key/support.js';
import { integrityKit } from '../reconciliation/support.js';
import { paymentKit, type Scenario } from './support.js';

const OFFICIAL_DYNAMIC =
  '00020101021226700014br.gov.bcb.pix2548pix.example.com/8b3da2f39a4140d1a91abd93113bd4415204000053039865802BR5913Fulano de Tal6008BRASILIA62070503***630464E4';

type Entry = Record<string, unknown>;

describe('pagamento por BR Code por HTTP (PactumJS, PostgreSQL real)', () => {
  let h: AuthHarness;
  let server: { app: NestExpressApplication; url: string };
  let kit: ReturnType<typeof paymentKit>;
  let s: Scenario;
  let me: Browser;

  const code = (amountCents: bigint | null = null, key = s.key.value) => encodeStaticBrCode({ key, amountCents, merchantName: 'NOME NO CODIGO' });
  const interpret = (payload: string, browser: Browser = me) => browser.api('POST', '/pix/br-codes/interpret', { payload });
  const pay = (body: Record<string, unknown>, key = `pix-${randomUUID()}`, browser: Browser = me) => browser.api('POST', '/pix/payments', body, { 'idempotency-key': key });
  /** Revisão pela interpretação e confirmação com a keyRef revisada, como a tela fará. */
  async function reviewed(payload: string, browser: Browser = me): Promise<string> {
    const review = await interpret(payload, browser);
    expect(review.status).toBe(200);
    return review.body['keyRef'] as string;
  }
  const operationOf = (paymentId: string) =>
    h.db.client.pixPayment.findUniqueOrThrow({ where: { id: paymentId }, select: { modality: true, operation: { select: { modality: true, amountCents: true, type: true } } } });

  function problem(reply: Reply, status: number, code: string): void {
    expect({ status: reply.status, code: reply.body['code'] }).toEqual({ status, code });
  }

  async function signedIn(person: Person): Promise<Browser> {
    const browser = new Browser(server.url);
    expect((await browser.login(person, PASSWORD)).status).toBe(200);
    return browser;
  }

  async function facilitatorOf(workspaceId: string): Promise<Browser> {
    const facilitator = await h.facilitator();
    await h.db.client.workspaceMembership.create({ data: { workspaceId, identityId: facilitator.id, role: 'FACILITATOR', status: 'ACTIVE' } });
    return signedIn(facilitator);
  }
  const choose = async (browser: Browser, workspaceId: string, configuration: unknown) => {
    const flags = `/facilitator/workspaces/${workspaceId}/flags`;
    const base = (await browser.api('GET', flags)).body['revision'];
    expect((await browser.api('PATCH', flags, { baseRevision: base, configuration })).status).toBe(200);
  };

  beforeAll(async () => {
    h = await authHarness();
    // Ambiente que permite todo o catálogo: a configuração de outra turma pode ligar qualquer variante.
    server = await startApp({ COOKIE_TRANSPORT: 'local-http', LOG_LEVEL: 'info', FINBANK_ENVIRONMENT: 'ISOLATED' });
    kit = paymentKit(h);
  });

  beforeEach(async () => {
    s = await kit.scenario({ payerBalance: 50_000n });
    me = await signedIn(s.payer.person);
  });

  afterAll(async () => {
    await server?.app.close();
    await h?.close();
  });

  it('AC-01: código com valor, pago com o valor sugerido (Copia e Cola) e com outro valor (QR); operação e intenção na modalidade de origem', async () => {
    const payload = code(15_000n);
    const keyRef = await reviewed(payload);
    const kept = await pay({ modality: 'PIX_COPY_PASTE', payload, amount: '150.00', keyRef });
    expect(kept.status).toBe(201);
    expect(kept.body).toMatchObject({ status: 'COMPLETED', rejectionReason: null, modality: 'PIX_COPY_PASTE', keyType: 'CPF', amount: '150.00', recipient: { name: 'Pessoa Ficticia de Teste' } });
    const changed = await pay({ modality: 'PIX_QR_STATIC', payload, amount: '120.50', keyRef });
    expect(changed.body).toMatchObject({ status: 'COMPLETED', modality: 'PIX_QR_STATIC', amount: '120.50' });
    expect(await operationOf(kept.body['paymentId'] as string)).toEqual({ modality: 'PIX_COPY_PASTE', operation: { modality: 'PIX_COPY_PASTE', amountCents: 15_000n, type: 'TRANSFER' } });
    expect(await operationOf(changed.body['paymentId'] as string)).toEqual({ modality: 'PIX_QR_STATIC', operation: { modality: 'PIX_QR_STATIC', amountCents: 12_050n, type: 'TRANSFER' } });
    expect([await kit.balance(s.payer.accountId), await kit.balance(s.payee.accountId)]).toEqual([50_000n - 27_050n, 27_050n]);
    expect(kept.text).not.toContain(payload);
    expect(kept.text).not.toContain(s.key.value);
  });

  it('AC-02: código sem valor: sem valor válido nada é executado; com o valor do pagador, conclui', async () => {
    const payload = code();
    const keyRef = await reviewed(payload);
    const before = await kit.totals(s.workspaceId);
    for (const body of [{ modality: 'PIX_COPY_PASTE', payload, keyRef }, { modality: 'PIX_COPY_PASTE', payload, keyRef, amount: '0.00' }, { modality: 'PIX_COPY_PASTE', payload, keyRef, amount: '1,00' }]) {
      const reply = await pay(body);
      problem(reply, 400, 'VALIDATION_ERROR');
      expect(reply.body['errors']).toEqual([{ field: 'amount' }]);
    }
    expect(await kit.totals(s.workspaceId)).toEqual(before);
    expect((await pay({ modality: 'PIX_COPY_PASTE', payload, amount: '7.25', keyRef })).body).toMatchObject({ status: 'COMPLETED', amount: '7.25' });
  });

  it('AC-03: o mesmo código pago duas vezes com chaves diferentes: duas operações; repetir uma chave devolve o gravado, sem operação nova', async () => {
    const payload = code(1_000n);
    const keyRef = await reviewed(payload);
    const body = { modality: 'PIX_COPY_PASTE', payload, amount: '10.00', keyRef };
    const first = await pay(body, 'codigo-0001');
    const second = await pay(body, 'codigo-0002');
    expect([first.status, second.status]).toEqual([201, 201]);
    expect(first.body['paymentId']).not.toBe(second.body['paymentId']);
    const before = await kit.totals(s.workspaceId);
    expect(before.operations).toBe(3);
    const again = await pay(body, 'codigo-0001');
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(await kit.totals(s.workspaceId)).toEqual(before);
    expect([await kit.balance(s.payer.accountId), await kit.balance(s.payee.accountId)]).toEqual([48_000n, 2_000n]);
  });

  it('AC-04: chave excluída depois da revisão: RECIPIENT_CHANGED; recadastrada por outra pessoa: RECIPIENT_CHANGED e nova revisão aponta o titular atual; destino bloqueado: RECIPIENT_UNAVAILABLE', async () => {
    const payload = code(500n);
    const keyRef = await reviewed(payload);
    await h.db.client.pixKey.update({ where: { id: s.key.id }, data: { status: 'DELETED', deletedAt: new Date() } });
    const before = await kit.totals(s.workspaceId);
    const deleted = await pay({ modality: 'PIX_QR_STATIC', payload, amount: '5.00', keyRef });
    expect(deleted.body).toMatchObject({ status: 'REJECTED', rejectionReason: 'RECIPIENT_CHANGED', modality: 'PIX_QR_STATIC', recipient: null });
    expect((await kit.totals(s.workspaceId)).operations).toBe(before.operations);

    const third = await neighbour(h, s.payer.person);
    const thirdAccount = await openAccount(h, third);
    await approvedRequest(h, third, { cpf: syntheticCpf() });
    const reborn = await kit.keyOf({ person: third, accountId: thirdAccount, cpf: null }, 'CPF', s.key.value);
    expect((await pay({ modality: 'PIX_QR_STATIC', payload, amount: '5.00', keyRef })).body).toMatchObject({ status: 'REJECTED', rejectionReason: 'RECIPIENT_CHANGED' });
    const newRef = await reviewed(payload);
    expect(newRef).toBe(reborn);
    expect((await pay({ modality: 'PIX_QR_STATIC', payload, amount: '5.00', keyRef: newRef })).body).toMatchObject({ status: 'COMPLETED' });
    expect([await kit.balance(thirdAccount), await kit.balance(s.payee.accountId)]).toEqual([500n, 0n]);

    await h.db.client.account.update({ where: { id: thirdAccount }, data: { status: 'BLOCKED' } });
    expect((await pay({ modality: 'PIX_QR_STATIC', payload, amount: '5.00', keyRef: newRef })).body).toMatchObject({ status: 'REJECTED', rejectionReason: 'RECIPIENT_UNAVAILABLE' });
  });

  it('AC-05: saldo insuficiente, pagador bloqueado e própria chave: as mesmas recusas persistidas, sem lançamento', async () => {
    const payload = code();
    const keyRef = await reviewed(payload);
    const before = await kit.totals(s.workspaceId);
    expect((await pay({ modality: 'PIX_COPY_PASTE', payload, amount: '500.01', keyRef })).body).toMatchObject({ status: 'REJECTED', rejectionReason: 'INSUFFICIENT_FUNDS', modality: 'PIX_COPY_PASTE' });
    const own = randomUUID();
    const ownRef = await kit.keyOf(s.payer, 'RANDOM', own);
    expect((await pay({ modality: 'PIX_QR_STATIC', payload: code(null, own), amount: '1.00', keyRef: ownRef })).body).toMatchObject({ status: 'REJECTED', rejectionReason: 'SELF_TRANSFER' });
    await h.db.client.account.update({ where: { id: s.payer.accountId }, data: { status: 'BLOCKED' } });
    expect((await pay({ modality: 'PIX_COPY_PASTE', payload, amount: '1.00', keyRef })).body).toMatchObject({ status: 'REJECTED', rejectionReason: 'PAYER_ACCOUNT_BLOCKED' });
    const after = await kit.totals(s.workspaceId);
    expect({ operations: after.operations, entries: after.entries }).toEqual({ operations: before.operations, entries: before.entries });
    expect(after.payments).toBe(before.payments + 3);
  });

  it('AC-05: bloqueio de integridade da turma: REJECTED/INTEGRITY_HOLD também por código', async () => {
    const integrity = integrityKit(h);
    const payload = code(100n);
    const keyRef = await reviewed(payload);
    const desk = await integrity.deskOf(s.workspaceId);
    await integrity.shiftBalances([[s.payee.accountId, 7n]]);
    const facilitator = await signedIn(desk.person);
    expect((await facilitator.api('POST', `/facilitator/workspaces/${s.workspaceId}/reconciliations`)).status).toBe(201);
    const before = await integrity.financial(s.workspaceId);
    expect((await pay({ modality: 'PIX_QR_STATIC', payload, amount: '1.00', keyRef })).body).toMatchObject({ status: 'REJECTED', rejectionReason: 'INTEGRITY_HOLD', modality: 'PIX_QR_STATIC' });
    expect(await integrity.financial(s.workspaceId)).toEqual(before);
  });

  it('AC-06: a mesma chave com outro valor, outra modalidade, outra keyRef ou o mesmo pedido por chave: 409', async () => {
    const payload = code();
    const keyRef = await reviewed(payload);
    const body = { modality: 'PIX_COPY_PASTE', payload, amount: '3.00', keyRef };
    expect((await pay(body, 'conflito-0001')).status).toBe(201);
    problem(await pay({ ...body, amount: '3.01' }, 'conflito-0001'), 409, 'IDEMPOTENCY_CONFLICT');
    problem(await pay({ ...body, modality: 'PIX_QR_STATIC' }, 'conflito-0001'), 409, 'IDEMPOTENCY_CONFLICT');
    problem(await pay({ ...body, keyRef: randomUUID() }, 'conflito-0001'), 409, 'IDEMPOTENCY_CONFLICT');
    problem(await pay({ keyType: 'CPF', key: s.key.value, amount: '3.00', keyRef }, 'conflito-0001'), 409, 'IDEMPOTENCY_CONFLICT');
    // O mesmo conteúdo resolvido, de um payload com outro nome de apresentação, é a mesma intenção.
    const renamed = encodeStaticBrCode({ key: s.key.value, amountCents: null, merchantName: 'OUTRO NOME' });
    expect((await pay({ ...body, payload: renamed }, 'conflito-0001')).status).toBe(200);
  });

  it('AC-06: cinco confirmações simultâneas da mesma intenção, cinco vezes: uma operação cada', async () => {
    const payload = code(100n);
    const keyRef = await reviewed(payload);
    for (let round = 0; round < 5; round += 1) {
      const key = `simultanea-${round}-${randomUUID()}`;
      const replies = await Promise.all(Array.from({ length: 5 }, () => pay({ modality: 'PIX_QR_STATIC', payload, amount: '1.00', keyRef }, key)));
      expect(replies.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 201]);
      expect(new Set(replies.map((r) => r.body['paymentId'])).size).toBe(1);
    }
    expect((await kit.totals(s.workspaceId)).operations).toBe(1 + 5);
    expect(await kit.balance(s.payee.accountId)).toBe(500n);
  });

  it('AC-07: histórico e consulta com a modalidade de cada intenção; filtros iguais', async () => {
    const payload = code();
    const keyRef = await reviewed(payload);
    const byKey = await pay({ keyType: 'CPF', key: s.key.value, amount: '1.00', keyRef });
    const copy = await pay({ modality: 'PIX_COPY_PASTE', payload, amount: '2.00', keyRef });
    const qr = await pay({ modality: 'PIX_QR_STATIC', payload, amount: '999.00', keyRef });
    const history = await me.api('GET', '/pix/payments');
    const items = history.body['items'] as Entry[];
    expect(items.map((i) => [i['paymentId'], i['modality'], i['status']])).toEqual([
      [qr.body['paymentId'], 'PIX_QR_STATIC', 'REJECTED'],
      [copy.body['paymentId'], 'PIX_COPY_PASTE', 'COMPLETED'],
      [byKey.body['paymentId'], 'PIX_KEY', 'COMPLETED'],
    ]);
    expect(((await me.api('GET', '/pix/payments?status=REJECTED')).body['items'] as Entry[]).map((i) => i['modality'])).toEqual(['PIX_QR_STATIC']);
    expect((await me.api('GET', `/pix/payments/${copy.body['paymentId'] as string}`)).body).toEqual(copy.body);
  });

  it('AC-08: código com chave de outra turma não paga nem credita lá; código inválido ou não suportado: 422 sem intenção; facilitador: 403', async () => {
    const other = await kit.scenario();
    const before = await kit.totals(s.workspaceId);
    const foreign = await pay({ modality: 'PIX_COPY_PASTE', payload: code(null, other.key.value), amount: '1.00', keyRef: other.key.id });
    expect(foreign.body).toMatchObject({ status: 'REJECTED', rejectionReason: 'RECIPIENT_CHANGED' });
    expect(await kit.balance(other.payee.accountId)).toBe(0n);
    expect((await kit.totals(other.workspaceId)).payments).toBe(0);

    const keyRef = s.key.id;
    problem(await pay({ modality: 'PIX_COPY_PASTE', payload: 'texto qualquer', amount: '1.00', keyRef }), 422, 'BRCODE_INVALID');
    problem(await pay({ modality: 'PIX_COPY_PASTE', payload: `${code().slice(0, -4)}0000`, amount: '1.00', keyRef }), 422, 'BRCODE_INVALID');
    problem(await pay({ modality: 'PIX_QR_STATIC', payload: OFFICIAL_DYNAMIC, amount: '1.00', keyRef }), 422, 'BRCODE_UNSUPPORTED');
    problem(await pay({ modality: 'PIX_QR_STATIC', payload: code(null, '00038166000105'), amount: '1.00', keyRef }), 404, 'PIX_KEY_NOT_FOUND');
    problem(await pay({ modality: 'PIX_KEY', payload: code(), amount: '1.00', keyRef }), 400, 'VALIDATION_ERROR');
    problem(await pay({ payload: code(), amount: '1.00', keyRef }), 400, 'VALIDATION_ERROR');
    const after = await kit.totals(s.workspaceId);
    expect(after).toEqual({ ...before, payments: before.payments + 1, audits: before.audits + 1 });

    const desk = await integrityKit(h).deskOf(s.workspaceId);
    problem(await pay({ modality: 'PIX_COPY_PASTE', payload: code(), amount: '1.00', keyRef }, undefined, await signedIn(desk.person)), 403, 'ACCESS_DENIED');
  });

  it('AC-08: logs de acesso com modalidade e resultado, sem payload, chave, nome ou valor', async () => {
    const payload = code(98_765n);
    const keyRef = await reviewed(payload);
    const lines: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      if (text.startsWith('{"timestamp"')) {
        lines.push(...text.split('\n').filter((line) => line !== ''));
        return true;
      }
      return original(chunk, ...(rest as []));
    }));
    let done: Reply;
    let refused: Reply;
    try {
      done = await pay({ modality: 'PIX_QR_STATIC', payload, amount: '123.45', keyRef });
      refused = await pay({ modality: 'PIX_COPY_PASTE', payload: `${payload.slice(0, -4)}0000`, amount: '987.65', keyRef });
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      spy.mockRestore();
    }
    const entries = lines.map((line) => JSON.parse(line) as Entry).filter((e) => e['event'] === 'http.request');
    const lineOf = (reply: Reply) => entries.find((e) => e['correlationId'] === reply.headers['x-correlation-id']);
    expect(lineOf(done)).toMatchObject({ status: 201, result: 'COMPLETED', modality: 'PIX_QR_STATIC', operationId: done.body['paymentId'] });
    expect(lineOf(refused)).toMatchObject({ status: 422, code: 'BRCODE_INVALID' });
    const text = lines.join('\n');
    for (const secret of [payload, payload.slice(10, 50), s.key.value, 'Pessoa Ficticia', 'NOME NO CODIGO', '987.65', '123.45', s.payee.person.email]) {
      expect(text, secret).not.toContain(secret);
    }
  });

  describe('configuração educacional', () => {
    it('código com valor pago com outro valor: vale o do pagador com configuração de outra turma; voltar ao padrão vale na operação seguinte', async () => {
      const all = { mode: 'CONTROLLED', enabledDefectIds: DEFECT_CATALOG.defects.map((d) => d.id) };
      const other = await kit.scenario();
      expect(other.workspaceId).not.toBe(s.workspaceId);
      await choose(await facilitatorOf(other.workspaceId), other.workspaceId, all);
      const payload = code(15_000n);
      const payEdited = async () => {
        const reply = await pay({ modality: 'PIX_COPY_PASTE', payload, amount: '12.34', keyRef: await reviewed(payload) });
        expect(reply.body).toMatchObject({ status: 'COMPLETED', amount: '12.34' });
        expect((await operationOf(reply.body['paymentId'] as string)).operation?.amountCents).toBe(1_234n);
      };
      await payEdited();

      const desk = await facilitatorOf(s.workspaceId);
      await choose(desk, s.workspaceId, all);
      await choose(desk, s.workspaceId, { mode: 'STUDENT', preset: { kind: 'NONE' } });
      await payEdited();
      expect([await kit.balance(s.payer.accountId), await kit.balance(s.payee.accountId)]).toEqual([50_000n - 2_468n, 2_468n]);
    });
  });
});
