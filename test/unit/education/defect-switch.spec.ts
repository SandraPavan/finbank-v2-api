import { describe, expect, it } from 'vitest';
import { ConfiguredDefectSwitch } from '../../../src/education/application/defect-switch.js';
import { DEFECT_CATALOG, type DefectCatalog, OPERATION_KEYS } from '../../../src/education/defect-catalog.js';
import { ENVIRONMENT_KINDS, type EnvironmentKind, hashLabCode, type WorkspaceEducationalConfig } from '../../../src/education/educational-mode.js';
import { CODE_1, FIXTURE_CATALOG, ID_A, ID_B, ID_C, OP_X, OP_Y, VERSION, WS_A, WS_B } from './fixture-catalog.js';

const base = { workspaceId: WS_A, revision: 2, catalogVersion: VERSION };
const LAB_1: WorkspaceEducationalConfig = { ...base, mode: 'STUDENT', preset: { kind: 'LAB', codeHash: hashLabCode(CODE_1) } };
const ALL: WorkspaceEducationalConfig = { ...base, mode: 'STUDENT', preset: { kind: 'ALL' } };
const CONTROLLED_C: WorkspaceEducationalConfig = { ...base, mode: 'CONTROLLED', enabledDefectIds: [ID_C] };

/** Store em memória: devolve a revisão gravada só para o próprio workspace. */
function switchWith(configs: WorkspaceEducationalConfig[], environment: EnvironmentKind, catalog: DefectCatalog = FIXTURE_CATALOG) {
  const reads: string[] = [];
  const store = {
    current: (workspaceId: string) => {
      reads.push(workspaceId);
      return Promise.resolve(configs.find((c) => c.workspaceId === workspaceId) ?? null);
    },
  };
  return { gate: new ConfiguredDefectSwitch({ store, catalog, environment }), reads };
}

describe('padrão sem defeitos (catálogo de produção)', () => {
  const stored = (['STUDENT', 'CONTROLLED'] as const).map(
    (mode): WorkspaceEducationalConfig =>
      mode === 'STUDENT'
        ? { ...base, catalogVersion: DEFECT_CATALOG.version, mode, preset: { kind: 'ALL' } }
        : { ...base, catalogVersion: DEFECT_CATALOG.version, mode, enabledDefectIds: [] },
  );
  const matrix = ENVIRONMENT_KINDS.flatMap((env) => [[], ...stored.map((c) => [c])].map((configs) => [env, configs] as const));

  it.each(matrix)('%s: toda operação inativa', async (env, configs) => {
    const { gate } = switchWith([...configs], env, DEFECT_CATALOG);
    for (const operation of OPERATION_KEYS) {
      for (const id of [ID_A, ID_B, ID_C]) {
        expect(await gate.isActive({ workspaceId: WS_A }, operation, id)).toBe(false);
      }
    }
  });
});

describe('ativação por workspace (catálogo fictício)', () => {
  it('preset de laboratório: ativo só no workspace configurado e na operação declarada', async () => {
    const { gate, reads } = switchWith([LAB_1], 'ISOLATED');
    expect(await gate.isActive({ workspaceId: WS_A }, OP_X, ID_A)).toBe(true);
    expect(await gate.isActive({ workspaceId: WS_B }, OP_X, ID_A)).toBe(false);
    expect(await gate.isActive({ workspaceId: WS_A }, OP_Y, ID_A)).toBe(false);
    expect(await gate.isActive({ workspaceId: WS_A }, OP_X, ID_C)).toBe(false);
    expect(reads).toEqual([WS_A, WS_B, WS_A, WS_A]);
  });

  it('CONTROLLED: ativo só o selecionado, nas operações declaradas', async () => {
    const { gate } = switchWith([CONTROLLED_C], 'ISOLATED');
    expect(await gate.isActive({ workspaceId: WS_A }, OP_X, ID_C)).toBe(true);
    expect(await gate.isActive({ workspaceId: WS_A }, OP_Y, ID_C)).toBe(true);
    expect(await gate.isActive({ workspaceId: WS_A }, OP_X, ID_A)).toBe(false);
  });

  it('workspace sem configuração: padrão sem defeitos', async () => {
    const { gate } = switchWith([], 'ISOLATED');
    expect(await gate.isActive({ workspaceId: WS_A }, OP_X, ID_A)).toBe(false);
  });
});

describe('política do ambiente e do catálogo', () => {
  it('defeito que afeta segurança nunca ativo em SHARED', async () => {
    expect(await switchWith([LAB_1], 'SHARED').gate.isActive({ workspaceId: WS_A }, OP_Y, ID_B)).toBe(false);
    expect(await switchWith([LAB_1], 'ISOLATED').gate.isActive({ workspaceId: WS_A }, OP_Y, ID_B)).toBe(true);
  });

  it('ambiente fora do permitido: inativo', async () => {
    expect(await switchWith([CONTROLLED_C], 'SHARED').gate.isActive({ workspaceId: WS_A }, OP_X, ID_C)).toBe(false);
    expect(await switchWith([ALL], 'SHARED').gate.isActive({ workspaceId: WS_A }, OP_X, ID_C)).toBe(false);
  });

  it('revisão de outra versão do catálogo (stale): inativo', async () => {
    const stale: WorkspaceEducationalConfig = { ...LAB_1, catalogVersion: '2025.01.1' };
    expect(await switchWith([stale], 'ISOLATED').gate.isActive({ workspaceId: WS_A }, OP_X, ID_A)).toBe(false);
  });

  it('operação fora do catálogo é erro de programação, sem ler a configuração e sem ecoar o valor', async () => {
    const { gate, reads } = switchWith([LAB_1], 'ISOLATED');
    const error = await gate.isActive({ workspaceId: WS_A }, 'OPERACAO_INEXISTENTE', ID_A).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).not.toContain('OPERACAO_INEXISTENTE');
    expect(reads).toEqual([]);
  });
});

describe('falha fechada', () => {
  it('falha de leitura: inativo, sem propagar a causa', async () => {
    const store = { current: () => Promise.reject(new Error('conexão recusada')) };
    const gate = new ConfiguredDefectSwitch({ store, catalog: FIXTURE_CATALOG, environment: 'ISOLATED' });
    await expect(gate.isActive({ workspaceId: WS_A }, OP_X, ID_A)).resolves.toBe(false);
  });

  it('leitura a cada consulta: a revisão nova vale na próxima chamada', async () => {
    const configs: WorkspaceEducationalConfig[] = [LAB_1];
    const { gate } = switchWith(configs, 'ISOLATED');
    expect(await gate.isActive({ workspaceId: WS_A }, OP_X, ID_A)).toBe(true);
    configs[0] = { ...base, revision: 3, mode: 'STUDENT', preset: { kind: 'NONE' } };
    expect(await gate.isActive({ workspaceId: WS_A }, OP_X, ID_A)).toBe(false);
  });
});
