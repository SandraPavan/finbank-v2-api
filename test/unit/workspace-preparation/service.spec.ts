import { describe, expect, it, vi } from 'vitest';
import {
  type PreparationInput,
  type PreparationRecord,
  type PreparationResult,
  WorkspacePreparationError,
  WorkspacePreparationService,
  type WorkspacePreparationStore,
} from '../../../src/workspace-preparation/application/workspace-preparation.service.js';

const BODY = { seedId: 'turma-basica', seedVersion: 1, alias: 'turma-nova', modality: 'ISOLATED', customers: 2, initialCredit: '100.00' };
const RECORD: PreparationRecord = {
  preparationId: 'p1', workspaceId: 'w1', alias: 'turma-nova', modality: 'ISOLATED', seedId: 'turma-basica', seedVersion: 1, customers: 2,
  initialCreditCents: 10_000n, createdAt: new Date('2026-11-29T12:00:00.000Z'),
  items: [
    { reference: 'customer:ana', customerId: 'c1', email: 'ana@example.test', accountId: 'a1' },
    { reference: 'customer:bruno', customerId: 'c2', email: 'bruno@example.test', accountId: 'a2' },
  ],
};

function setup(result: PreparationResult = { kind: 'PREPARED', record: RECORD, credentialExpiresAt: [new Date('2026-11-30T12:00:00.000Z'), new Date('2026-11-30T12:00:01.000Z')] }) {
  const calls: PreparationInput[] = [];
  const prepare = vi.fn((input: PreparationInput) => {
    calls.push(input);
    return Promise.resolve(result);
  });
  const report = vi.fn(() => Promise.resolve(RECORD));
  const store: WorkspacePreparationStore = { prepare, report };
  let n = 0;
  const service = new WorkspacePreparationService({
    store,
    hasher: { hash: (value: string) => Promise.resolve(`hash(${value})`), verify: () => Promise.resolve(false) },
    generator: { generate: () => `CRED-${(n += 1)}` },
    limits: { maxPerOperationCents: 100_000n, maxPerAccountCents: 1_000_000n },
    credentialHours: 24,
    unusableSecret: () => 'segredo-nunca-revelado',
  });
  return { service, prepare, report, calls };
}

describe('preparação', () => {
  it('envia só hashes ao adaptador; credenciais só na resposta, na ordem dos itens', async () => {
    const { service, calls } = setup();
    const view = await service.prepare('f1', BODY, 'corr-12345678');
    expect(calls[0]).toMatchObject({
      facilitatorId: 'f1', alias: 'turma-nova', initialCreditCents: 10_000n, credentialHours: 24, maxPerAccountCents: 1_000_000n,
      unusablePasswordHash: 'hash(segredo-nunca-revelado)',
      customers: [
        { reference: 'customer:ana', email: 'ana@example.test', credentialHash: 'hash(CRED-1)' },
        { reference: 'customer:bruno', email: 'bruno@example.test', credentialHash: 'hash(CRED-2)' },
      ],
    });
    expect(JSON.stringify(calls[0], (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))).not.toMatch(/"CRED-\d"/);
    expect(view.customers.map((c) => [c.reference, c.temporaryCredential, c.credentialExpiresAt, c.initialBalance])).toEqual([
      ['customer:ana', 'CRED-1', '2026-11-30T12:00:00.000Z', '100.00'],
      ['customer:bruno', 'CRED-2', '2026-11-30T12:00:01.000Z', '100.00'],
    ]);
    expect(view.parameters).toEqual({ customers: 2, initialCredit: '100.00' });
  });

  it('relatório nunca traz credenciais', async () => {
    const { service } = setup();
    const report = await service.report('f1', '11111111-1111-4111-8111-111111111111');
    expect(JSON.stringify(report)).not.toMatch(/temporaryCredential|credentialExpiresAt|CRED-/);
  });

  it.each([['ALIAS_TAKEN', 'ALIAS_TAKEN'], ['DENIED', 'ACCESS_LOST']] as const)('%s vira %s', async (kind, code) => {
    const { service } = setup({ kind });
    await expect(service.prepare('f1', BODY, 'corr-12345678')).rejects.toMatchObject({ code });
  });

  it('pedido inválido não gera credencial nem chama o adaptador', async () => {
    const { service, prepare } = setup();
    await expect(service.prepare('f1', { ...BODY, customers: 11 }, 'corr-12345678')).rejects.toThrow();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('identificador malformado do relatório: não encontrado sem consultar', async () => {
    const { service, report } = setup();
    await expect(service.report('f1', 'x')).rejects.toBeInstanceOf(WorkspacePreparationError);
    expect(report).not.toHaveBeenCalled();
  });
});
