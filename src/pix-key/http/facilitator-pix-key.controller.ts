import { Controller, Get, Param, Query, UseFilters } from '@nestjs/common';
import { IdentityProblemFilter } from '../../access/http/access-problems.js';
import { CurrentWorkspace } from '../../access/http/operation-context.js';
import { FacilitatorWorkspaceAccess, WORKSPACE_PARAM } from '../../http/access-policy.js';
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import { PixKeyService, type PixKeyView } from '../application/pix-key.service.js';
import { PixKeyProblemFilter, rejectQuery } from './pix-key.controller.js';

const CUSTOMER_PARAM = 'customerId';

/** Chaves ativas de um cliente da turma pelo facilitador vinculado: somente leitura, sem cadastro nem exclusão. */
@Controller(`api/v1/facilitator/workspaces/:${WORKSPACE_PARAM}/customers/:${CUSTOMER_PARAM}/pix-keys`)
@FacilitatorWorkspaceAccess()
@UseFilters(IdentityProblemFilter, PixKeyProblemFilter)
export class FacilitatorPixKeyController {
  constructor(private readonly keys: PixKeyService) {}

  @Get()
  list(
    @CurrentWorkspace() access: WorkspaceAccess,
    @Param(CUSTOMER_PARAM) customerId: string,
    @Query() query: Record<string, unknown>,
  ): Promise<{ customerId: string; items: readonly PixKeyView[] }> {
    rejectQuery(query);
    return this.keys.listForFacilitator(access, customerId);
  }
}
