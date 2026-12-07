import { describe, expect, it, vi } from 'vitest';
import {
  type ResetInput,
  type ResetRecord,
  type ResetResult,
  WorkspaceResetError,
  WorkspaceResetService,
  type WorkspaceResetStore,
} from '../../../src/workspace-reset/application/workspace-reset.service.js';
import { InvalidResetRequestError } from '../../../src/workspace-reset/domain/reset-request.js';

const ACCESS = { identityId: 'f1', workspaceId: 'w-old', role: 'FACILITATOR' } as const;
const BODY = { confirmAlias: 'turma-a', customers: 2, initialCredit: '100.00' };
const KEY = 'reset-key-0001';
const RECORD: ResetRecord = {
  resetId: 'r1', previousWorkspaceId: 'w-old', archivedAlias: 'turma-a', createdAt: new Date('2026-12-07T12:00:00.000Z'),
  workspace: {
    preparationId: 'p1', workspaceId: 'w-new', alias: 'turma-a', modality: 'ISOLATED', seedId: 'turma-basica', seedVersion: 1, customers: 2,
    initialCreditCents: 10_000n, createdAt: new Date('2026-12-07T12:00:00.000Z'),
    items: [
      { reference: 'customer:ana', customerId: 'c1', email: 'ana@example.test', accountId: 'a1' },
      { reference: 'customer:bruno', customerId: 'c2', email: 'bruno@example.test', accountId: 'a2' },
    ],
  },
};

function setup(result: ResetResult = { kind: 'RESET', record: RECORD, credentialExpiresAt: [new Date('2026-12-08T12:00:00.000Z'), new Date('2026-12-08T12:00:01.000Z')] }) {
  const calls: ResetInput[] = [];
  const reset = vi.fn((input: ResetInput) => {
    calls.push(input);
    return Promise.resolve(result);
  });
  const store: WorkspaceResetStore = { reset };
  let n = 0;
  const service = new WorkspaceResetService({
    store,
    hasher: { hash: (value: string) => Promise.resolve(`hash(${value})`), verify: () => Promise.resolve(false) },
    generator: { generate: () => `CRED-${(n += 1)}` },
    limits: { maxPerOperationCents: 100_000n, maxPerAccountCents: 1_000_000n },
    credentialHours: 24,
    unusableSecret: () => 'segredo-nunca-revelado',
  });
  return { service, reset, calls };
}

const json = (value: unknown) => JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));

describe('reinício de turma', () => {
  it('envia ao adaptador só hashes, a turma do acesso, a chave e a impressão digital', async () => {
    const { service, calls } = setup();
    await service.reset(ACCESS, KEY, BODY, 'corr-12345678');
    expect(calls[0]).toMatchObject({
      access: ACCESS, idempotencyKey: KEY, confirmAlias: 'turma-a',
      population: {
        facilitatorId: 'f1', initialCreditCents: 10_000n, credentialHours: 24, maxPerAccountCents: 1_000_000n, correlationId: 'corr-12345678',
        unusablePasswordHash: 'hash(segredo-nunca-revelado)',
        customers: [{ reference: 'customer:ana', credentialHash: 'hash(CRED-1)' }, { reference: 'customer:bruno', credentialHash: 'hash(CRED-2)' }],
      },
    });
    expect(calls[0]?.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(json(calls[0])).not.toMatch(/"CRED-\d"/);
  });

  it('reinício: credenciais só na resposta, na ordem dos itens, com a turma anterior', async () => {
    const { service } = setup();
    const { replayed, view } = await service.reset(ACCESS, KEY, BODY, 'corr-12345678');
    expect(replayed).toBe(false);
    expect(view.previousWorkspace).toEqual({ workspaceId: 'w-old', archivedAlias: 'turma-a' });
    expect(view.workspace.customers.map((c) => [c.reference, 'temporaryCredential' in c ? c.temporaryCredential : null])).toEqual([
      ['customer:ana', 'CRED-1'], ['customer:bruno', 'CRED-2'],
    ]);
  });

  it('repetição: o resultado gravado, sem credenciais', async () => {
    const { service } = setup({ kind: 'REPLAYED', record: RECORD });
    const { replayed, view } = await service.reset(ACCESS, KEY, BODY, 'corr-12345678');
    expect(replayed).toBe(true);
    expect(json(view)).not.toMatch(/temporaryCredential|credentialExpiresAt|CRED-/);
  });

  it.each([
    ['DENIED', 'ACCESS_LOST'], ['ARCHIVED', 'WORKSPACE_ARCHIVED'],
    ['CONFIRMATION_MISMATCH', 'CONFIRMATION_MISMATCH'], ['IDEMPOTENCY_CONFLICT', 'IDEMPOTENCY_CONFLICT'],
  ] as const)('%s vira %s', async (kind, code) => {
    const { service } = setup({ kind });
    const error = await service.reset(ACCESS, KEY, BODY, 'corr-12345678').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WorkspaceResetError);
    expect(error).toMatchObject({ code });
  });

  it('pedido ou chave inválidos: nada gerado, adaptador não chamado', async () => {
    const { service, reset } = setup();
    await expect(service.reset(ACCESS, KEY, { ...BODY, customers: 11 }, 'corr-12345678')).rejects.toBeInstanceOf(InvalidResetRequestError);
    await expect(service.reset(ACCESS, 'x', BODY, 'corr-12345678')).rejects.toBeInstanceOf(InvalidResetRequestError);
    expect(reset).not.toHaveBeenCalled();
  });
});
