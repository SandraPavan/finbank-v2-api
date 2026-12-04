import { describe, expect, it } from 'vitest';
import {
  assertClockStep,
  type BusinessDate,
  ClockStepTooLargeError,
  dayNumber,
  InvalidBusinessDateError,
  MAX_BUSINESS_DATE,
  MAX_CLOCK_STEP_DAYS,
  MIN_BUSINESS_DATE,
  parseBusinessDate,
} from '../../../src/simulation-clock/domain/business-date.js';

describe('data de negócio simulada', () => {
  it.each(['2000-01-01', '2099-12-31', '2024-02-29', '2000-02-29', '2027-01-31', '2027-04-30', '2026-11-25'])('aceita %s sem alterar', (raw) => {
    expect(parseBusinessDate(raw)).toBe(raw);
  });

  it.each([
    ['dia inexistente', '2027-02-30'],
    ['29 de fevereiro em ano comum', '2027-02-29'],
    ['29 de fevereiro em centenário não bissexto', '2100-02-29'],
    ['31 em mês de 30 dias', '2027-04-31'],
    ['mês 13', '2027-13-01'],
    ['mês 0', '2027-00-10'],
    ['dia 0', '2027-01-00'],
    ['antes da faixa', '1999-12-31'],
    ['depois da faixa', '2100-01-01'],
    ['com hora', '2027-01-01T00:00:00Z'],
    ['sem zeros', '2027-1-1'],
    ['barras', '01/01/2027'],
    ['espaços', ' 2027-01-01'],
    ['quebra de linha', '2027-01-01\n'],
    ['dígitos não ASCII', '２０２７-01-01'],
    ['vazio', ''],
  ])('recusa %s', (_label, raw) => {
    expect(() => parseBusinessDate(raw)).toThrow(InvalidBusinessDateError);
  });

  it('a mensagem cita a faixa e nunca o valor recebido', () => {
    const error = (() => {
      try {
        parseBusinessDate('1999-12-31');
      } catch (e) {
        return e as Error;
      }
      return new Error('não lançou');
    })();
    expect(error.message).toContain(MIN_BUSINESS_DATE);
    expect(error.message).toContain(MAX_BUSINESS_DATE);
    expect(error.message).not.toContain('1999-12-31');
  });
});

describe('passo máximo do relógio (DEV-061)', () => {
  const d = (raw: string): BusinessDate => parseBusinessDate(raw);

  it('366 dias', () => {
    expect(MAX_CLOCK_STEP_DAYS).toBe(366);
  });

  it.each([
    ['exatamente 366 dias, atravessando 29 de fevereiro', '2027-03-01', '2028-03-01'],
    ['366 dias em ano comum', '2026-01-01', '2027-01-02'],
    ['um dia', '2099-12-30', '2099-12-31'],
    ['mesma data', '2027-01-01', '2027-01-01'],
    ['retrocesso de décadas', '2099-12-31', '2000-01-01'],
  ])('aceita %s', (_label, from, to) => {
    expect(() => assertClockStep(d(from), d(to))).not.toThrow();
  });

  it.each([
    ['367 dias', '2026-01-01', '2027-01-03'],
    ['um ano bissexto mais um dia', '2027-03-01', '2028-03-02'],
    ['de ponta a ponta da faixa', '2000-01-01', '2099-12-31'],
  ])('recusa %s, sem citar as datas', (_label, from, to) => {
    expect(() => assertClockStep(d(from), d(to))).toThrow(ClockStepTooLargeError);
    try {
      assertClockStep(d(from), d(to));
    } catch (error) {
      expect((error as Error).message).not.toContain(from);
      expect((error as Error).message).not.toContain(to);
    }
  });

  it('distância em dias pelo calendário, sem fuso', () => {
    expect(dayNumber(d('2028-03-01')) - dayNumber(d('2027-03-01'))).toBe(366);
    expect(dayNumber(d('2000-01-02')) - dayNumber(d('2000-01-01'))).toBe(1);
  });
});
