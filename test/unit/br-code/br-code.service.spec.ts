import { describe, expect, it, vi } from 'vitest';
import {
  BrCodeService,
  BrCodeServiceError,
  type BrCodeStore,
  InvalidBrCodeRequestError,
  merchantNameOf,
  type OwnKeyResult,
  parseGenerateRequest,
  parseInterpretRequest,
  type RecipientResolver,
} from '../../../src/br-code/application/br-code.service.js';
import { BrCodeError, decodeStaticBrCode, encodeStaticBrCode } from '../../../src/br-code/domain/br-code.js';
import type { DefectSwitch } from '../../../src/education/application/defect-switch.js';
import { DEFECT_CATALOG } from '../../../src/education/defect-catalog.js';
import type { WorkspaceAccess } from '../../../src/identity/domain/workspace-access.js';
import type { PreviewResult } from '../../../src/pix-payment/application/pix-payment.service.js';

const ACCESS = { workspaceId: '11111111-1111-4111-8111-111111111111', identityId: '22222222-2222-4222-8222-222222222222' } as WorkspaceAccess;
const KEY_ID = '33333333-3333-4333-8333-333333333333';
const KEY_REF = '44444444-4444-4444-8444-444444444444';
const CPF = '52998224725';

function service(own: OwnKeyResult, resolved: PreviewResult, active = true) {
  const calls: unknown[] = [];
  const store: BrCodeStore = {
    ownKey: (...args) => (calls.push(['ownKey', ...args]), Promise.resolve(own)),
    workspaceActive: () => Promise.resolve(active),
  };
  const resolver: RecipientResolver = { preview: (...args) => (calls.push(['preview', ...args]), Promise.resolve(resolved)) };
  const defects = { isActive: vi.fn<DefectSwitch['isActive']>().mockResolvedValue(false) };
  return { brCodes: new BrCodeService(store, resolver, defects), calls, defects };
}

function rejection(work: () => unknown): string[] {
  try {
    work();
  } catch (error) {
    if (error instanceof InvalidBrCodeRequestError) {
      return [...error.fields];
    }
    throw error;
  }
  return ['ACCEPTED'];
}

describe('pedidos do BR Code', () => {
  it('geração: keyId obrigatório, valor opcional até a tag 54, sem coerção nem campo extra', () => {
    expect(parseGenerateRequest({ keyId: KEY_ID })).toEqual({ keyId: KEY_ID, amountCents: null });
    expect(parseGenerateRequest({ keyId: KEY_ID, amount: '9999999999.99' })).toEqual({ keyId: KEY_ID, amountCents: 999_999_999_999n });
    expect(rejection(() => parseGenerateRequest({}))).toEqual(['keyId']);
    expect(rejection(() => parseGenerateRequest({ keyId: '0F8FAD5B-D9CB-469F-A165-70867728950E' }))).toEqual(['keyId']);
    expect(rejection(() => parseGenerateRequest({ keyId: KEY_ID, amount: '10000000000.00' }))).toEqual(['amount']);
    expect(rejection(() => parseGenerateRequest({ keyId: KEY_ID, amount: null }))).toEqual(['amount']);
    expect(rejection(() => parseGenerateRequest({ keyId: 1, amount: 1 }))).toEqual(['amount', 'keyId']);
    expect(rejection(() => parseGenerateRequest({ keyId: KEY_ID, merchantName: 'X' }))).toEqual([]);
    expect(rejection(() => parseGenerateRequest([KEY_ID]))).toEqual(['keyId']);
  });

  it('interpretação: exatamente payload, texto', () => {
    expect(parseInterpretRequest({ payload: 'abc' })).toBe('abc');
    expect(rejection(() => parseInterpretRequest({ payload: 1 }))).toEqual(['payload']);
    expect(rejection(() => parseInterpretRequest(null))).toEqual(['payload']);
    expect(rejection(() => parseInterpretRequest({ payload: 'a', amount: '1.00' }))).toEqual([]);
  });

  it('nome de apresentação: do cadastro normalizado; sem cadastro (ou nome vazio após normalizar), o e-mail mascarado', () => {
    expect(merchantNameOf({ name: 'Ana Lúcia', cpf: CPF, email: 'ana@example.test' })).toBe('ANA LUCIA');
    expect(merchantNameOf({ name: null, cpf: null, email: 'fulana@example.test' })).toBe('FU***@EXAMPLE.TEST');
    expect(merchantNameOf({ name: '王', cpf: CPF, email: 'fulana@example.test' })).toBe('FU***@EXAMPLE.TEST');
  });
});

