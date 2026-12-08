import { Module } from '@nestjs/common';
import { DEFECT_SWITCH, type DefectSwitch } from '../education/application/defect-switch.js';
import { PrismaService } from '../persistence/prisma.service.js';
import { PrismaPixAutomaticAuthorizationStore } from './adapters/prisma-pix-automatic-authorization.store.js';
import { PrismaPixAutomaticOccurrenceStore } from './adapters/prisma-pix-automatic-occurrence.store.js';
import { PrismaPixAutomaticProcessingStore } from './adapters/prisma-pix-automatic-processing.store.js';
import { PixAutomaticAuthorizationService } from './application/pix-automatic-authorization.service.js';
import { PixAutomaticOccurrenceService } from './application/pix-automatic-occurrence.service.js';
import { PixAutomaticSchedulerService } from './application/pix-automatic-processing.service.js';
import { PixAutomaticAuthorizationController } from './http/pix-automatic-authorization.controller.js';
import { FacilitatorPixAutomaticController, PixAutomaticOccurrenceController } from './http/pix-automatic-occurrence.controller.js';

/**
 * PIX Automático (E14): autorização de recorrência entre clientes do mesmo workspace e suas ocorrências por
 * competência e, para o facilitador, estado, pausa e retomada do processamento da turma. O processamento em si é do
 * worker, processo próprio (`src/worker.ts`); nada aqui movimenta saldo.
 */
@Module({
  controllers: [PixAutomaticAuthorizationController, PixAutomaticOccurrenceController, FacilitatorPixAutomaticController],
  providers: [
    {
      provide: PixAutomaticAuthorizationService,
      useFactory: (prisma: PrismaService, defects: DefectSwitch) => new PixAutomaticAuthorizationService(new PrismaPixAutomaticAuthorizationStore(prisma.client), defects),
      inject: [PrismaService, DEFECT_SWITCH],
    },
    {
      provide: PixAutomaticOccurrenceService,
      useFactory: (prisma: PrismaService, defects: DefectSwitch) => new PixAutomaticOccurrenceService(new PrismaPixAutomaticOccurrenceStore(prisma.client), defects),
      inject: [PrismaService, DEFECT_SWITCH],
    },
    {
      provide: PixAutomaticSchedulerService,
      useFactory: (prisma: PrismaService) => new PixAutomaticSchedulerService(new PrismaPixAutomaticProcessingStore(prisma.client)),
      inject: [PrismaService],
    },
  ],
})
export class PixAutomaticModule {}
