// BR Code estático por HTTP: PactumJS, contrato OpenAPI conferido em cada resposta, PostgreSQL real e duas turmas.
// Geração e interpretação sem efeito, resolução interna no workspace, robustez do parser e sigilo de logs e spans.
import { randomUUID } from 'node:crypto';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { crc16, decodeStaticBrCode, encodeStaticBrCode } from '../../../src/br-code/domain/br-code.js';
import { DEFECT_CATALOG } from '../../../src/education/defect-catalog.js';
import { FilteringSpanProcessor } from '../../../src/observability/attribute-filter.js';
import { Browser, type Reply, startApp } from '../authentication/http-support.js';
import { type AuthHarness, authHarness, PASSWORD, type Person } from '../authentication/support.js';
import { paymentKit, type Scenario } from '../pix-payment/support.js';
import { neighbour, openAccount, syntheticCpf } from '../pix-key/support.js';

const OFFICIAL_STATIC =
  '00020126580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-4266554400005204000053039865802BR5913Fulano de Tal6008BRASILIA62070503***63041D3D';
const OFFICIAL_DYNAMIC =
  '00020101021226700014br.gov.bcb.pix2548pix.example.com/8b3da2f39a4140d1a91abd93113bd4415204000053039865802BR5913Fulano de Tal6008BRASILIA62070503***630464E4';
const REGISTERED_NAME = 'Pessoa Ficticia de Teste';

const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new FilteringSpanProcessor(new SimpleSpanProcessor({ exporter }))] });
const manager = new AsyncLocalStorageContextManager();

type Entry = Record<string, unknown>;

