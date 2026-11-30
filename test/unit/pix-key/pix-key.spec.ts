import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceAccess } from '../../../src/identity/domain/workspace-access.js';
import {
  type CreateResult,
  type DeleteResult,
  PixKeyError,
  PixKeyService,
  type PixKeyStore,
  type StoredPixKey,
} from '../../../src/pix-key/application/pix-key.service.js';
import {
  canTransition,
  InvalidPixKeyRequestError,
  isRandomKey,
  MAX_ACTIVE_KEYS,
  parsePixKeyIdempotencyKey,
  parsePixKeyRequest,
  type PixKeyStatus,
  registeredValue,
  requestFingerprint,
} from '../../../src/pix-key/domain/pix-key.js';

const WS = '11111111-1111-4111-8111-111111111111';
const ME = '22222222-2222-4222-8222-222222222222';
const KEY = '44444444-4444-4444-8444-444444444444';
const customer: WorkspaceAccess = { identityId: ME, workspaceId: WS, role: 'CUSTOMER' };
const facilitator: WorkspaceAccess = { identityId: '55555555-5555-4555-8555-555555555555', workspaceId: WS, role: 'FACILITATOR' };

const stored: StoredPixKey = { id: KEY, type: 'EMAIL', value: 'cliente01@example.test', status: 'ACTIVE', createdAt: new Date('2026-11-30T12:00:00Z'), deletedAt: null };

interface FakeResults {
  create?: CreateResult;
  listActive?: readonly StoredPixKey[] | null;
  findOwn?: StoredPixKey | null;
}

function fakeStore(results: FakeResults = {}) {
  return {
    create: vi.fn<PixKeyStore['create']>().mockResolvedValue(results.create ?? { kind: 'CREATED', key: stored, replayed: false }),
    delete: vi.fn<PixKeyStore['delete']>().mockResolvedValue({ kind: 'DELETED', key: { ...stored, status: 'DELETED', deletedAt: new Date('2026-11-30T13:00:00Z') } } satisfies DeleteResult),
    listActive: vi.fn<PixKeyStore['listActive']>().mockResolvedValue(results.listActive === undefined ? [stored] : results.listActive),
    findOwn: vi.fn<PixKeyStore['findOwn']>().mockResolvedValue(results.findOwn === undefined ? stored : results.findOwn),
  };
}

describe('valor da chave pelo cadastro', () => {
  const approved = { email: 'cliente01@example.test', cpf: '52998224725', phone: '11987654321' };

  it('CPF, celular em E.164 e e-mail vêm do cadastro', () => {
    expect(registeredValue('CPF', approved)).toBe('52998224725');
    expect(registeredValue('PHONE', approved)).toBe('+5511987654321');
    expect(registeredValue('EMAIL', approved)).toBe('cliente01@example.test');
  });

  it('sem solicitação aprovada: CPF e telefone indisponíveis, e-mail disponível', () => {
    const seeded = { email: 'cliente02@example.test', cpf: null, phone: null };
    expect(registeredValue('CPF', seeded)).toBeNull();
    expect(registeredValue('PHONE', seeded)).toBeNull();
    expect(registeredValue('EMAIL', seeded)).toBe('cliente02@example.test');
  });

  it.each(['1133334444', '11887654321', '0198765432', '119876543210'])('telefone %s não é celular: indisponível', (phone) => {
    expect(registeredValue('PHONE', { ...approved, phone })).toBeNull();
  });

  it('chave aleatória é UUID v4 canônico em minúsculas', () => {
    expect(isRandomKey('3f2a6c1e-8b4d-4e2f-9a7c-1d2e3f4a5b6c')).toBe(true);
    expect(isRandomKey('3F2A6C1E-8B4D-4E2F-9A7C-1D2E3F4A5B6C')).toBe(false);
    expect(isRandomKey('3f2a6c1e-8b4d-1e2f-9a7c-1d2e3f4a5b6c')).toBe(false);
  });
});

describe('pedido de cadastro', () => {
  it.each(['CPF', 'EMAIL', 'PHONE', 'RANDOM'] as const)('aceita só o tipo %s', (type) => {
    expect(parsePixKeyRequest({ type })).toEqual({ type });
  });

  it.each<[string, unknown, string[]]>([
    ['tipo desconhecido', { type: 'EVP' }, ['type']],
    ['tipo em minúsculas', { type: 'email' }, ['type']],
    ['sem tipo', {}, ['type']],
    ['lista', [], ['type']],
    ['nulo', null, ['type']],
    ['valor informado', { type: 'EMAIL', value: 'outra@example.test' }, []],
    ['campo extra', { type: 'RANDOM', accountId: KEY }, []],
  ])('%s é recusado sem eco', (_label, body, fields) => {
    try {
      parsePixKeyRequest(body);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidPixKeyRequestError);
      expect((error as InvalidPixKeyRequestError).fields).toEqual(fields);
      expect((error as Error).message).not.toMatch(/outra@|EVP/);
    }
  });

  it('chave de idempotência no formato da API', () => {
    expect(parsePixKeyIdempotencyKey('chave-0001')).toBe('chave-0001');
    for (const key of [undefined, '', 'curta', 'com espaço', 'x'.repeat(129)]) {
      expect(() => parsePixKeyIdempotencyKey(key)).toThrow(InvalidPixKeyRequestError);
    }
  });

  it('impressão digital estável por tipo e diferente entre tipos', () => {
    expect(requestFingerprint({ type: 'EMAIL' })).toMatch(/^[0-9a-f]{64}$/);
    expect(requestFingerprint({ type: 'EMAIL' })).toBe(requestFingerprint({ type: 'EMAIL' }));
    expect(requestFingerprint({ type: 'EMAIL' })).not.toBe(requestFingerprint({ type: 'RANDOM' }));
  });
});

