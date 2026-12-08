// Catálogo de defeitos educacionais. Nenhum defeito vale sem escolha explícita na configuração da turma.
// Identificadores são opacos e não descrevem o defeito. Presets são indexados pelo
// SHA-256 do código do laboratório; o código em si nunca entra neste repositório.
import {
  CODE_HASH_PATTERN,
  ENVIRONMENT_KINDS,
  type EnvironmentKind,
  InvalidEducationalConfigError,
} from './educational-mode.js';

/** `d-` + 16 caracteres hexadecimais minúsculos. */
export const DEFECT_ID_PATTERN = /^d-[0-9a-f]{16}$/;
/** `AAAA.MM.N`: ano, mês e sequência. Comparada por igualdade. */
export const CATALOG_VERSION_PATTERN = /^[0-9]{4}\.(0[1-9]|1[0-2])\.[1-9][0-9]{0,3}$/;
/** Chave pública e estável de uma operação da aplicação. */
export const OPERATION_KEY_PATTERN = /^[A-Z][A-Z0-9_]{2,63}$/;

/**
 * Operações que um caso de uso pode informar ao consultar a ativação de um defeito: as de cliente e as etapas do
 * sistema que elas disparam. Lista pública e estável: cobre todas as operações de cliente, independentemente de haver
 * defeito; uma etapa do sistema entra quando uma história precisa dela.
 */
export const OPERATION_KEYS: readonly string[] = Object.freeze([
  'ACCOUNT_OPENING_REQUEST',
  'ACCOUNT_OPENING_STATUS',
  'ACCOUNT_BALANCE_READ',
  'ACCOUNT_STATEMENT_READ',
  'PIX_KEY_REGISTER',
  'PIX_KEY_LIST',
  'PIX_KEY_DELETE',
  'PIX_PAYMENT_PREVIEW',
  'PIX_PAYMENT_CONFIRM',
  'PIX_PAYMENT_HISTORY',
  'PIX_PAYMENT_RECEIPT',
  'BR_CODE_GENERATE',
  'BR_CODE_INTERPRET',
  'PIX_AUTOMATIC_AUTHORIZATION_REQUEST',
  'PIX_AUTOMATIC_AUTHORIZATION_LIST',
  'PIX_AUTOMATIC_AUTHORIZATION_READ',
  'PIX_AUTOMATIC_AUTHORIZATION_APPROVE',
  'PIX_AUTOMATIC_AUTHORIZATION_REJECT',
  'PIX_AUTOMATIC_AUTHORIZATION_CANCEL',
  'PIX_AUTOMATIC_OCCURRENCE_LIST',
  'PIX_AUTOMATIC_OCCURRENCE_ADJUST',
  'PIX_AUTOMATIC_OCCURRENCE_SYNC',
  'PIX_AUTOMATIC_OCCURRENCE_EXECUTE',
]);

export interface DefectDefinition {
  readonly id: string;
  /** Enfraquece autenticação, autorização, isolamento ou sigilo. Nunca em SHARED. */
  readonly affectsSecurity: boolean;
  readonly allowedEnvironments: readonly EnvironmentKind[];
  /** Operações afetadas; ao menos uma. */
  readonly operations: readonly string[];
  /** Defeitos que não podem estar ativos junto com este (relação simétrica). */
  readonly incompatibleWith: readonly string[];
}

export interface LabPreset {
  /** SHA-256 (hex minúsculo) do código do laboratório. */
  readonly codeHash: string;
  readonly defectIds: readonly string[];
}

export interface DefectCatalog {
  readonly version: string;
  readonly operations: readonly string[];
  readonly defects: readonly DefectDefinition[];
  readonly labPresets: readonly LabPreset[];
}

/** Algum par da lista é incompatível? Independe da ordem. */
export function hasIncompatiblePair(ids: readonly string[], catalog: DefectCatalog): boolean {
  const chosen = new Set(ids);
  return catalog.defects.some((defect) => chosen.has(defect.id) && defect.incompatibleWith.some((other) => chosen.has(other)));
}

