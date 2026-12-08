// Serviço da autorização de PIX Automático com porta falsa: apresentação, erros tipados e regras passadas à persistência.
import { describe, expect, it } from 'vitest';
import type { WorkspaceAccess } from '../../../src/identity/domain/workspace-access.js';
import {
  type CreateResult,
  type DecideResult,
  PixAutomaticAuthorizationError,
  PixAutomaticAuthorizationService,
  type PixAutomaticAuthorizationStore,
  type StoredAuthorization,
} from '../../../src/pix-automatic/application/pix-automatic-authorization.service.js';
import type { DecisionSnapshot } from '../../../src/pix-automatic/domain/authorization.js';
import { type BusinessDate, parseBusinessDate } from '../../../src/simulation-clock/domain/business-date.js';

const RECEIVER = '11111111-1111-4111-8111-111111111111';
const PAYER = '22222222-2222-4222-8222-222222222222';
const ID = '33333333-3333-4333-8333-333333333333';
const as = (identityId: string): WorkspaceAccess => ({ identityId, workspaceId: '44444444-4444-4444-8444-444444444444', role: 'CUSTOMER' });

const stored: StoredAuthorization = {
  id: ID, receiverIdentityId: RECEIVER, payerIdentityId: PAYER, status: 'PENDING', statusChangedBy: null, description: 'Academia',
  defaultAmountCents: 8_990n, suggestedLimitCents: 12_000n, approvedLimitCents: null, dueDay: 31, startDate: parseBusinessDate('2027-01-10'),
  endDate: null, createdAt: new Date('2026-12-03T10:00:00.000Z'), statusChangedAt: null,
  receiver: { name: 'Recebedora Ficticia', cpf: '52998224725', email: 'recebedora@example.test' },
  payer: { name: null, cpf: null, email: 'pagador@example.test' },
};

const body = { payerKeyType: 'EMAIL', payerKey: 'pagador@example.test', description: 'Academia', defaultAmount: '89.90', suggestedLimit: '120.00', dueDay: 31, startDate: '2027-01-10' };

const OFF = { isActive: () => Promise.resolve(false) };

function storeWith(create: CreateResult, decideResult: (rule: (s: DecisionSnapshot) => unknown) => DecideResult = () => ({ kind: 'NOT_FOUND' })) {
  const seen: { terms?: (today: BusinessDate) => readonly string[] } = {};
  const store: PixAutomaticAuthorizationStore = {
    create: (_a, _i, terms) => {
      seen.terms = terms;
      return Promise.resolve(create);
    },
    decide: (_a, _id, _action, rule) => Promise.resolve(decideResult(rule)),
    find: (_w, identityId) => Promise.resolve(identityId === RECEIVER || identityId === PAYER ? stored : null),
    list: () => Promise.resolve([stored, { ...stored, id: '55555555-5555-4555-8555-555555555555' }]),
  };
  return { store, seen };
}

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof PixAutomaticAuthorizationError) {
      return error.code;
    }
    throw error;
  }
  throw new Error('esperava recusa');
}