describe('BR Code estático por HTTP (PactumJS, PostgreSQL real)', () => {
  let h: AuthHarness;
  let server: { app: NestExpressApplication; url: string };
  let kit: ReturnType<typeof paymentKit>;
  let s: Scenario;
  let me: Browser;

  const generate = (body: unknown, browser: Browser = me) => browser.api('POST', '/pix/br-codes/generate', body);
  const interpret = (body: unknown, browser: Browser = me) => browser.api('POST', '/pix/br-codes/interpret', body);
  /** Código do recebedor, montado pelo mesmo codec da geração (o recebedor dos cenários não faz login). */
  const payeeCode = (amountCents: bigint | null = null, merchantName = 'PESSOA FICTICIA DE TESTE') => encodeStaticBrCode({ key: s.key.value, amountCents, merchantName });

  function problem(reply: Reply, status: number, code: string): void {
    expect({ status: reply.status, code: reply.body['code'] }).toEqual({ status, code });
  }

  async function signedIn(person: Person): Promise<Browser> {
    const browser = new Browser(server.url);
    expect((await browser.login(person, PASSWORD)).status).toBe(200);
    return browser;
  }

  /** Contagens que não podem mudar: núcleo financeiro, intenções, chaves e auditoria da turma. */
  async function snapshot(workspaceId: string) {
    return {
      ...(await kit.totals(workspaceId)),
      keys: await h.db.client.pixKey.count({ where: { workspaceId } }),
      allAudits: await h.db.client.auditRecord.count({ where: { workspaceId } }),
    };
  }

  /** Cadastro aprovado com o nome informado (o cadastro decidido é imutável no banco). */
  async function registered(person: Person, name: string, cpf = syntheticCpf()): Promise<string> {
    await h.db.client.onboardingRequest.create({
      data: {
        workspaceId: person.workspaceId ?? '', status: 'APPROVED', name, cpf, birthDate: new Date('1990-01-01'), email: person.email, phone: '11987654321',
        passwordHash: `$argon2id$v=19$m=19456,t=2,p=1$${'A'.repeat(22)}$${'A'.repeat(43)}`, businessDate: new Date('2026-01-01'), clockRevision: 0,
        identityId: person.id, decidedAt: new Date(),
      },
    });
    return cpf;
  }

  /** Cliente novo com senha, conta e (opcionalmente) cadastro aprovado com o nome informado, numa turma própria. */
  async function customerNamed(name: string | null): Promise<{ person: Person; browser: Browser; accountId: string }> {
    const person = await h.customer();
    const accountId = await openAccount(h, person);
    if (name !== null) {
      await registered(person, name);
    }
    return { person, browser: await signedIn(person), accountId };
  }

  /** Chave do próprio pagador, gravada pelo dono do banco. */
  async function ownKey(type: 'CPF' | 'EMAIL' | 'RANDOM', value: string): Promise<string> {
    return kit.keyOf(s.payer, type, value);
  }

  beforeAll(async () => {
    context.setGlobalContextManager(manager.enable());
    trace.setGlobalTracerProvider(provider);
    h = await authHarness();
    // Ambiente que permite todo o catálogo: a configuração de outra turma pode ligar qualquer variante.
    server = await startApp({ COOKIE_TRANSPORT: 'local-http', LOG_LEVEL: 'info', FINBANK_ENVIRONMENT: 'ISOLATED' });
    kit = paymentKit(h);
  });

  beforeEach(async () => {
    s = await kit.scenario({ payerBalance: 10_000n });
    me = await signedIn(s.payer.person);
  });

  afterAll(async () => {
    await server?.app.close();
    await h?.close();
    await provider.shutdown();
    trace.disable();
    context.disable();
  });


  describe('configuração educacional', () => {
    const choose = async (browser: Browser, workspaceId: string, configuration: unknown) => {
      const flags = `/facilitator/workspaces/${workspaceId}/flags`;
      const base = (await browser.api('GET', flags)).body['revision'];
      expect((await browser.api('PATCH', flags, { baseRevision: base, configuration })).status).toBe(200);
    };
    const deskOf = async (workspaceId: string) => {
      const facilitator = await h.facilitator();
      await h.db.client.workspaceMembership.create({ data: { workspaceId, identityId: facilitator.id, role: 'FACILITATOR', status: 'ACTIVE' } });
      return signedIn(facilitator);
    };

    it('código alterado e código não suportado continuam recusados com configuração de outra turma; voltar ao padrão vale na leitura seguinte', async () => {
      const other = await kit.scenario();
      expect(other.workspaceId).not.toBe(s.workspaceId);
      await choose(await deskOf(other.workspaceId), other.workspaceId, { mode: 'CONTROLLED', enabledDefectIds: DEFECT_CATALOG.defects.map((d) => d.id) });
      const valid = payeeCode(null, 'LOJA FICTICIA');
      const changed = valid.replace('LOJA FICTICIA', 'LOJA FICTICIO');
      const check = async () => {
        expect((await interpret({ payload: valid })).status).toBe(200);
        problem(await interpret({ payload: changed }), 422, 'BRCODE_INVALID');
        problem(await interpret({ payload: OFFICIAL_DYNAMIC }), 422, 'BRCODE_UNSUPPORTED');
      };
      await check();
      const desk = await deskOf(s.workspaceId);
      await choose(desk, s.workspaceId, { mode: 'CONTROLLED', enabledDefectIds: DEFECT_CATALOG.defects.map((d) => d.id) });
      await choose(desk, s.workspaceId, { mode: 'STUDENT', preset: { kind: 'NONE' } });
      await check();
    });
  });
  describe('geração', () => {
    it('da própria chave ativa, com e sem valor: payload estático que interpreta para a mesma chave; nada gravado', async () => {
      const keyId = await ownKey('CPF', s.payer.cpf ?? '');
      const before = await snapshot(s.workspaceId);
      const withAmount = await generate({ keyId, amount: '150.07' });
      expect(withAmount.status).toBe(200);
      const payload = withAmount.body['payload'] as string;
      expect(withAmount.body).toEqual({ payload, keyType: 'CPF', key: s.payer.cpf, amount: '150.07', merchantName: 'PESSOA FICTICIA DE TESTE', merchantCity: 'SAO PAULO' });
      expect(typeof payload).toBe('string');
      expect(decodeStaticBrCode(payload)).toEqual({ keyType: 'CPF', key: s.payer.cpf, amountCents: 15_007n });
      expect(payload).toContain('0014br.gov.bcb.pix');
      expect(payload).toContain('6009SAO PAULO');
      expect(payload).toContain('62070503***');
      expect(payload).not.toMatch(/^000201010/);

      const open = await generate({ keyId });
      expect(open.body).toMatchObject({ amount: null });
      expect(decodeStaticBrCode(open.body['payload'] as string).amountCents).toBeNull();
      // Determinística (D31): a mesma chave e o mesmo valor geram o mesmo código.
      expect((await generate({ keyId, amount: '150.07' })).body['payload']).toBe(payload);
      expect(await snapshot(s.workspaceId)).toEqual(before);
    });

    it('nome do cadastro sem acentos, em maiúsculas e cortado em 25; sem cadastro aprovado, o e-mail mascarado', async () => {
      const accented = await customerNamed('José da Conceição Ferreira Lima');
      const accentedKey = await kit.keyOf({ person: accented.person, accountId: accented.accountId, cpf: null }, 'RANDOM', randomUUID());
      expect((await generate({ keyId: accentedKey }, accented.browser)).body['merchantName']).toBe('JOSE DA CONCEICAO FERREIR');
      const unnamed = await customerNamed(null);
      const unnamedKey = await kit.keyOf({ person: unnamed.person, accountId: unnamed.accountId, cpf: null }, 'RANDOM', randomUUID());
      const reply = await generate({ keyId: unnamedKey }, unnamed.browser);
      const email = unnamed.person.email;
      expect(reply.body['merchantName']).toBe(`${email.slice(0, 2)}***@${email.slice(email.lastIndexOf('@') + 1)}`.toUpperCase().slice(0, 25));
      expect(reply.text).not.toContain(email);
      expect(reply.text).not.toContain(email.toUpperCase());
    });

    it('chave alheia, excluída, inexistente ou de outra turma: 404', async () => {
      const other = await kit.scenario();
      const deleted = await ownKey('RANDOM', randomUUID());
      await h.db.client.pixKey.update({ where: { id: deleted }, data: { status: 'DELETED', deletedAt: new Date() } });
      for (const keyId of [s.key.id, deleted, randomUUID(), other.key.id]) {
        problem(await generate({ keyId }), 404, 'PIX_KEY_NOT_FOUND');
      }
    });

    it('conta bloqueada 409; turma arquivada 409', async () => {
      const keyId = await ownKey('RANDOM', randomUUID());
      await h.db.client.account.update({ where: { id: s.payer.accountId }, data: { status: 'BLOCKED' } });
      problem(await generate({ keyId }), 409, 'ACCOUNT_BLOCKED');
      await h.db.client.account.update({ where: { id: s.payer.accountId }, data: { status: 'ACTIVE' } });
      await h.db.client.workspace.update({ where: { id: s.workspaceId }, data: { status: 'ARCHIVED' } });
      problem(await generate({ keyId }), 409, 'WORKSPACE_ARCHIVED');
    });

    it('chave que não cabe no BR Code: 422 controlado, sem truncar', async () => {
      const keyId = await ownKey('EMAIL', `${'a'.repeat(40)}@${'b'.repeat(29)}.example`);
      problem(await generate({ keyId }), 422, 'BRCODE_KEY_NOT_REPRESENTABLE');
    });

    it.each<[string, Record<string, unknown>, string[]]>([
      ['keyId ausente', { keyId: undefined }, ['keyId']],
      ['keyId fora do formato', { keyId: 'abc' }, ['keyId']],
      ['valor zero', { amount: '0.00' }, ['amount']],
      ['valor com uma casa', { amount: '1.5' }, ['amount']],
      ['valor acima da tag 54', { amount: '10000000000.00' }, ['amount']],
      ['valor como número JSON', { amount: 10 }, ['amount']],
      ['campo extra', { name: 'Nome escolhido pelo cliente' }, []],
    ])('%s: 400 sem eco', async (_label, change, fields) => {
      const keyId = await ownKey('RANDOM', randomUUID());
      const reply = await generate({ keyId, ...change });
      problem(reply, 400, 'VALIDATION_ERROR');
      expect(reply.body['errors'] ?? []).toEqual(fields.map((field) => ({ field })));
    });
  });

  describe('interpretação', () => {
    it('resolve o destinatário internamente: nome do cadastro, CPF mascarado, valor sugerido e keyRef; nada gravado nem movimentado', async () => {
      const before = await snapshot(s.workspaceId);
      const reply = await interpret({ payload: payeeCode(15_000n) });
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({
        modality: 'STATIC', keyType: 'CPF', keyRef: s.key.id, amount: '150.00', currency: 'BRL',
        recipient: { name: REGISTERED_NAME, document: `***.${s.key.value.slice(3, 6)}.${s.key.value.slice(6, 9)}-**` },
      });
      expect(reply.text).not.toContain(s.key.value);
      expect(reply.text).not.toContain(s.payee.accountId);
      expect((await interpret({ payload: payeeCode() })).body['amount']).toBeNull();
      expect(await snapshot(s.workspaceId)).toEqual(before);
      expect(await kit.balance(s.payer.accountId)).toBe(10_000n);
    });

    it('controle: nome forjado no código não aparece; a revisão mostra o nome do cadastro', async () => {
      const reply = await interpret({ payload: payeeCode(null, 'NOME FORJADO NO CODIGO') });
      expect(reply.body['recipient']).toMatchObject({ name: REGISTERED_NAME });
      expect(reply.text).not.toContain('FORJADO');
    });

    it('L10: chave excluída não resolve; recadastrada por outra pessoa, resolve para o titular atual', async () => {
      const payload = payeeCode(1_000n);
      await h.db.client.pixKey.update({ where: { id: s.key.id }, data: { status: 'DELETED', deletedAt: new Date() } });
      problem(await interpret({ payload }), 404, 'PIX_KEY_NOT_FOUND');
      const third = await neighbour(h, s.payer.person);
      const thirdAccount = await openAccount(h, third);
      const thirdCpf = await registered(third, 'Outra Pessoa Ficticia');
      const reborn = await kit.keyOf({ person: third, accountId: thirdAccount, cpf: thirdCpf }, 'CPF', s.key.value);
      const reply = await interpret({ payload });
      expect(reply.body).toMatchObject({ keyRef: reborn, recipient: { name: 'Outra Pessoa Ficticia', document: `***.${thirdCpf.slice(3, 6)}.${thirdCpf.slice(6, 9)}-**` } });
    });

    it('própria chave: 422, com o código gerado pela própria API', async () => {
      const keyId = await ownKey('RANDOM', randomUUID());
      const generated = await generate({ keyId, amount: '5.00' });
      problem(await interpret({ payload: generated.body['payload'] }), 422, 'PIX_SELF_TRANSFER_NOT_ALLOWED');
    });

    it('isolamento: código gerado em outra turma não resolve (404), mesmo com a mesma chave existindo lá', async () => {
      const other = await kit.scenario();
      const otherPayer = await signedIn(other.payer.person);
      const otherKey = await kit.keyOf(other.payer, 'RANDOM', randomUUID());
      const foreign = await generate({ keyId: otherKey, amount: '1.00' }, otherPayer);
      expect(foreign.status).toBe(200);
      problem(await interpret({ payload: foreign.body['payload'] }), 404, 'PIX_KEY_NOT_FOUND');
      problem(await interpret({ payload: encodeStaticBrCode({ key: other.key.value, amountCents: null, merchantName: 'X' }) }), 404, 'PIX_KEY_NOT_FOUND');
    });

    it('destinatário bloqueado ou indisponível: 404; pagador bloqueado: 409; turma arquivada: recusa', async () => {
      const payload = payeeCode();
      await h.db.client.account.update({ where: { id: s.payee.accountId }, data: { status: 'BLOCKED' } });
      problem(await interpret({ payload }), 404, 'PIX_KEY_NOT_FOUND');
      await h.db.client.account.update({ where: { id: s.payee.accountId }, data: { status: 'ACTIVE' } });
      await h.db.client.account.update({ where: { id: s.payer.accountId }, data: { status: 'BLOCKED' } });
      problem(await interpret({ payload }), 409, 'ACCOUNT_BLOCKED');
      await h.db.client.account.update({ where: { id: s.payer.accountId }, data: { status: 'ACTIVE' } });
      await h.db.client.workspace.update({ where: { id: s.workspaceId }, data: { status: 'ARCHIVED' } });
      problem(await interpret({ payload }), 409, 'WORKSPACE_ARCHIVED');
    });

    it('formato do padrão sem chave no FinBank (exemplo oficial, CNPJ): 404; dinâmico oficial: não suportado', async () => {
      problem(await interpret({ payload: OFFICIAL_STATIC }), 404, 'PIX_KEY_NOT_FOUND');
      problem(await interpret({ payload: encodeStaticBrCode({ key: '00038166000105', amountCents: null, merchantName: 'X' }) }), 404, 'PIX_KEY_NOT_FOUND');
      problem(await interpret({ payload: OFFICIAL_DYNAMIC }), 422, 'BRCODE_UNSUPPORTED');
    });

    it('payloads malformados, truncados, gigantes ou com controle: recusa tipada, nunca 500, sem eco', async () => {
      const good = payeeCode(1_000n);
      const wrongCrc = `${good.slice(0, -4)}${good.slice(-4) === 'FFFF' ? '0000' : 'FFFF'}`;
      const cases = ['qualquer texto', good.slice(0, 40), wrongCrc, 'x'.repeat(9_000), `${good.slice(0, 60)}\u0000${good.slice(61)}`, '😀'.repeat(50), ''];
      for (const payload of cases) {
        const reply = await interpret({ payload });
        problem(reply, 422, 'BRCODE_INVALID');
        expect(reply.text).not.toContain(s.key.value);
      }
      const otherCurrency = (() => {
        const body = good.slice(0, -8).replace('5303986', '5303840');
        return `${body}6304${crc16(`${body}6304`)}`;
      })();
      problem(await interpret({ payload: otherCurrency }), 422, 'BRCODE_UNSUPPORTED');
      problem(await interpret({ payload: 'y'.repeat(11_000) }), 413, 'PAYLOAD_TOO_LARGE');
      problem(await interpret({ payload: 123 }), 400, 'VALIDATION_ERROR');
      problem(await interpret({ payload: good, keyRef: s.key.id }), 400, 'VALIDATION_ERROR');
      problem(await interpret([good]), 400, 'VALIDATION_ERROR');
    });
  });

  it('facilitador não gera nem interpreta como pagador: 403', async () => {
    const facilitator = await h.facilitator();
    await h.db.client.workspaceMembership.create({ data: { workspaceId: s.workspaceId, identityId: facilitator.id, role: 'FACILITATOR', status: 'ACTIVE' } });
    const desk = await signedIn(facilitator);
    problem(await generate({ keyId: s.key.id }, desk), 403, 'ACCESS_DENIED');
    problem(await interpret({ payload: payeeCode() }, desk), 403, 'ACCESS_DENIED');
  });

  it('sigilo: logs de acesso e spans com resultado e código, sem payload, chave, nome ou valor', async () => {
    const keyId = await ownKey('RANDOM', randomUUID());
    const ownValue = (await h.db.client.pixKey.findUniqueOrThrow({ where: { id: keyId } })).value;
    const payload = payeeCode(98_765n);
    const lines: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    exporter.reset();
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      if (text.startsWith('{"timestamp"')) {
        lines.push(...text.split('\n').filter((line) => line !== ''));
        return true;
      }
      return original(chunk, ...(rest as []));
    }));
    let generated: Reply;
    let resolved: Reply;
    let refused: Reply;
    let unsupported: Reply;
    try {
      generated = await generate({ keyId, amount: '987.65' });
      resolved = await interpret({ payload });
      refused = await interpret({ payload: `${payload.slice(0, -4)}0000` });
      unsupported = await interpret({ payload: OFFICIAL_DYNAMIC });
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      spy.mockRestore();
    }
    const entries = lines.map((line) => JSON.parse(line) as Entry).filter((e) => e['event'] === 'http.request');
    const lineOf = (reply: Reply) => entries.find((e) => e['correlationId'] === reply.headers['x-correlation-id']);
    expect(lineOf(generated)).toMatchObject({ route: '/api/v1/pix/br-codes/generate', status: 200, result: 'GENERATED' });
    expect(lineOf(resolved)).toMatchObject({ route: '/api/v1/pix/br-codes/interpret', status: 200, result: 'RESOLVED' });
    expect(lineOf(refused)).toMatchObject({ status: 422, result: 'REJECTED', code: 'BRCODE_INVALID' });
    expect(lineOf(unsupported)).toMatchObject({ status: 422, result: 'REJECTED', code: 'BRCODE_UNSUPPORTED' });

    const spans = exporter.getFinishedSpans().filter((span) => span.name.startsWith('brcode.'));
    expect(spans.map((span) => span.name).sort()).toEqual(['brcode.generate', 'brcode.interpret', 'brcode.interpret', 'brcode.interpret']);
    expect(spans.filter((span) => span.attributes['finbank.result'] === 'ERROR').map((span) => span.attributes['finbank.code']).sort()).toEqual(['BRCODE_INVALID', 'BRCODE_UNSUPPORTED']);

    const exported = JSON.stringify(lines) + JSON.stringify(exporter.getFinishedSpans().map((span) => ({ name: span.name, attributes: span.attributes, events: span.events })));
    const secrets = [
      payload, payload.slice(10, 50), (generated.body['payload'] as string).slice(10, 50), s.key.value, ownValue, REGISTERED_NAME, 'PESSOA FICTICIA', '987.65',
      s.payer.person.email, s.payee.person.email,
    ];
    for (const secret of secrets) {
      expect(exported, secret).not.toContain(secret);
    }
  });
});