function fail(field: string, rule: string): never {
  throw new InvalidEducationalConfigError(field, rule);
}

/** Garante a integridade de um catálogo: versão, operações, ids, ambientes, compatibilidade e presets. */
export function validateCatalog(catalog: DefectCatalog): DefectCatalog {
  if (typeof catalog.version !== 'string' || !CATALOG_VERSION_PATTERN.test(catalog.version)) {
    fail('catálogo.version', 'deve seguir AAAA.MM.N');
  }
  const operations = new Set<string>();
  for (const operation of catalog.operations) {
    if (typeof operation !== 'string' || !OPERATION_KEY_PATTERN.test(operation) || operations.has(operation)) {
      fail('catálogo.operations', 'exige chaves válidas e únicas');
    }
    operations.add(operation);
  }
  const defects = new Map<string, DefectDefinition>();
  for (const defect of catalog.defects) {
    if (!DEFECT_ID_PATTERN.test(defect.id) || defects.has(defect.id)) {
      fail('catálogo.defects', 'exige ids opacos válidos e únicos');
    }
    if (
      typeof defect.affectsSecurity !== 'boolean' ||
      defect.allowedEnvironments.length === 0 ||
      defect.allowedEnvironments.some((env) => !(ENVIRONMENT_KINDS as readonly string[]).includes(env))
    ) {
      fail('catálogo.defects', 'exige affectsSecurity e ambientes conhecidos');
    }
    if (defect.operations.length === 0 || new Set(defect.operations).size !== defect.operations.length || defect.operations.some((op) => !operations.has(op))) {
      fail('catálogo.defects', 'exige operações do catálogo, sem repetição');
    }
    defects.set(defect.id, defect);
  }
  for (const defect of catalog.defects) {
    for (const other of defect.incompatibleWith) {
      const peer = defects.get(other);
      if (other === defect.id || peer === undefined || !peer.incompatibleWith.includes(defect.id)) {
        fail('catálogo.defects', 'exige incompatibilidades simétricas entre defeitos existentes');
      }
    }
    if (new Set(defect.incompatibleWith).size !== defect.incompatibleWith.length) {
      fail('catálogo.defects', 'exige incompatibilidades sem repetição');
    }
  }
  const codeHashes = new Set<string>();
  for (const lab of catalog.labPresets) {
    if (!CODE_HASH_PATTERN.test(lab.codeHash) || codeHashes.has(lab.codeHash)) {
      fail('catálogo.labPresets', 'exige hashes SHA-256 válidos e únicos');
    }
    if (lab.defectIds.length === 0 || lab.defectIds.some((id) => !defects.has(id))) {
      fail('catálogo.labPresets', 'exige defeitos existentes no catálogo');
    }
    if (new Set(lab.defectIds).size !== lab.defectIds.length || hasIncompatiblePair(lab.defectIds, catalog)) {
      fail('catálogo.labPresets', 'exige defeitos compatíveis e sem repetição');
    }
    codeHashes.add(lab.codeHash);
  }
  return catalog;
}

