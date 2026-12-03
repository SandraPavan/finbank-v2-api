import type { DefectCatalog } from '../defect-catalog.js';
import { type EnvironmentKind, parseOperation, type WorkspaceEducationalConfig } from '../educational-mode.js';
import { defaultWorkspaceConfig, isDefectActive, resolve } from '../educational-policy.js';
import type { EducationalConfigStore } from './educational-config.service.js';

/** Token de injeção da porta; único ponto da educação que outros módulos podem importar. */
export const DEFECT_SWITCH = Symbol('DEFECT_SWITCH');

/**
 * Consulta usada pelos casos de uso: o defeito está ativo nesta operação, neste workspace?
 *
 * `workspaceId` vem do acesso confirmado ou da resolução que o próprio caso de uso já faz
 * (por exemplo, pelo alias da rota), nunca de um campo enviado pelo cliente.
 * Operação fora do catálogo é erro de programação e rejeita a chamada.
 */
export interface DefectSwitch {
  isActive(scope: { readonly workspaceId: string }, operation: string, defectId: string): Promise<boolean>;
}

export interface DefectSwitchDependencies {
  readonly store: Pick<EducationalConfigStore, 'current'>;
  readonly catalog: DefectCatalog;
  readonly environment: EnvironmentKind;
}

/**
 * Lê a revisão vigente a cada consulta (sem cache) e resolve com o catálogo e o ambiente.
 * Falha de leitura resulta em inativo, sem registro: a operação segue o comportamento padrão.
 */
export class ConfiguredDefectSwitch implements DefectSwitch {
  constructor(private readonly deps: DefectSwitchDependencies) {}

  async isActive(scope: { readonly workspaceId: string }, operation: string, defectId: string): Promise<boolean> {
    const { store, catalog, environment } = this.deps;
    parseOperation(operation, catalog);
    let config: WorkspaceEducationalConfig | null;
    try {
      config = await store.current(scope.workspaceId);
    } catch {
      return false;
    }
    const effective = config ?? defaultWorkspaceConfig(scope.workspaceId, catalog);
    return isDefectActive(resolve(effective, catalog, environment), operation, defectId, catalog);
  }
}
