// Período de calendário para filtros de consulta: datas `YYYY-MM-DD` inclusivas, cada ponta opcional.
// As datas são do calendário de CLOCK_TIME_ZONE; a conversão para instantes é feita no banco. Puro: sem relógio.
import { type BusinessDate, InvalidBusinessDateError, parseBusinessDate } from './business-date.js';

/** Maior intervalo aceito quando as duas pontas são informadas, em dias, contando as duas pontas. */
export const MAX_PERIOD_DAYS = 366;

export interface CalendarPeriod {
  readonly from: BusinessDate | null;
  readonly to: BusinessDate | null;
}

/** Campos do período recusados pelo formato (400), sem valores. */
export class InvalidPeriodError extends Error {
  constructor(readonly fields: readonly string[]) {
    super(`Período inválido: ${fields.join(', ')}.`);
    this.name = 'InvalidPeriodError';
  }
}

function date(raw: unknown, field: string, wrong: string[]): BusinessDate | null {
  if (raw === undefined) {
    return null;
  }
  try {
    if (typeof raw !== 'string') {
      throw new InvalidBusinessDateError();
    }
    return parseBusinessDate(raw);
  } catch (error) {
    if (!(error instanceof InvalidBusinessDateError)) {
      throw error;
    }
    wrong.push(field);
    return null;
  }
}

const dayNumber = (value: BusinessDate): number => Date.UTC(Number(value.slice(0, 4)), Number(value.slice(5, 7)) - 1, Number(value.slice(8, 10))) / 86_400_000;

/** `from` e `to` opcionais; início depois do fim ou intervalo acima do máximo recusam as duas pontas. */
export function parseCalendarPeriod(query: Readonly<Record<string, unknown>>): CalendarPeriod {
  const wrong: string[] = [];
  const from = date(query['from'], 'from', wrong);
  const to = date(query['to'], 'to', wrong);
  if (wrong.length > 0) {
    throw new InvalidPeriodError(wrong);
  }
  if (from !== null && to !== null && (from > to || dayNumber(to) - dayNumber(from) + 1 > MAX_PERIOD_DAYS)) {
    throw new InvalidPeriodError(['from', 'to']);
  }
  return Object.freeze({ from, to });
}
