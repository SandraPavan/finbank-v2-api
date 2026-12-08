import { describe, expect, it, vi } from 'vitest';
import { BrCodeError, encodeStaticBrCode } from '../../../src/br-code/domain/br-code.js';
import type { DefectSwitch } from '../../../src/education/application/defect-switch.js';
import { DEFECT_CATALOG } from '../../../src/education/defect-catalog.js';
import type { WorkspaceAccess } from '../../../src/identity/domain/workspace-access.js';
import { PixPaymentService, type PixPaymentStore, type StoredPayment } from '../../../src/pix-payment/application/pix-payment.service.js';
import { InvalidPixPaymentRequestError, parsePaymentConfirmation, paymentFingerprint, paymentOperationKey } from '../../../src/pix-payment/domain/pix-payment.js';

const WS = '11111111-1111-4111-8111-111111111111';
const PAYER = '22222222-2222-4222-8222-222222222222';
const KEY_REF = '44444444-4444-4444-8444-444444444444';
const PAYMENT = '55555555-5555-4555-8555-555555555555';
const CPF = '52998224725';
/** Configuração educacional padrão: nenhuma variação ativa. */
const defectsOff = () => ({ isActive: vi.fn<DefectSwitch['isActive']>().mockResolvedValue(false) });
const access: WorkspaceAccess = { identityId: PAYER, workspaceId: WS, role: 'CUSTOMER' };
const CODE = encodeStaticBrCode({ key: CPF, amountCents: 15_000n, merchantName: 'NOME DO CODIGO' });

function fields(work: () => unknown): string[] {
  try {
    work();
  } catch (error) {
    if (error instanceof InvalidPixPaymentRequestError) {
      return [...error.fields];
    }
    throw error;
  }
  return ['ACCEPTED'];
}

describe('formato da confirmação', () => {
  it('por chave continua igual, com modalidade PIX_KEY', () => {
    expect(parsePaymentConfirmation({ keyType: 'CPF', key: '529.982.247-25', amount: '1.00', keyRef: KEY_REF })).toEqual({
      form: 'KEY', request: { keyType: 'CPF', key: CPF, amountCents: 100n, keyRef: KEY_REF, modality: 'PIX_KEY' },
    });
  });

  it('por BR Code: modalidade declarada, payload, valor do pagador e keyRef', () => {
    for (const modality of ['PIX_COPY_PASTE', 'PIX_QR_STATIC'] as const) {
      expect(parsePaymentConfirmation({ modality, payload: CODE, amount: '149.99', keyRef: KEY_REF })).toEqual({
        form: 'CODE', request: { modality, payload: CODE, amountCents: 14_999n, keyRef: KEY_REF },
      });
    }
  });

  it.each<[string, Record<string, unknown>, string[]]>([
    ['modalidade ausente', { payload: CODE, amount: '1.00', keyRef: KEY_REF }, ['modality']],
    ['modalidade PIX_KEY com payload', { modality: 'PIX_KEY', payload: CODE, amount: '1.00', keyRef: KEY_REF }, ['modality']],
    ['modalidade desconhecida', { modality: 'BOLETO', payload: CODE, amount: '1.00', keyRef: KEY_REF }, ['modality']],
    ['payload ausente', { modality: 'PIX_QR_STATIC', amount: '1.00', keyRef: KEY_REF }, ['payload']],
    ['payload não texto', { modality: 'PIX_QR_STATIC', payload: 1, amount: '1.00', keyRef: KEY_REF }, ['payload']],
    ['valor ausente (código sem valor exige o do pagador)', { modality: 'PIX_COPY_PASTE', payload: CODE, keyRef: KEY_REF }, ['amount']],
    ['valor zero', { modality: 'PIX_COPY_PASTE', payload: CODE, amount: '0.00', keyRef: KEY_REF }, ['amount']],
    ['keyRef ausente', { modality: 'PIX_COPY_PASTE', payload: CODE, amount: '1.00' }, ['keyRef']],
    ['campos dos dois formatos', { modality: 'PIX_COPY_PASTE', payload: CODE, amount: '1.00', keyRef: KEY_REF, keyType: 'CPF' }, []],
    ['modalidade junto do formato por chave', { keyType: 'CPF', key: CPF, amount: '1.00', keyRef: KEY_REF, modality: 'PIX_KEY' }, ['modality', 'payload']],
  ])('%s: 400', (_label, body, expected) => {
    expect(fields(() => parsePaymentConfirmation(body))).toEqual(expected);
  });
});

