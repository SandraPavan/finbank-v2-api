// Regras puras das ocorrências de PIX Automático (DEV-055): vencimento, competências a gerar, elegibilidade, ajuste e
// filtros. Sem relógio real nem banco.
import { describe, expect, it } from 'vitest';
import { InvalidAuthorizationRequestError } from '../../../src/pix-automatic/domain/authorization.js';
import {
  adjust,
  type AdjustSnapshot,
  competencesToGenerate,
  dueDateOf,
  eligibilityOn,
  encodeOccurrenceCursor,
  firstCompetence,
  nextCompetence,
  parseAmountAdjustment,
  parseOccurrenceListQuery,
} from '../../../src/pix-automatic/domain/occurrence.js';
import { type BusinessDate, parseBusinessDate } from '../../../src/simulation-clock/domain/business-date.js';

const d = (raw: string): BusinessDate => parseBusinessDate(raw);
const schedule = (dueDay: number, startDate: string, endDate: string | null = null) => ({ dueDay, startDate: d(startDate), endDate: endDate === null ? null : d(endDate) });

describe('vencimento por competência (baseline 04 §9)', () => {
  it('dia 31: último dia nos meses menores, sem alterar o dia original', () => {
    expect(['2027-01', '2027-02', '2027-03', '2027-04'].map((c) => dueDateOf(c, 31))).toEqual(['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
  });

  it('fevereiro bissexto e dias 29 e 30; dia 1', () => {
    expect(dueDateOf('2028-02', 31)).toBe('2028-02-29');
    expect(dueDateOf('2028-02', 29)).toBe('2028-02-29');
    expect(dueDateOf('2027-02', 29)).toBe('2027-02-28');
    expect(dueDateOf('2027-02', 30)).toBe('2027-02-28');
  });

  it('dia 1 e virada de ano', () => {
    expect(dueDateOf('2027-12', 1)).toBe('2027-12-01');
    expect(nextCompetence('2027-12')).toBe('2028-01');
    expect(nextCompetence('2027-09')).toBe('2027-10');
  });
});

describe('primeira competência (D45)', () => {
  it('a do primeiro vencimento igual ou posterior à data inicial', () => {
    expect(firstCompetence(d('2027-01-10'), 5)).toBe('2027-02');
    expect(firstCompetence(d('2027-01-10'), 10)).toBe('2027-01');
    expect(firstCompetence(d('2027-01-10'), 31)).toBe('2027-01');
    expect(firstCompetence(d('2027-02-28'), 31)).toBe('2027-02');
    expect(firstCompetence(d('2027-12-15'), 1)).toBe('2028-01');
  });
});

describe('competências a gerar (D44)', () => {
  it('na aprovação, antes do vencimento: só a primeira, SCHEDULED', () => {
    expect(competencesToGenerate(schedule(5, '2027-01-10'), d('2027-01-03'), null)).toEqual([{ competence: '2027-02', dueDate: '2027-02-05', status: 'SCHEDULED' }]);
  });

  it('com a primeira já vencida: ela DUE e mais a próxima futura', () => {
    expect(competencesToGenerate(schedule(10, '2027-01-10'), d('2027-01-10'), null)).toEqual([
      { competence: '2027-01', dueDate: '2027-01-10', status: 'DUE' },
      { competence: '2027-02', dueDate: '2027-02-10', status: 'SCHEDULED' },
    ]);
  });

  it('salto de vários meses: uma por competência, sem pular, e mais a próxima futura (§15)', () => {
    const planned = competencesToGenerate(schedule(31, '2027-01-01'), d('2027-04-30'), '2027-01');
    expect(planned).toEqual([
      { competence: '2027-02', dueDate: '2027-02-28', status: 'DUE' },
      { competence: '2027-03', dueDate: '2027-03-31', status: 'DUE' },
      { competence: '2027-04', dueDate: '2027-04-30', status: 'DUE' },
      { competence: '2027-05', dueDate: '2027-05-31', status: 'SCHEDULED' },
    ]);
  });

  it('a última gerada ainda futura: nada a gerar (repetir não duplica)', () => {
    expect(competencesToGenerate(schedule(10, '2027-01-10'), d('2027-01-15'), '2027-02')).toEqual([]);
  });

  it('nunca depois da data final; com a data final passada, só as que vencem até ela', () => {
    expect(competencesToGenerate(schedule(30, '2027-01-01', '2027-06-30'), d('2027-07-15'), '2027-01').map((p) => p.competence)).toEqual(['2027-02', '2027-03', '2027-04', '2027-05', '2027-06']);
    expect(competencesToGenerate(schedule(30, '2027-01-01', '2027-06-29'), d('2027-07-15'), '2027-01').map((p) => p.competence)).toEqual(['2027-02', '2027-03', '2027-04', '2027-05']);
    expect(competencesToGenerate(schedule(10, '2027-01-10', '2027-01-20'), d('2027-01-10'), '2027-01')).toEqual([]);
  });

  it('salto até o fim da faixa do relógio sem passar de 2099-12', () => {
    const planned = competencesToGenerate(schedule(15, '2027-01-01'), d('2099-12-31'), null);
    expect(planned).toHaveLength(12 * 73);
    expect(planned.at(-1)).toEqual({ competence: '2099-12', dueDate: '2099-12-15', status: 'DUE' });
  });
});

describe('elegibilidade (§11; D38)', () => {
  it('DUE a partir do vencimento, SCHEDULED antes (retrocesso volta a SCHEDULED)', () => {
    expect(eligibilityOn(d('2027-02-05'), d('2027-02-04'))).toBe('SCHEDULED');
    expect(eligibilityOn(d('2027-02-05'), d('2027-02-05'))).toBe('DUE');
    expect(eligibilityOn(d('2027-02-05'), d('2027-03-01'))).toBe('DUE');
  });
});

describe('ajuste de valor (§10; N3, D41)', () => {
  const open: AdjustSnapshot = { status: 'SCHEDULED', amountCents: 1_000n, approvedLimitCents: 1_500n, party: 'RECEIVER' };

  it('o recebedor ajusta SCHEDULED ou DUE até o limite, inclusive abaixo do valor padrão', () => {
    expect(adjust(open, 1_500n)).toEqual({ kind: 'APPLY', amountCents: 1_500n });
    expect(adjust({ ...open, status: 'DUE' }, 1n)).toEqual({ kind: 'APPLY', amountCents: 1n });
  });

  it('acima do limite é recusado; o mesmo valor é repetição', () => {
    expect(adjust(open, 1_501n)).toEqual({ kind: 'ABOVE_LIMIT' });
    expect(adjust(open, 1_000n)).toEqual({ kind: 'REPLAY' });
  });

  it('o pagador não ajusta; depois do processamento ou cancelada, transição inválida', () => {
    expect(adjust({ ...open, party: 'PAYER' }, 1_200n)).toEqual({ kind: 'FORBIDDEN' });
    for (const status of ['PROCESSING', 'COMPLETED', 'REJECTED', 'CANCELLED'] as const) {
      expect(adjust({ ...open, status }, 1_200n), status).toEqual({ kind: 'INVALID_TRANSITION' });
      expect(adjust({ ...open, status }, 1_000n), status).toEqual({ kind: 'INVALID_TRANSITION' });
    }
  });

  it('corpo: exatamente amount, texto decimal positivo com duas casas', () => {
    expect(parseAmountAdjustment({ amount: '12.34' })).toEqual({ amountCents: 1_234n });
    for (const body of [{ amount: 12.34 }, { amount: '0.00' }, { amount: '-1.00' }, { amount: '1.234' }, { amount: '1,00' }, { amount: '1e2' }, {}, null, [], 'x']) {
      expect(() => parseAmountAdjustment(body), JSON.stringify(body)).toThrow(InvalidAuthorizationRequestError);
    }
    expect(() => parseAmountAdjustment({ amount: '1.00', extra: true })).toThrow(InvalidAuthorizationRequestError);
  });
});

describe('filtros das listas', () => {
  it('status, limit e cursor; desconhecidos e inválidos são 400', () => {
    expect(parseOccurrenceListQuery({})).toEqual({ status: null, limit: 20, after: null });
    const cursor = encodeOccurrenceCursor({ dueDate: d('2027-02-05'), occurrenceId: '33333333-3333-4333-8333-333333333333' });
    expect(parseOccurrenceListQuery({ status: 'DUE', limit: '5', cursor })).toEqual({ status: 'DUE', limit: 5, after: { dueDate: '2027-02-05', occurrenceId: '33333333-3333-4333-8333-333333333333' } });
    for (const query of [{ status: 'EXPIRED' }, { limit: '0' }, { limit: '101' }, { cursor: 'x' }, { role: 'PAYER' }]) {
      expect(() => parseOccurrenceListQuery(query), JSON.stringify(query)).toThrow(InvalidAuthorizationRequestError);
    }
  });
});
