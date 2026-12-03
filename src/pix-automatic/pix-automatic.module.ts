import { Module } from '@nestjs/common';
import { PrismaService } from '../persistence/prisma.service.js';
import { PrismaPixAutomaticAuthorizationStore } from './adapters/prisma-pix-automatic-authorization.store.js';
import { PixAutomaticAuthorizationService } from './application/pix-automatic-authorization.service.js';
import { PixAutomaticAuthorizationController } from './http/pix-automatic-authorization.controller.js';

/** PIX Automático (E14): por ora, a autorização de recorrência entre clientes do mesmo workspace, sem movimentar saldo. */
@Module({
  controllers: [PixAutomaticAuthorizationController],
  providers: [
    {
      provide: PixAutomaticAuthorizationService,
      useFactory: (prisma: PrismaService) => new PixAutomaticAuthorizationService(new PrismaPixAutomaticAuthorizationStore(prisma.client)),
      inject: [PrismaService],
    },
  ],
})
export class PixAutomaticModule {}
