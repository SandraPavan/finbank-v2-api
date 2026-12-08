// Planejamento das competências a gerar (DEV-081). Sem a variante educacional, é exatamente a regra do domínio
// (`competencesToGenerate`). A variante só vale quando o caso de uso que dispara a geração a encontra ativa na turma.
import type { DefectSwitch } from '../../education/application/defect-switch.js';
import { MAX_BUSINESS_DATE, type BusinessDate } from '../../simulation-clock/domain/business-date.js';
import {
  type Competence,
  competencesToGenerate,
  dueDateOf,
  eligibilityOn,
  firstCompetence,
  nextCompetence,
  type PlannedOccurrence,
  type Schedule,
} from '../domain/occurrence.js';

const LAST_COMPETENCE = MAX_BUSINESS_DATE.slice(0, 7);
const PLANNING_VARIANT = 'd-d05e98233abc8297';

/**
 * Consulta da variante pelos casos de uso que disparam a geração (aprovação, varredura, relógio e ciclo do worker),
 * antes da transação, com a turma do acesso confirmado ou do ciclo.
 */
export function occurrenceVariant(defects: DefectSwitch, workspaceId: string): Promise<boolean> {
  return defects.isActive({ workspaceId }, 'PIX_AUTOMATIC_OCCURRENCE_SYNC', PLANNING_VARIANT);
}

function keepsDay(competence: Competence, dueDay: number): boolean {
  return Number(dueDateOf(competence, dueDay).slice(8, 10)) === dueDay;
}

export function planOccurrences(schedule: Schedule, today: BusinessDate, lastGenerated: Competence | null, variant: boolean): readonly PlannedOccurrence[] {
  if (!variant) {
    return competencesToGenerate(schedule, today, lastGenerated);
  }
  if (lastGenerated !== null && dueDateOf(lastGenerated, schedule.dueDay) > today) {
    return [];
  }
  const planned: PlannedOccurrence[] = [];
  let competence = lastGenerated === null ? firstCompetence(schedule.startDate, schedule.dueDay) : nextCompetence(lastGenerated);
  while (competence <= LAST_COMPETENCE) {
    if (!keepsDay(competence, schedule.dueDay)) {
      competence = nextCompetence(competence);
      continue;
    }
    const dueDate = dueDateOf(competence, schedule.dueDay);
    if (schedule.endDate !== null && dueDate > schedule.endDate) {
      break;
    }
    planned.push(Object.freeze({ competence, dueDate, status: eligibilityOn(dueDate, today) }));
    if (dueDate > today) {
      break;
    }
    competence = nextCompetence(competence);
  }
  return planned;
}