describe('serviço da autorização', () => {
  it('apresenta a outra parte mascarada, o papel de quem consulta e valores em texto', async () => {
    const { store, seen } = storeWith({ kind: 'RECORDED', authorization: stored, replayed: false });
    const service = new PixAutomaticAuthorizationService(store, OFF);
    const created = await service.create(as(RECEIVER), 'auto-0001', body, 'corr-0001');
    expect(created.authorization).toEqual({
      authorizationId: ID, role: 'RECEIVER', status: 'PENDING', statusChangedBy: null, frequency: 'MONTHLY', description: 'Academia',
      defaultAmount: '89.90', suggestedLimit: '120.00', approvedLimit: null, currency: 'BRL', dueDay: 31, startDate: '2027-01-10', endDate: null,
      counterpart: { name: 'pa***@example.test', document: null }, createdAt: '2026-12-03T10:00:00.000Z', statusChangedAt: null,
    });
    expect(seen.terms?.(parseBusinessDate('2027-01-11'))).toEqual(['startDate']);
    const asPayer = await service.find(as(PAYER), ID);
    expect(asPayer).toMatchObject({ role: 'PAYER', counterpart: { name: 'Recebedora Ficticia', document: '***.982.247-**' } });
    expect(JSON.stringify(asPayer)).not.toContain('52998224725');
  });

  it.each<[CreateResult, string]>([
    [{ kind: 'TERMS_INVALID', fields: ['startDate'] }, 'TERMS_INVALID'],
    [{ kind: 'DENIED' }, 'ACCESS_LOST'],
    [{ kind: 'ARCHIVED' }, 'WORKSPACE_ARCHIVED'],
    [{ kind: 'NO_ACCOUNT' }, 'NOT_FOUND'],
    [{ kind: 'RECEIVER_BLOCKED' }, 'ACCOUNT_BLOCKED'],
    [{ kind: 'KEY_NOT_FOUND' }, 'KEY_NOT_FOUND'],
    [{ kind: 'SELF' }, 'SELF_AUTHORIZATION'],
    [{ kind: 'CONFLICT' }, 'IDEMPOTENCY_CONFLICT'],
  ])('solicitação %j vira %s', async (result, code) => {
    const service = new PixAutomaticAuthorizationService(storeWith(result).store, OFF);
    expect(await codeOf(service.create(as(RECEIVER), 'auto-0001', body, 'corr-0001'))).toBe(code);
  });

  it('decisões: id malformado é 404 sem chegar à persistência; recusas da regra viram erros tipados', async () => {
    const refused = (decision: 'FORBIDDEN' | 'INVALID_TRANSITION' | 'LIMIT_OUT_OF_RANGE' | 'ACCOUNT_BLOCKED'): DecideResult => ({ kind: 'REFUSED', decision });
    let calls = 0;
    const service = (result: DecideResult) => new PixAutomaticAuthorizationService(storeWith({ kind: 'CONFLICT' }, () => {
      calls += 1;
      return result;
    }).store, OFF);
    expect(await codeOf(service(refused('FORBIDDEN')).approve(as(RECEIVER), 'nao-e-uuid', { approvedLimit: '100.00' }, 'c'))).toBe('NOT_FOUND');
    expect(calls).toBe(0);
    expect(await codeOf(service(refused('FORBIDDEN')).approve(as(RECEIVER), ID, { approvedLimit: '100.00' }, 'c'))).toBe('FORBIDDEN');
    expect(await codeOf(service(refused('INVALID_TRANSITION')).reject(as(PAYER), ID, {}, 'c'))).toBe('INVALID_TRANSITION');
    expect(await codeOf(service(refused('LIMIT_OUT_OF_RANGE')).approve(as(PAYER), ID, { approvedLimit: '1.00' }, 'c'))).toBe('LIMIT_OUT_OF_RANGE');
    expect(await codeOf(service(refused('ACCOUNT_BLOCKED')).approve(as(PAYER), ID, { approvedLimit: '100.00' }, 'c'))).toBe('ACCOUNT_BLOCKED');
    expect(await codeOf(service({ kind: 'ARCHIVED' }).cancel(as(PAYER), ID, undefined, 'c'))).toBe('WORKSPACE_ARCHIVED');
  });

  it('a regra entregue à persistência é a do domínio para a ação pedida', async () => {
    const snapshot: DecisionSnapshot = {
      status: 'PENDING', statusChangedBy: null, defaultAmountCents: 8_990n, suggestedLimitCents: 12_000n, approvedLimitCents: null,
      startDate: parseBusinessDate('2027-01-10'), party: 'PAYER', payerAccountActive: true, today: parseBusinessDate('2027-01-01'),
    };
    let decided: unknown;
    const service = new PixAutomaticAuthorizationService(storeWith({ kind: 'CONFLICT' }, (rule) => {
      decided = rule(snapshot);
      return { kind: 'RECORDED', authorization: { ...stored, status: 'ACTIVE', statusChangedBy: 'PAYER', approvedLimitCents: 10_000n }, replayed: false };
    }).store, OFF);
    const result = await service.approve(as(PAYER), ID, { approvedLimit: '100.00' }, 'c');
    expect(decided).toEqual({ kind: 'APPLY', status: 'ACTIVE', approvedLimitCents: 10_000n, actor: 'PAYER' });
    expect(result.authorization).toMatchObject({ status: 'ACTIVE', approvedLimit: '100.00' });
  });

  it('lista com cursor quando há continuação; consulta de terceiro é 404', async () => {
    const service = new PixAutomaticAuthorizationService(storeWith({ kind: 'CONFLICT' }).store, OFF);
    const page = await service.list(as(RECEIVER), { limit: '1' });
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).toEqual(expect.any(String));
    expect(await codeOf(service.find(as('66666666-6666-4666-8666-666666666666'), ID))).toBe('NOT_FOUND');
  });
});
