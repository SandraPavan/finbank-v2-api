import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { DefectSwitch } from '../../../src/education/application/defect-switch.js';
import { DEFECT_CATALOG } from '../../../src/education/defect-catalog.js';
import type { WorkspaceAccess } from '../../../src/identity/domain/workspace-access.js';
import { normalizeKeyInput } from '../../../src/pix-key/domain/pix-key.js';
import {
  type ConfirmResult,
  PixPaymentService,
  type PixPaymentStore,
  type PreviewResult,
  type StoredPayment,
} from '../../../src/pix-payment/application/pix-payment.service.js';
import {
  decodeHistoryCursor,
  encodeHistoryCursor,
  formatAmount,
  parseHistoryQuery,
  InvalidPixPaymentRequestError,
  maskCpf,
  maskEmail,
  parseAmount,
  parseConfirmationRequest,
  parsePreviewRequest,
  paymentFingerprint,
  paymentOperationKey,
  presentRecipient,
} from '../../../src/pix-payment/domain/pix-payment.js';

const WS = '11111111-1111-4111-8111-111111111111';
const PAYER = '22222222-2222-4222-8222-222222222222';
const KEY_REF = '44444444-4444-4444-8444-444444444444';
const PAYMENT = '55555555-5555-4555-8555-555555555555';
/** Configuração educacional padrão: nenhuma variação ativa. */
const defectsOff = () => ({ isActive: vi.fn<DefectSwitch['isActive']>().mockResolvedValue(false) });
const access: WorkspaceAccess = { identityId: PAYER, workspaceId: WS, role: 'CUSTOMER' };

describe('chave digitada por quem paga', () => {
  it.each<[string, string, string | null]>([
    ['CPF', '529.982.247-25', '52998224725'],
    ['CPF', '52998224725', '52998224725'],
    ['CPF', '529.982.247-26', null],
    ['CPF', '11111111111', null],
    ['PHONE', '+55 (11) 98765-4321', '+5511987654321'],
    ['PHONE', '11987654321', '+5511987654321'],
    ['PHONE', '1133334444', null],
    ['PHONE', '+1 202 555 0100', null],
    ['EMAIL', '  Ana@Example.TEST ', 'ana@example.test'],
    ['EMAIL', 'sem-arroba', null],
    ['RANDOM', '3F2A6C1E-8B4D-4E2F-9A7C-1D2E3F4A5B6C', '3f2a6c1e-8b4d-4e2f-9a7c-1d2e3f4a5b6c'],
    ['RANDOM', '3f2a6c1e-8b4d-1e2f-9a7c-1d2e3f4a5b6c', null],
  ])('%s %j → %j', (type, raw, expected) => {
    expect(normalizeKeyInput(type as 'CPF', raw)).toBe(expected);
  });

  it('não texto ou longo demais é recusado', () => {
    expect(normalizeKeyInput('EMAIL', 42)).toBeNull();
    expect(normalizeKeyInput('EMAIL', `${'a'.repeat(250)}@x.test`)).toBeNull();
  });
});

describe('valor', () => {
  it.each([['0.01', 1n], ['150.07', 15_007n], ['9999999999999.99', 999_999_999_999_999n]])('%s vira %s centavos e volta igual', (raw, cents) => {
    expect(parseAmount(raw)).toBe(cents);
    expect(formatAmount(cents)).toBe(raw);
  });

  it.each(['0.00', '-1.00', '1', '1.5', '1.505', '1e3', '1,00', ' 1.00', '10000000000000.00', 150, null])('%j é recusado sem arredondar', (raw) => {
    expect(parseAmount(raw)).toBeNull();
  });
});