describe('confirmação por BR Code no serviço', () => {
  const stored: StoredPayment = { id: PAYMENT, status: 'COMPLETED', rejectionReason: null, keyType: 'CPF', modality: 'PIX_QR_STATIC', amountCents: 14_999n, createdAt: new Date('2026-12-02T12:00:00Z'), recipient: null };
  const store = () => ({
    preview: vi.fn<PixPaymentStore['preview']>(),
    confirm: vi.fn<PixPaymentStore['confirm']>().mockResolvedValue({ kind: 'RECORDED', payment: stored, replayed: false }),
    find: vi.fn<PixPaymentStore['find']>(),
    history: vi.fn<PixPaymentStore['history']>(),
  });

  it('interpreta o payload de novo e entrega à transação a chave do código, o valor do pagador e a modalidade', async () => {
    const s = store();
    const result = await new PixPaymentService(s, defectsOff()).confirm(access, 'chave-0001', { modality: 'PIX_QR_STATIC', payload: CODE, amount: '149.99', keyRef: KEY_REF }, 'corr');
    const request = { keyType: 'CPF' as const, key: CPF, amountCents: 14_999n, keyRef: KEY_REF, modality: 'PIX_QR_STATIC' as const };
    expect(s.confirm).toHaveBeenCalledWith(access, { request, idempotencyKey: 'chave-0001', fingerprint: paymentFingerprint(request), operationKey: paymentOperationKey(PAYER, 'chave-0001') }, 'corr');
    expect(result.payment).toMatchObject({ modality: 'PIX_QR_STATIC', amount: '149.99' });
  });

  it('o payload não entra na chave do núcleo nem na impressão digital: o mesmo código com outra chave de pedido é outra intenção', async () => {
    const s = store();
    const service = new PixPaymentService(s, defectsOff());
    const body = { modality: 'PIX_COPY_PASTE', payload: CODE, amount: '1.00', keyRef: KEY_REF };
    await service.confirm(access, 'chave-0001', body, 'c');
    await service.confirm(access, 'chave-0002', body, 'c');
    const [first, second] = s.confirm.mock.calls.map(([, input]) => input);
    expect(first?.operationKey).not.toBe(second?.operationKey);
    expect(first?.fingerprint).toBe(second?.fingerprint);
    const sameKeyOtherName = encodeStaticBrCode({ key: CPF, amountCents: 15_000n, merchantName: 'OUTRO NOME' });
    await service.confirm(access, 'chave-0003', { ...body, payload: sameKeyOtherName }, 'c');
    expect(s.confirm.mock.calls[2]?.[1].fingerprint).toBe(first?.fingerprint);
  });

  it('código com valor: consulta a configuração educacional da turma do acesso na confirmação; com o padrão, vale o valor do pagador', async () => {
    const s = store();
    const defects = defectsOff();
    await new PixPaymentService(s, defects).confirm(access, 'chave-0001', { modality: 'PIX_QR_STATIC', payload: CODE, amount: '149.99', keyRef: KEY_REF }, 'corr');
    const calls = defects.isActive.mock.calls as [{ workspaceId: string }, string, string][];
    expect(calls.map(([scope, operation]) => [scope, operation])).toEqual([[{ workspaceId: WS }, 'PIX_PAYMENT_CONFIRM']]);
    expect(DEFECT_CATALOG.defects.map((d) => d.id)).toContain(calls[0]?.[2]);
    expect(s.confirm.mock.calls[0]?.[1].request.amountCents).toBe(14_999n);
  });

  it('código sem valor não consulta a configuração educacional', async () => {
    const defects = defectsOff();
    const open = encodeStaticBrCode({ key: CPF, amountCents: null, merchantName: 'SEM VALOR' });
    await new PixPaymentService(store(), defects).confirm(access, 'chave-0001', { modality: 'PIX_COPY_PASTE', payload: open, amount: '12.00', keyRef: KEY_REF }, 'corr');
    expect(defects.isActive).not.toHaveBeenCalled();
  });

  it('falha na consulta da configuração educacional: o pagamento não é registrado', async () => {
    const s = store();
    const defects = { isActive: vi.fn<DefectSwitch['isActive']>().mockRejectedValue(new Error('indisponível')) };
    await expect(new PixPaymentService(s, defects).confirm(access, 'chave-0001', { modality: 'PIX_QR_STATIC', payload: CODE, amount: '149.99', keyRef: KEY_REF }, 'corr')).rejects.toThrow();
    expect(s.confirm).not.toHaveBeenCalled();
  });

  it('código inválido ou não suportado: erro tipado antes do banco; chave sem tipo no FinBank: 404', async () => {
    const s = store();
    const service = new PixPaymentService(s, defectsOff());
    await expect(service.confirm(access, 'chave-0001', { modality: 'PIX_COPY_PASTE', payload: 'lixo', amount: '1.00', keyRef: KEY_REF }, 'c')).rejects.toEqual(new BrCodeError('INVALID'));
    const cnpj = encodeStaticBrCode({ key: '00038166000105', amountCents: null, merchantName: 'X' });
    await expect(service.confirm(access, 'chave-0001', { modality: 'PIX_COPY_PASTE', payload: cnpj, amount: '1.00', keyRef: KEY_REF }, 'c')).rejects.toMatchObject({ code: 'KEY_NOT_FOUND' });
    expect(s.confirm).not.toHaveBeenCalled();
  });
});
