import { randomBytes } from 'node:crypto';
import { type DynamicModule, Module } from '@nestjs/common';
import { Argon2PasswordHasher } from '../authentication/adapters/argon2-password-hasher.js';
import { RandomTemporaryCredential } from '../administration/adapters/random-temporary-credential.js';
import type { WorkspacePreparationOptions } from '../workspace-preparation/workspace-preparation.module.js';
import { PrismaService } from '../persistence/prisma.service.js';
import { PrismaWorkspaceResetStore } from './adapters/prisma-workspace-reset.store.js';
import { WorkspaceResetService } from './application/workspace-reset.service.js';
import { WorkspaceResetController } from './http/workspace-reset.controller.js';

/** Reiniciar turma (DEV-075): mesmos limites e credenciais da preparação. */
@Module({})
export class WorkspaceResetModule {
  static forRoot(options: WorkspacePreparationOptions): DynamicModule {
    return {
      module: WorkspaceResetModule,
      controllers: [WorkspaceResetController],
      providers: [
        {
          provide: WorkspaceResetService,
          useFactory: (prisma: PrismaService) =>
            new WorkspaceResetService({
              store: new PrismaWorkspaceResetStore(prisma.client),
              hasher: new Argon2PasswordHasher(),
              generator: new RandomTemporaryCredential(),
              limits: options.educationalCredit,
              credentialHours: options.temporaryCredentialHours,
              unusableSecret: () => randomBytes(32).toString('base64url'),
            }),
          inject: [PrismaService],
        },
      ],
    };
  }
}