describe('pedidos', () => {
  it('prévia: chave canônica, centavos; confirmação exige keyRef', () => {
    expect(parsePreviewRequest({ keyType: 'CPF', key: '529.982.247-25', amount: '10.00' })).toEqual({ keyType: 'CPF', key: '52998224725', amountCents: 1_000n });
    expect(parseConfirmationRequest({ keyType: 'EMAIL', key: 'Ana@example.test', amount: '1.00', keyRef: KEY_REF })).toEqual({ keyType: 'EMAIL', key: 'ana@example.test', amountCents: 100n, keyRef: KEY_REF, modality: 'PIX_KEY' });
  });

  it.each<[unknown, string[]]>([
    [{ keyType: 'EVP', key: 'x', amount: '1.00' }, ['key', 'keyType']],
    [{ keyType: 'CPF', key: '123', amount: '1.00' }, ['key']],
    [{ keyType: 'CPF', key: '52998224725', amount: 1 }, ['amount']],
    [{ keyType: 'CPF', key: '52998224725', amount: '1.00', extra: true }, []],
    [[], ['amount', 'key', 'keyType']],
  ])('prévia %j recusada com %j, sem eco', (body, fields) => {
    try {
      parsePreviewRequest(body);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidPixPaymentRequestError);
      expect((error as InvalidPixPaymentRequestError).fields).toEqual(fields);
      expect((error as Error).message).not.toMatch(/52998224725/);
    }
  });

  it('confirmação sem keyRef ou com keyRef malformado', () => {
    expect(() => parseConfirmationRequest({ keyType: 'CPF', key: '52998224725', amount: '1.00' })).toThrow(InvalidPixPaymentRequestError);
    expect(() => parseConfirmationRequest({ keyType: 'CPF', key: '52998224725', amount: '1.00', keyRef: 'x' })).toThrow(InvalidPixPaymentRequestError);
  });

  it('impressão digital muda com chave, valor ou referência; chave do núcleo por pagador e chave do pedido', () => {
    const base = { keyType: 'CPF' as const, key: '52998224725', amountCents: 100n, keyRef: KEY_REF, modality: 'PIX_KEY' as const };
    const fp = paymentFingerprint(base);
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(paymentFingerprint({ ...base })).toBe(fp);
    for (const changed of [{ ...base, amountCents: 101n }, { ...base, key: '39053344705' }, { ...base, keyRef: PAYMENT }, { ...base, modality: 'PIX_COPY_PASTE' as const }, { ...base, modality: 'PIX_QR_STATIC' as const }]) {
      expect(paymentFingerprint(changed)).not.toBe(fp);
    }
    expect(paymentFingerprint({ ...base, modality: 'PIX_COPY_PASTE' })).not.toBe(paymentFingerprint({ ...base, modality: 'PIX_QR_STATIC' }));
    // Intenções gravadas antes da modalidade continuam repetíveis: o formato de PIX_KEY é o da DEV-040.
    expect(fp).toBe(createHash('sha256').update(`pix-payment|CPF|52998224725|100|${KEY_REF}`, 'utf8').digest('hex'));
    expect(paymentOperationKey(PAYER, 'chave-0001')).toMatch(/^[0-9a-f]{64}$/);
    expect(paymentOperationKey(PAYER, 'chave-0001')).not.toBe(paymentOperationKey(PAYMENT, 'chave-0001'));
  });
});

describe('apresentação do destinatário', () => {
  it('nome e CPF mascarado; sem cadastro, e-mail mascarado e nenhum documento', () => {
    expect(maskCpf('52998224725')).toBe('***.982.247-**');
    expect(maskEmail('ana.souza@example.test')).toBe('an***@example.test');
    expect(maskEmail('a@example.test')).toBe('a***@example.test');
    expect(presentRecipient({ name: 'Ana Souza', cpf: '52998224725', email: 'ana@example.test' })).toEqual({ name: 'Ana Souza', document: '***.982.247-**' });
    const seeded = presentRecipient({ name: null, cpf: null, email: 'bruno@example.test' });
    expect(seeded).toEqual({ name: 'br***@example.test', document: null });
    expect(JSON.stringify(seeded)).not.toContain('bruno@');
  });
});