describe('ciclo de vida', () => {
  it('só REQUESTED → ACTIVE e ACTIVE → DELETED; DELETED é terminal', () => {
    const all: PixKeyStatus[] = ['REQUESTED', 'ACTIVE', 'DELETED'];
    const allowed = all.flatMap((from) => all.filter((to) => canTransition(from, to)).map((to) => `${from}>${to}`));
    expect(allowed).toEqual(['REQUESTED>ACTIVE', 'ACTIVE>DELETED']);
  });

  it('limite de cinco chaves ativas', () => {
    expect(MAX_ACTIVE_KEYS).toBe(5);
  });
});

describe('serviço de chaves', () => {
  it('cadastro: valida antes do banco e passa só tipo, chave e impressão digital', async () => {
    const store = fakeStore();
    const service = new PixKeyService(store);
    await expect(service.create(customer, undefined, { type: 'EMAIL' }, 'corr-0001')).rejects.toBeInstanceOf(InvalidPixKeyRequestError);
    await expect(service.create(customer, 'chave-0001', { type: 'EMAIL', value: 'x@example.test' }, 'corr-0001')).rejects.toBeInstanceOf(InvalidPixKeyRequestError);
    expect(store.create).not.toHaveBeenCalled();
    const result = await service.create(customer, 'chave-0001', { type: 'EMAIL' }, 'corr-0001');
    expect(store.create).toHaveBeenCalledWith(customer, { type: 'EMAIL', idempotencyKey: 'chave-0001', fingerprint: requestFingerprint({ type: 'EMAIL' }) }, 'corr-0001');
    expect(result).toEqual({ replayed: false, key: { id: KEY, type: 'EMAIL', value: 'cliente01@example.test', status: 'ACTIVE', createdAt: '2026-11-30T12:00:00.000Z', deletedAt: null } });
  });

  it.each<[CreateResult['kind'], string]>([
    ['DENIED', 'ACCESS_LOST'],
    ['ARCHIVED', 'WORKSPACE_ARCHIVED'],
    ['NO_ACCOUNT', 'NOT_FOUND'],
    ['BLOCKED', 'ACCOUNT_BLOCKED'],
    ['CONFLICT', 'IDEMPOTENCY_CONFLICT'],
    ['DATA_UNAVAILABLE', 'DATA_UNAVAILABLE'],
    ['LIMIT', 'LIMIT_EXCEEDED'],
    ['DUPLICATE', 'ALREADY_REGISTERED'],
  ])('cadastro %s vira o erro %s', async (kind, code) => {
    const service = new PixKeyService(fakeStore({ create: { kind } as CreateResult }));
    await expect(service.create(customer, 'chave-0001', { type: 'CPF' }, 'corr-0001')).rejects.toMatchObject({ code });
  });

  it('exclusão e consulta: identificador malformado é 404 sem ir ao banco', async () => {
    const store = fakeStore();
    const service = new PixKeyService(store);
    await expect(service.delete(customer, 'nao-e-uuid', 'corr-0001')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(service.findOwn(customer, 'nao-e-uuid')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(store.delete).not.toHaveBeenCalled();
    expect(store.findOwn).not.toHaveBeenCalled();
    expect((await service.delete(customer, KEY, 'corr-0001')).status).toBe('DELETED');
  });

  it('consultas do cliente usam só a identidade do acesso', async () => {
    const store = fakeStore();
    const service = new PixKeyService(store);
    await service.listOwn(customer);
    await service.findOwn(customer, KEY);
    expect(store.listActive).toHaveBeenCalledWith(WS, ME);
    expect(store.findOwn).toHaveBeenCalledWith(WS, ME, KEY);
    await expect(new PixKeyService(fakeStore({ findOwn: null })).findOwn(customer, KEY)).rejects.toBeInstanceOf(PixKeyError);
  });

  it('facilitador: cliente fora do workspace ou malformado é 404', async () => {
    const service = new PixKeyService(fakeStore({ listActive: null }));
    await expect(service.listForFacilitator(facilitator, KEY)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(service.listForFacilitator(facilitator, 'x')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const listed = await new PixKeyService(fakeStore()).listForFacilitator(facilitator, ME);
    expect(listed).toMatchObject({ customerId: ME, items: [{ id: KEY }] });
  });
});
