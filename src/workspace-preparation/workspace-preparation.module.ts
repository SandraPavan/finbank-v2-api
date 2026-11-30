import { randomBytes } from 'node:crypto';
import { type DynamicModule, Module } from '@nestjs/common';
import { Argon2PasswordHasher } from '../authentication/adapters/argon2-password-hasher.js';
import { RandomTemporaryCredential } from '../administration/adapters/random-temporary-credential.js';
import type { EducationalCreditLimits } from '../config/app-config.js';
import { PrismaService } from '../persistence/prisma.service.js';
import { PrismaWorkspacePreparationStore } from './adapters/prisma-workspace-preparation.store.js';
import { WorkspacePreparationService } from './application/workspace-preparation.service.js';
import { WorkspacePreparationController } from './http/workspace-preparation.controller.js';

export interface WorkspacePreparationOptions {
  readonly educationalCredit: EducationalCreditLimits;
  readonly temporaryCredentialHours: number;
}

/** Preparação de turma nova a partir de seed: catálogo, preparação atômica e relatório. */
@Module({})
export class WorkspacePreparationModule {
  static forRoot(options: WorkspacePreparationOptions): DynamicModule {
    return {
      module: WorkspacePreparationModule,
      controllers: [WorkspacePreparationController],
      providers: [
        {
          provide: WorkspacePreparationService,
          useFactory: (prisma: PrismaService) =>
            new WorkspacePreparationService({
              store: new PrismaWorkspacePreparationStore(prisma.client),
              hasher: new Argon2PasswordHasher(),
              generator: new RandomTemporaryCredential(),
              limits: options.educationalCredit,
              credentialHours: options.temporaryCredentialHours,
              // Senha permanente nunca revelada nem guardada em claro: nasce invalidada pela credencial temporária.
              unusableSecret: () => randomBytes(32).toString('base64url'),
            }),
          inject: [PrismaService],
        },
      ],
    };
  }
}
