import { Module } from '@nestjs/common';
import { DEFECT_SWITCH, type DefectSwitch } from '../education/application/defect-switch.js';
import { PrismaService } from '../persistence/prisma.service.js';
import { occurrenceVariant } from '../pix-automatic/application/occurrence-planning.js';
import { PrismaSimulationClockStore } from './adapters/prisma-simulation-clock.store.js';
import { SimulationClockService } from './application/simulation-clock.service.js';
import { SimulationClockController } from './http/simulation-clock.controller.js';

/** Relógio simulado por workspace: revisões gravadas, administração pelo facilitador e leitura por outros módulos. */
@Module({
  controllers: [SimulationClockController],
  providers: [
    {
      provide: SimulationClockService,
      useFactory: (prisma: PrismaService, defects: DefectSwitch) =>
        new SimulationClockService(new PrismaSimulationClockStore(prisma.client), (workspaceId) => occurrenceVariant(defects, workspaceId)),
      inject: [PrismaService, DEFECT_SWITCH],
    },
  ],
  exports: [SimulationClockService],
})
export class SimulationClockModule {}
