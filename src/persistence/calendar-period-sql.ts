import { Prisma } from '../generated/prisma/client.js';
import { CLOCK_TIME_ZONE } from '../simulation-clock/domain/business-date.js';
import type { CalendarPeriod } from '../simulation-clock/domain/calendar-period.js';

/**
 * Condição de período sobre uma coluna de instante: do início do dia `from` ao fim do dia `to`, no calendário de
 * CLOCK_TIME_ZONE. A conversão é do PostgreSQL (fuso e eventuais mudanças de horário), nunca aritmética no código.
 * Devolve uma condição começando por AND, ou vazio sem período.
 */
export function periodCondition(column: Prisma.Sql, period: CalendarPeriod): Prisma.Sql {
  const from = period.from === null ? Prisma.empty : Prisma.sql`AND ${column} >= ((${period.from}::date)::timestamp AT TIME ZONE ${CLOCK_TIME_ZONE})`;
  const to = period.to === null ? Prisma.empty : Prisma.sql`AND ${column} < (((${period.to}::date) + 1)::timestamp AT TIME ZONE ${CLOCK_TIME_ZONE})`;
  return Prisma.sql`${from} ${to}`;
}
