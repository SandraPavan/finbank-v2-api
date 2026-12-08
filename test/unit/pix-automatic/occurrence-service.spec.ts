// Serviço das ocorrências de PIX Automático com porta falsa: apresentação, paginação, erros tipados e regra passada à
// persistência.
import { describe, expect, it } from 'vitest';
import type { WorkspaceAccess } from '../../../src/identity/domain/workspace-access.js';
import { PixAutomaticAuthorizationError } from '../../../src/pix-automatic/application/pix-automatic-authorization.service.js';
import {
  type AdjustResult,
  PixAutomaticOccurrenceService,
  type PixAutomaticOccurrenceStore,
  type RescanResult,
  type RetryResult,
  type StoredRecovery,
  type StoredOccurrence,
} from '../../../src/pix-automatic/application/pix-automatic-occurrence.service.js';
import type { AdjustSnapshot } from '../../../src/pix-automatic/domain/occurrence.js';
import { parseBusinessDate } from '../../../src/simulation-clock/domain/business-date.js';

const ME = '11111111-1111-4111-8111-111111111111';
const AUTH = '33333333-3333-4333-8333-333333333333';
const OCC = '66666666-6666-4666-8666-666666666666';
const access: WorkspaceAccess = { identityId: ME, workspaceId: '44444444-4444-4444-8444-444444444444', role: 'CUSTOMER' };

const stored = (id: string, due: string): StoredOccurrence => ({
  id, authorizationId: AUTH, competence: due.slice(0, 7), dueDate: parseBusinessDate(due), amountCents: 8_990n, status: 'SCHEDULED',
  statusChangedBy: null, createdAt: new Date('2026-12-03T10:00:00.000Z'), statusChangedAt: null, amountChangedAt: null, operationId: null, rejectionReason: null,
});

const PARTIES = { description: 'Mensalidade', payerEmail: 'pagador@example.test', receiverEmail: 'recebedor@example.test' };

const SUSPENDED: StoredRecovery = {
  series: 1, attempts: 3, lastFailureClass: 'CONTENTION', lastFailureAt: new Date('2026-12-03T10:05:00.000Z'), nextAttemptAt: null,
  suspendedAt: new Date('2026-12-03T10:05:00.000Z'), suspensionReason: 'EXHAUSTED',
};

function service(options: { party?: boolean; adjust?: (rule: (s: AdjustSnapshot) => unknown) => AdjustResult; rescan?: RescanResult; retry?: RetryResult } = {}) {
  const store: PixAutomaticOccurrenceStore = {
    listForParty: (_w, _i, _a, _s, limit) =>
      Promise.resolve(options.party === false ? null : [stored(OCC, '2027-03-05'), stored('77777777-7777-4777-8777-777777777777', '2027-02-05')].slice(0, limit)),
    listForWorkspace: () => Promise.resolve([{ ...stored(OCC, '2027-03-05'), recovery: SUSPENDED, authorization: PARTIES }, { ...stored('77777777-7777-4777-8777-777777777777', '2027-02-05'), recovery: null, authorization: PARTIES }]),
    retry: () => Promise.resolve(options.retry ?? { kind: 'RECORDED', occurrence: { ...stored(OCC, '2027-03-05'), status: 'DUE', recovery: { ...SUSPENDED, series: 2, attempts: 0, suspendedAt: null, suspensionReason: null }, authorization: PARTIES } }),
    adjust: (_a, _id, rule) => Promise.resolve(options.adjust?.(rule) ?? { kind: 'NOT_FOUND' }),
    rescan: () => Promise.resolve(options.rescan ?? { kind: 'DONE', counts: { generated: 2, due: 1, scheduled: 0 } }),
  };
  return new PixAutomaticOccurrenceService(store, { isActive: () => Promise.resolve(false) });
}

const code = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    return error instanceof PixAutomaticAuthorizationError ? error.code : String(error);
  }
  return 'NO_ERROR';
};

