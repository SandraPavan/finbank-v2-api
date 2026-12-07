import type { WorkspaceRole } from '../../identity/domain/workspace-access.js';

export type AuditActor =
  | { readonly type: 'OPERATOR' }
  /** Ator técnico sem login nem sessão (ADR 010), como a aprovação automática do onboarding. */
  | { readonly type: 'SYSTEM' }
  | { readonly type: 'IDENTITY'; readonly identityId: string; readonly profile: WorkspaceRole };

export type AuditOperation =
  | 'BOOTSTRAP'
  | 'WORKSPACE_CREATE'
  | 'WORKSPACE_RESET'
  | 'FACILITATOR_CREATE'
  | 'FACILITATOR_DISABLE'
  | 'FACILITATOR_ENABLE'
  | 'MEMBERSHIP_GRANT'
  | 'MEMBERSHIP_REVOKE'
  | 'CUSTOMER_CREATE'
  | 'CUSTOMER_DISABLE'
  | 'CUSTOMER_ENABLE'
  | 'PASSWORD_RESET_ISSUE'
  | 'TEMPORARY_CREDENTIAL_CONSUME'
  | 'PASSWORD_RECOVERY_COMPLETE'
  | 'PASSWORD_CHANGE'
  | 'EDUCATIONAL_CONFIG_CHANGE'
  | 'SIMULATION_CLOCK_CHANGE'
  | 'ENROLLMENT_CODE_ISSUE'
  | 'ENROLLMENT_CODE_REVOKE'
  | 'ONBOARDING_APPROVE'
  | 'ONBOARDING_REJECT'
  | 'ONBOARDING_POLICY_CHANGE'
  | 'ACCOUNT_BLOCK'
  | 'ACCOUNT_UNBLOCK'
  | 'EDUCATIONAL_CREDIT'
  | 'PIX_KEY_CREATE'
  | 'PIX_KEY_DELETE'
  | 'PIX_PAYMENT_CONFIRM'
  | 'PIX_AUTOMATIC_AUTHORIZATION_REQUEST'
  | 'PIX_AUTOMATIC_AUTHORIZATION_APPROVE'
  | 'PIX_AUTOMATIC_AUTHORIZATION_REJECT'
  | 'PIX_AUTOMATIC_AUTHORIZATION_CANCEL'
  | 'PIX_AUTOMATIC_AUTHORIZATION_EXPIRE'
  | 'PIX_AUTOMATIC_OCCURRENCE_GENERATE'
  | 'PIX_AUTOMATIC_OCCURRENCE_ADJUST'
  | 'PIX_AUTOMATIC_OCCURRENCE_COMPLETE'
  | 'PIX_AUTOMATIC_OCCURRENCE_REJECT'
  | 'PIX_AUTOMATIC_OCCURRENCE_SUSPEND'
  | 'PIX_AUTOMATIC_OCCURRENCE_RETRY'
  | 'PIX_AUTOMATIC_SCHEDULER_RESCAN'
  | 'PIX_AUTOMATIC_SCHEDULER_PAUSE'
  | 'PIX_AUTOMATIC_SCHEDULER_RESUME'
  | 'RECONCILIATION_RUN'
  | 'INTEGRITY_HOLD_CREATE'
  | 'INTEGRITY_HOLD_RELEASE';

/** Em vínculos, o recurso é a identidade do facilitador; o workspace completa o par. */
export type AuditResource = 'WORKSPACE' | 'IDENTITY' | 'MEMBERSHIP' | 'EDUCATIONAL_CONFIG_REVISION' | 'SIMULATION_CLOCK_REVISION' | 'ENROLLMENT_CODE_REVISION' | 'ONBOARDING_REQUEST' | 'ONBOARDING_POLICY_REVISION' | 'ACCOUNT' | 'EDUCATIONAL_CREDIT' | 'PIX_KEY' | 'PIX_PAYMENT' | 'PIX_AUTOMATIC_AUTHORIZATION' | 'PIX_AUTOMATIC_OCCURRENCE' | 'RECONCILIATION_RUN' | 'INTEGRITY_HOLD';

/** Registro de uma operação. Só códigos e identificadores: nunca senha, e-mail ou segredo. */
export interface AuditEntry {
  readonly actor: AuditActor;
  readonly workspaceId: string | null;
  readonly operation: AuditOperation;
  readonly resource: AuditResource;
  readonly resourceId: string;
  readonly changed: boolean;
  readonly correlationId: string;
}
