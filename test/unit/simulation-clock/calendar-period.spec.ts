import { describe, expect, it } from 'vitest';
import { InvalidPeriodError, MAX_PERIOD_DAYS, parseCalendarPeriod } from '../../../src/simulation-clock/domain/calendar-period.js';

describe('período de calendário', () => {
  it('pontas opcionais e inclusivas; o mesmo dia é um período válido', () => {
    expect(parseCalendarPeriod({})).toEqual({ from: null, to: null });
    expect(parseCalendarPeriod({ from: '2026-11-30' })).toEqual({ from: '2026-11-30', to: null });
    expect(parseCalendarPeriod({ to: '2026-11-30' })).toEqual({ from: null, to: '2026-11-30' });
    expect(parseCalendarPeriod({ from: '2026-11-30', to: '2026-11-30' })).toEqual({ from: '2026-11-30', to: '2026-11-30' });
  });

  it(`até ${MAX_PERIOD_DAYS} dias contando as duas pontas, inclusive em ano bissexto`, () => {
    expect(MAX_PERIOD_DAYS).toBe(366);
    expect(parseCalendarPeriod({ from: '2028-01-01', to: '2028-12-31' })).toEqual({ from: '2028-01-01', to: '2028-12-31' });
    expect(() => parseCalendarPeriod({ from: '2027-01-01', to: '2028-01-02' })).toThrow(InvalidPeriodError);
  });

  it.each<[Record<string, unknown>, string[]]>([
    [{ from: '2026-13-01' }, ['from']],
    [{ to: '30/11/2026' }, ['to']],
    [{ from: '1999-12-31' }, ['from']],
    [{ from: ['2026-11-01'] }, ['from']],
    [{ from: 'x', to: 'y' }, ['from', 'to']],
    [{ from: '2026-11-30', to: '2026-11-29' }, ['from', 'to']],
  ])('%j recusado com %j, sem eco', (query, fields) => {
    try {
      parseCalendarPeriod(query);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidPeriodError);
      expect((error as InvalidPeriodError).fields).toEqual(fields);
      expect((error as Error).message).not.toMatch(/2026|30\//);
    }
  });
});