describe('serviço das ocorrências', () => {
  it('apresenta valores em texto decimal e pagina com cursor', async () => {
    const page = await service().listForParty(access, AUTH, { limit: '1' });
    expect(page.items).toEqual([expect.objectContaining({ occurrenceId: OCC, competence: '2027-03', dueDate: '2027-03-05', amount: '89.90', currency: 'BRL', status: 'SCHEDULED' })]);
    expect(page.nextCursor).not.toBeNull();
    expect((await service().listForParty(access, AUTH, {})).nextCursor).toBeNull();
  });

  it('autorização alheia ou id malformado: NOT_FOUND', async () => {
    expect(await code(service({ party: false }).listForParty(access, AUTH, {}))).toBe('NOT_FOUND');
    expect(await code(service().listForParty(access, 'x', {}))).toBe('NOT_FOUND');
    expect(await code(service().adjust(access, '../x', { amount: '1.00' }, 'c'))).toBe('NOT_FOUND');
  });

  it('a regra de ajuste do domínio chega à persistência com o valor pedido', async () => {
    let decided: unknown;
    const result = await service({
      adjust: (rule) => {
        decided = rule({ status: 'DUE', amountCents: 8_990n, approvedLimitCents: 10_000n, party: 'RECEIVER' });
        return { kind: 'RECORDED', occurrence: { ...stored(OCC, '2027-03-05'), amountCents: 9_500n }, replayed: false };
      },
    }).adjust(access, OCC, { amount: '95.00' }, 'c');
    expect(decided).toEqual({ kind: 'APPLY', amountCents: 9_500n });
    expect(result.occurrence.amount).toBe('95.00');
  });

  it('recusas viram códigos tipados', async () => {
    const refused = (decision: 'FORBIDDEN' | 'INVALID_TRANSITION' | 'ABOVE_LIMIT') => service({ adjust: () => ({ kind: 'REFUSED', decision }) }).adjust(access, OCC, { amount: '1.00' }, 'c');
    expect(await code(refused('FORBIDDEN'))).toBe('FORBIDDEN');
    expect(await code(refused('INVALID_TRANSITION'))).toBe('INVALID_TRANSITION');
    expect(await code(refused('ABOVE_LIMIT'))).toBe('AMOUNT_ABOVE_LIMIT');
    expect(await code(service({ adjust: () => ({ kind: 'ARCHIVED' }) }).adjust(access, OCC, { amount: '1.00' }, 'c'))).toBe('WORKSPACE_ARCHIVED');
    expect(await code(service({ adjust: () => ({ kind: 'DENIED' }) }).adjust(access, OCC, { amount: '1.00' }, 'c'))).toBe('ACCESS_LOST');
  });

  it('varredura devolve as contagens; recusas tipadas', async () => {
    expect(await service().rescan(access, 'c')).toEqual({ generated: 2, due: 1, scheduled: 0 });
    expect(await code(service({ rescan: { kind: 'ARCHIVED' } }).rescan(access, 'c'))).toBe('WORKSPACE_ARCHIVED');
    expect(await code(service({ rescan: { kind: 'DENIED' } }).rescan(access, 'c'))).toBe('ACCESS_LOST');
  });

  it('facilitador vê a série técnica em texto, sem dado pessoal; nunca falhou: null (D59)', async () => {
    const page = await service().listForWorkspace({ ...access, role: 'FACILITATOR' }, {});
    expect(page.items.map((i) => i.authorization)).toEqual([PARTIES, PARTIES]);
    expect(page.items.map((i) => i.recovery)).toEqual([
      { series: 1, attempts: 3, lastFailureClass: 'CONTENTION', lastFailureAt: '2026-12-03T10:05:00.000Z', nextAttemptAt: null, suspended: true, suspendedAt: '2026-12-03T10:05:00.000Z', suspensionReason: 'EXHAUSTED' },
      null,
    ]);
  });

  it('nova série: devolve a ocorrência fora da suspensão; recusas tipadas (D56)', async () => {
    const desk: WorkspaceAccess = { ...access, role: 'FACILITATOR' };
    expect((await service().retry(desk, OCC, 'c')).recovery).toMatchObject({ series: 2, attempts: 0, suspended: false });
    expect(await code(service({ retry: { kind: 'NOT_SUSPENDED' } }).retry(desk, OCC, 'c'))).toBe('INVALID_TRANSITION');
    expect(await code(service({ retry: { kind: 'ARCHIVED' } }).retry(desk, OCC, 'c'))).toBe('WORKSPACE_ARCHIVED');
    expect(await code(service({ retry: { kind: 'DENIED' } }).retry(desk, OCC, 'c'))).toBe('ACCESS_LOST');
    expect(await code(service({ retry: { kind: 'NOT_FOUND' } }).retry(desk, OCC, 'c'))).toBe('NOT_FOUND');
    expect(await code(service().retry(desk, 'nao-e-uuid', 'c'))).toBe('NOT_FOUND');
  });
});