describe('serviço', () => {
  const stored: StoredPayment = { id: PAYMENT, status: 'REJECTED', rejectionReason: 'INSUFFICIENT_FUNDS', keyType: 'CPF', modality: 'PIX_KEY', amountCents: 1_000n, createdAt: new Date('2026-11-30T12:00:00Z'), recipient: { name: 'Ana', cpf: '52998224725', email: 'ana@example.test' } };
  const store = (preview: PreviewResult, confirm: ConfirmResult = { kind: 'RECORDED', payment: stored, replayed: false }) => ({
    preview: vi.fn<PixPaymentStore['preview']>().mockResolvedValue(preview),
    confirm: vi.fn<PixPaymentStore['confirm']>().mockResolvedValue(confirm),
    find: vi.fn<PixPaymentStore['find']>().mockResolvedValue(stored),
    history: vi.fn<PixPaymentStore['history']>().mockResolvedValue([]),
  });

  it('prévia devolve só o necessário; recusas viram erros distinguíveis', async () => {
    const ok = new PixPaymentService(store({ kind: 'RESOLVED', keyRef: KEY_REF, recipient: { name: 'Ana', cpf: '52998224725', email: 'ana@example.test' } }), defectsOff());
    expect(await ok.preview(access, { keyType: 'CPF', key: '52998224725', amount: '10.00' })).toEqual({ keyType: 'CPF', keyRef: KEY_REF, amount: '10.00', currency: 'BRL', recipient: { name: 'Ana', document: '***.982.247-**' } });
    for (const [kind, code] of [['NO_ACCOUNT', 'NOT_FOUND'], ['PAYER_BLOCKED', 'ACCOUNT_BLOCKED'], ['NOT_FOUND', 'KEY_NOT_FOUND'], ['SELF', 'SELF_TRANSFER']] as const) {
      await expect(new PixPaymentService(store({ kind }), defectsOff()).preview(access, { keyType: 'CPF', key: '52998224725', amount: '10.00' })).rejects.toMatchObject({ code });
    }
  });

  it('confirmação valida antes do banco e passa chave do núcleo e impressão digital; recusa persistida volta como recurso', async () => {
    const s = store({ kind: 'NOT_FOUND' });
    const service = new PixPaymentService(s, defectsOff());
    await expect(service.confirm(access, undefined, {}, 'corr-0001')).rejects.toBeInstanceOf(InvalidPixPaymentRequestError);
    expect(s.confirm).not.toHaveBeenCalled();
    const body = { keyType: 'CPF', key: '52998224725', amount: '10.00', keyRef: KEY_REF };
    const result = await service.confirm(access, 'chave-0001', body, 'corr-0001');
    const request = { keyType: 'CPF' as const, key: '52998224725', amountCents: 1_000n, keyRef: KEY_REF, modality: 'PIX_KEY' as const };
    expect(s.confirm).toHaveBeenCalledWith(access, { request, idempotencyKey: 'chave-0001', fingerprint: paymentFingerprint(request), operationKey: paymentOperationKey(PAYER, 'chave-0001') }, 'corr-0001');
    expect(result).toEqual({ replayed: false, payment: { paymentId: PAYMENT, status: 'REJECTED', rejectionReason: 'INSUFFICIENT_FUNDS', modality: 'PIX_KEY', keyType: 'CPF', amount: '10.00', currency: 'BRL', recipient: { name: 'Ana', document: '***.982.247-**' }, createdAt: '2026-11-30T12:00:00.000Z' } });
    for (const [kind, code] of [['DENIED', 'ACCESS_LOST'], ['ARCHIVED', 'WORKSPACE_ARCHIVED'], ['NO_ACCOUNT', 'NOT_FOUND'], ['CONFLICT', 'IDEMPOTENCY_CONFLICT']] as const) {
      await expect(new PixPaymentService(store({ kind: 'NOT_FOUND' }, { kind }), defectsOff()).confirm(access, 'chave-0001', body, 'c')).rejects.toMatchObject({ code });
    }
  });

  it('prévia e confirmação por chave consultam a configuração educacional da turma do acesso, na operação declarada', async () => {
    const defects = defectsOff();
    const service = new PixPaymentService(store({ kind: 'RESOLVED', keyRef: KEY_REF, recipient: { name: 'Ana', cpf: '52998224725', email: 'ana@example.test' } }), defects);
    await service.preview(access, { keyType: 'CPF', key: '52998224725', amount: '10.00' });
    await service.confirm(access, 'chave-0001', { keyType: 'CPF', key: '52998224725', amount: '10.00', keyRef: KEY_REF }, 'c');
    const calls = defects.isActive.mock.calls as [{ workspaceId: string }, string, string][];
    expect(calls.map(([scope, operation]) => [scope, operation])).toEqual([
      [{ workspaceId: WS }, 'PIX_PAYMENT_PREVIEW'],
      [{ workspaceId: WS }, 'PIX_PAYMENT_CONFIRM'],
    ]);
    for (const [, , id] of calls) {
      expect(DEFECT_CATALOG.defects.map((d) => d.id)).toContain(id);
    }
  });

  it('com a configuração padrão, formas equivalentes da chave chegam à resolução na forma canônica', async () => {
    const s = store({ kind: 'RESOLVED', keyRef: KEY_REF, recipient: { name: 'Ana', cpf: '52998224725', email: 'ana@example.test' } });
    const service = new PixPaymentService(s, defectsOff());
    await service.preview(access, { keyType: 'CPF', key: '529.982.247-25', amount: '10.00' });
    await service.preview(access, { keyType: 'EMAIL', key: ' Ana@Example.TEST ', amount: '10.00' });
    await service.preview(access, { keyType: 'PHONE', key: '(11) 98765-4321', amount: '10.00' });
    expect(s.preview.mock.calls.map(([, , request]) => request.key)).toEqual(['52998224725', 'ana@example.test', '+5511987654321']);
    await service.confirm(access, 'chave-0001', { keyType: 'EMAIL', key: 'ANA@example.test', amount: '10.00', keyRef: KEY_REF }, 'c');
    expect(s.confirm.mock.calls[0]?.[1].request.key).toBe('ana@example.test');
  });

  it('consulta: malformado é 404 sem ir ao banco; usa só o pagador do acesso', async () => {
    const s = store({ kind: 'NOT_FOUND' });
    const service = new PixPaymentService(s, defectsOff());
    await expect(service.find(access, 'x')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(s.find).not.toHaveBeenCalled();
    await service.find(access, PAYMENT);
    expect(s.find).toHaveBeenCalledWith(WS, PAYER, PAYMENT);
  });
});

describe('histórico: parâmetros e cursor', () => {
  it('padrões e valores aceitos', () => {
    expect(parseHistoryQuery({})).toEqual({ limit: 20, after: null, status: null, period: { from: null, to: null } });
    const cursor = encodeHistoryCursor({ createdAt: new Date('2026-11-30T12:00:00.000Z'), paymentId: PAYMENT });
    expect(cursor).toBe(`p1.${Date.parse('2026-11-30T12:00:00.000Z')}.${PAYMENT}`);
    expect(parseHistoryQuery({ limit: '100', cursor, status: 'REJECTED', from: '2026-11-01', to: '2026-11-30' })).toEqual({
      limit: 100, after: { createdAt: new Date('2026-11-30T12:00:00.000Z'), paymentId: PAYMENT }, status: 'REJECTED', period: { from: '2026-11-01', to: '2026-11-30' },
    });
  });

  it.each<[Record<string, unknown>, string[]]>([
    [{ limit: '0' }, ['limit']],
    [{ limit: '101' }, ['limit']],
    [{ limit: '01' }, ['limit']],
    [{ cursor: 's1.1.x' }, ['cursor']],
    [{ status: 'PENDING' }, ['status']],
    [{ status: ['COMPLETED', 'REJECTED'] }, ['status']],
    [{ from: '2026-02-30' }, ['from']],
    [{ from: '2026-12-01', to: '2026-11-30' }, ['from', 'to']],
    [{ from: '2025-01-01', to: '2026-01-02' }, ['from', 'to']],
    [{ payerId: PAYER }, []],
  ])('%j recusado com %j', (query, fields) => {
    try {
      parseHistoryQuery(query);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidPixPaymentRequestError);
      expect((error as InvalidPixPaymentRequestError).fields).toEqual(fields);
    }
  });

  it('cursor fora do formato ou de instante impossível é recusado', () => {
    expect(decodeHistoryCursor(`p1.99999999999999999.${PAYMENT}`)).toBeNull();
    expect(decodeHistoryCursor(`p2.1.${PAYMENT}`)).toBeNull();
  });

  it('serviço pede um a mais e devolve o cursor só quando há continuação', async () => {
    const at = (iso: string, id: string): StoredPayment => ({ id, status: 'COMPLETED', rejectionReason: null, keyType: 'CPF', modality: 'PIX_KEY', amountCents: 100n, createdAt: new Date(iso), recipient: null });
    const rows = [at('2026-11-30T12:00:00.000Z', PAYMENT), at('2026-11-30T11:00:00.000Z', KEY_REF), at('2026-11-30T10:00:00.000Z', PAYER)];
    const fake = { preview: vi.fn<PixPaymentStore['preview']>(), confirm: vi.fn<PixPaymentStore['confirm']>(), find: vi.fn<PixPaymentStore['find']>(), history: vi.fn<PixPaymentStore['history']>().mockResolvedValue(rows) };
    const page = await new PixPaymentService(fake, defectsOff()).history(access, { limit: '2', status: 'COMPLETED', from: '2026-11-30' });
    expect(fake.history).toHaveBeenCalledWith(WS, PAYER, 3, null, 'COMPLETED', { from: '2026-11-30', to: null });
    expect(page.items.map((i) => i.paymentId)).toEqual([PAYMENT, KEY_REF]);
    expect(page.nextCursor).toBe(encodeHistoryCursor({ createdAt: new Date('2026-11-30T11:00:00.000Z'), paymentId: KEY_REF }));
    fake.history.mockResolvedValue(rows.slice(0, 1));
    expect((await new PixPaymentService(fake, defectsOff()).history(access, {})).nextCursor).toBeNull();
  });
});
