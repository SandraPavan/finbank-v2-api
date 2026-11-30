// Comandos do operador para a reconciliação que bloqueia (DEV-044). Saída só com identificadores, motivos e valores:
// nenhum dado pessoal. A liberação é só por aqui (não há rota HTTP que libere).
import type { IntegrityCommand } from '../../administration/cli/arguments.js';
import type { IntegrityService, ReconciliationOutcome } from '../application/integrity.service.js';
import type { ReleaseTarget } from '../domain/integrity-hold.js';
import { type DivergenceView, type HoldView, parseAccountId } from '../domain/integrity-view.js';

function divergenceLine(divergence: DivergenceView): string {
  switch (divergence.type) {
    case 'BALANCE_MISMATCH':
      return `- BALANCE_MISMATCH conta ${divergence.accountId}: saldo ${divergence.recorded}, ledger ${divergence.ledger}, diferença ${divergence.difference}`;
    case 'UNBALANCED_OPERATION':
      return `- UNBALANCED_OPERATION operação ${divergence.operationId}: lançamentos ${divergence.entryCount}, soma ${divergence.sum}, contas ${divergence.accounts.map((a) => a.accountId).join(', ')}`;
    case 'WORKSPACE_TOTAL_NONZERO':
      return `- WORKSPACE_TOTAL_NONZERO total ${divergence.total}`;
  }
}

function holdLine(hold: HoldView): string {
  const scope = hold.scope === 'WORKSPACE' ? 'workspace congelado' : `conta ${hold.accountId ?? ''}`;
  const state = hold.status === 'ACTIVE' ? 'ativo' : `liberado em ${hold.releasedAt ?? ''} (reconciliação ${hold.releaseRunId ?? ''})`;
  return `- bloqueio ${hold.holdId}: ${scope} (${hold.reason}), criado em ${hold.createdAt}, ${state}`;
}

function reconciliationText(outcome: ReconciliationOutcome): string {
  const { run, createdHolds } = outcome;
  return [
    `reconciliação ${run.runId}: ${run.consistent ? 'consistente' : `divergente (${run.divergences.length} divergência(s))`}`,
    `contas: ${run.accountCount}; operações: ${run.operationCount}`,
    ...run.divergences.map(divergenceLine),
    `bloqueios criados: ${createdHolds.length}`,
    ...createdHolds.map(holdLine),
  ].join('\n');
}

function targetOf(account: string | null): ReleaseTarget {
  return account === null ? { scope: 'WORKSPACE' } : { scope: 'ACCOUNT', accountId: parseAccountId(account) };
}

/** Executa o comando e devolve a mensagem de sucesso. Recusas seguem como erros tipados. */
export async function runIntegrityCommand(service: IntegrityService, command: IntegrityCommand, correlationId: string): Promise<string> {
  switch (command.name) {
    case 'reconcile':
      return reconciliationText(await service.reconcileAsOperator(command.alias, correlationId));
    case 'integrity list': {
      const holds = await service.holdsAsOperator(command.alias);
      return holds.length === 0 ? 'nenhum bloqueio de integridade' : holds.map(holdLine).join('\n');
    }
    case 'integrity release': {
      const target = targetOf(command.account);
      const { hold, run } = await service.releaseAsOperator(command.alias, target, command.justification, correlationId);
      return `bloqueio ${hold.holdId} liberado (reconciliação ${run.runId}, consistente para o escopo); o histórico foi preservado`;
    }
  }
}