describe('casos de uso do BR Code', () => {
  const found: OwnKeyResult = { kind: 'FOUND', keyType: 'CPF', key: CPF, owner: { name: 'Ana Lúcia', cpf: CPF, email: 'ana@example.test' } };
  const resolved: PreviewResult = { kind: 'RESOLVED', keyRef: KEY_REF, recipient: { name: 'Bruno Recebedor', cpf: CPF, email: 'bruno@example.test' } };

  it('gera pelo cliente e pelo workspace do acesso confirmado, com os dados do servidor', async () => {
    const { brCodes, calls } = service(found, resolved);
    const view = await brCodes.generate(ACCESS, { keyId: KEY_ID, amount: '10.00' });
    expect(calls).toEqual([['ownKey', ACCESS.workspaceId, ACCESS.identityId, KEY_ID]]);
    expect(view).toEqual({ payload: encodeStaticBrCode({ key: CPF, amountCents: 1_000n, merchantName: 'ANA LUCIA' }), keyType: 'CPF', key: CPF, amount: '10.00', merchantName: 'ANA LUCIA', merchantCity: 'SAO PAULO' });
    expect(decodeStaticBrCode(view.payload)).toEqual({ keyType: 'CPF', key: CPF, amountCents: 1_000n });
  });

  it.each<[OwnKeyResult['kind'], string]>([['NOT_FOUND', 'KEY_NOT_FOUND'], ['ACCOUNT_BLOCKED', 'ACCOUNT_BLOCKED'], ['ARCHIVED', 'WORKSPACE_ARCHIVED']])('geração %s → %s', async (kind, code) => {
    const { brCodes } = service({ kind } as OwnKeyResult, resolved);
    await expect(brCodes.generate(ACCESS, { keyId: KEY_ID })).rejects.toEqual(new BrCodeServiceError(code as never));
  });

  it('interpreta pela resolução interna: nome do cadastro, não o do código', async () => {
    const { brCodes, calls } = service(found, resolved);
    const payload = encodeStaticBrCode({ key: CPF, amountCents: 15_000n, merchantName: 'NOME FORJADO' });
    const view = await brCodes.interpret(ACCESS, { payload });
    expect(calls).toEqual([['preview', ACCESS.workspaceId, ACCESS.identityId, { keyType: 'CPF', key: CPF }]]);
    expect(view).toEqual({ modality: 'STATIC', keyType: 'CPF', keyRef: KEY_REF, amount: '150.00', currency: 'BRL', recipient: { name: 'Bruno Recebedor', document: '***.982.247-**' } });
  });

  it.each<[PreviewResult['kind'], string]>([['NO_ACCOUNT', 'NOT_FOUND'], ['PAYER_BLOCKED', 'ACCOUNT_BLOCKED'], ['NOT_FOUND', 'KEY_NOT_FOUND'], ['SELF', 'SELF_TRANSFER']])('interpretação %s → %s', async (kind, code) => {
    const { brCodes } = service(found, { kind } as PreviewResult);
    await expect(brCodes.interpret(ACCESS, { payload: encodeStaticBrCode({ key: CPF, amountCents: null, merchantName: 'X' }) })).rejects.toEqual(new BrCodeServiceError(code as never));
  });

  it('código inválido não consulta nada; turma arquivada e chave sem tipo no FinBank não resolvem', async () => {
    const invalid = service(found, resolved);
    await expect(invalid.brCodes.interpret(ACCESS, { payload: 'lixo' })).rejects.toBeInstanceOf(BrCodeError);
    expect(invalid.calls).toEqual([]);
    const archived = service(found, resolved, false);
    await expect(archived.brCodes.interpret(ACCESS, { payload: encodeStaticBrCode({ key: CPF, amountCents: null, merchantName: 'X' }) })).rejects.toEqual(new BrCodeServiceError('WORKSPACE_ARCHIVED'));
    const cnpj = service(found, resolved);
    await expect(cnpj.brCodes.interpret(ACCESS, { payload: encodeStaticBrCode({ key: '00038166000105', amountCents: null, merchantName: 'X' }) })).rejects.toEqual(new BrCodeServiceError('KEY_NOT_FOUND'));
    expect(cnpj.calls).toEqual([]);
  });

  it('interpretação consulta a configuração educacional da turma do acesso, na operação declarada', async () => {
    const { brCodes, defects } = service(found, resolved);
    await brCodes.interpret(ACCESS, { payload: encodeStaticBrCode({ key: CPF, amountCents: null, merchantName: 'X' }) });
    expect(defects.isActive).toHaveBeenCalledTimes(1);
    const [scope, operation, id] = defects.isActive.mock.calls[0] as [{ workspaceId: string }, string, string];
    expect(scope).toEqual({ workspaceId: ACCESS.workspaceId });
    expect(operation).toBe('BR_CODE_INTERPRET');
    expect(DEFECT_CATALOG.defects.map((d) => d.id)).toContain(id);
  });

  it('com a configuração padrão, um caractere alterado no código é inválido e nada é resolvido', async () => {
    const payload = encodeStaticBrCode({ key: CPF, amountCents: null, merchantName: 'LOJA FICTICIA' });
    const changed = payload.replace('LOJA FICTICIA', 'LOJA FICTICIO');
    expect(changed).not.toBe(payload);
    const { brCodes, calls } = service(found, resolved);
    await expect(brCodes.interpret(ACCESS, { payload: changed })).rejects.toEqual(new BrCodeError('INVALID'));
    expect(calls).toEqual([]);
  });
});
