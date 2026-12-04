// Avanço longo do relógio em passos aceitos pela API (DEV-061): no máximo MAX_CLOCK_STEP_DAYS por mudança.
import { dayNumber, MAX_CLOCK_STEP_DAYS, parseBusinessDate } from '../../src/simulation-clock/domain/business-date.js';

function plusDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/** Datas a gravar, em ordem, para ir de `from` a `to`: vazio se iguais; retrocesso em uma mudança. */
export function clockSteps(from: string, to: string): string[] {
  const distance = dayNumber(parseBusinessDate(to)) - dayNumber(parseBusinessDate(from));
  if (distance === 0) {
    return [];
  }
  if (distance < 0) {
    return [to];
  }
  const steps: string[] = [];
  let current = from;
  while (dayNumber(parseBusinessDate(to)) - dayNumber(parseBusinessDate(current)) > MAX_CLOCK_STEP_DAYS) {
    current = plusDays(current, MAX_CLOCK_STEP_DAYS);
    steps.push(current);
  }
  steps.push(to);
  return steps;
}