export const DEFECT_CATALOG: DefectCatalog = validateCatalog(
  Object.freeze({
    version: '2026.12.6',
    operations: OPERATION_KEYS,
    defects: Object.freeze([
      Object.freeze({
        id: 'd-d876d8d6b828d035',
        affectsSecurity: false,
        allowedEnvironments: Object.freeze(['ISOLATED', 'SHARED'] as const),
        operations: Object.freeze(['ACCOUNT_OPENING_REQUEST']),
        incompatibleWith: Object.freeze([]),
      }),
      Object.freeze({
        id: 'd-74c8226022445c5f',
        affectsSecurity: false,
        allowedEnvironments: Object.freeze(['ISOLATED', 'SHARED'] as const),
        operations: Object.freeze(['PIX_PAYMENT_PREVIEW', 'PIX_PAYMENT_CONFIRM']),
        incompatibleWith: Object.freeze([]),
      }),
      Object.freeze({
        id: 'd-3e39234010e2b6c4',
        affectsSecurity: false,
        allowedEnvironments: Object.freeze(['ISOLATED', 'SHARED'] as const),
        operations: Object.freeze(['ACCOUNT_STATEMENT_READ']),
        incompatibleWith: Object.freeze([]),
      }),
      Object.freeze({
        id: 'd-75453d24587b961c',
        affectsSecurity: false,
        allowedEnvironments: Object.freeze(['ISOLATED', 'SHARED'] as const),
        operations: Object.freeze(['BR_CODE_INTERPRET']),
        incompatibleWith: Object.freeze([]),
      }),
      Object.freeze({
        id: 'd-dcd4090f3d2d86d3',
        affectsSecurity: false,
        allowedEnvironments: Object.freeze(['ISOLATED', 'SHARED'] as const),
        operations: Object.freeze(['BR_CODE_INTERPRET']),
        incompatibleWith: Object.freeze([]),
      }),
      Object.freeze({
        id: 'd-7b8017ebf8b60cc1',
        affectsSecurity: false,
        allowedEnvironments: Object.freeze(['ISOLATED'] as const),
        operations: Object.freeze(['PIX_PAYMENT_CONFIRM']),
        incompatibleWith: Object.freeze([]),
      }),
      Object.freeze({
        id: 'd-990993b4866779d5',
        affectsSecurity: false,
        allowedEnvironments: Object.freeze(['ISOLATED'] as const),
        operations: Object.freeze(['ACCOUNT_OPENING_REQUEST']),
        incompatibleWith: Object.freeze([]),
      }),
      Object.freeze({
        id: 'd-d05e98233abc8297',
        affectsSecurity: false,
        allowedEnvironments: Object.freeze(['ISOLATED', 'SHARED'] as const),
        operations: Object.freeze(['PIX_AUTOMATIC_OCCURRENCE_SYNC']),
        incompatibleWith: Object.freeze([]),
      }),
      Object.freeze({
        id: 'd-f0c0324afc6aa62e',
        affectsSecurity: false,
        allowedEnvironments: Object.freeze(['ISOLATED'] as const),
        operations: Object.freeze(['PIX_AUTOMATIC_OCCURRENCE_EXECUTE']),
        incompatibleWith: Object.freeze([]),
      }),
    ]),
    labPresets: Object.freeze([
      Object.freeze({ codeHash: 'fae77587f1fbe880705176b066c6302ed3ba51d0209b9a0e7196e76197fdc5c1', defectIds: Object.freeze(['d-d876d8d6b828d035']) }),
      Object.freeze({ codeHash: '1f9aa0fcb068fef923713ae6092e7cdd99574d8875b4c4f6750d1797f33b9d6a', defectIds: Object.freeze(['d-74c8226022445c5f', 'd-3e39234010e2b6c4']) }),
      Object.freeze({ codeHash: 'd5cb9daf7e525664837328c51bb3a28f6fa1b4ea4a3fc68763adf817816d3864', defectIds: Object.freeze(['d-75453d24587b961c', 'd-dcd4090f3d2d86d3']) }),
      Object.freeze({ codeHash: '355e75be090eabb849acf9789198cdce00e9d60de117c2265043de80c7a851f6', defectIds: Object.freeze(['d-7b8017ebf8b60cc1', 'd-990993b4866779d5']) }),
      Object.freeze({ codeHash: '21ebb1c3c1ae154edd2183b53685f130e53647174a3f20ac1f54477a3e598144', defectIds: Object.freeze(['d-d05e98233abc8297']) }),
      Object.freeze({ codeHash: '8b10432dc0cda0740278e3a67e48be3d52d1ec82178b157f3a0f4081721c48f2', defectIds: Object.freeze(['d-f0c0324afc6aa62e']) }),
    ]),
  }),
);
