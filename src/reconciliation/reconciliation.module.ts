import { Module } from '@nestjs/common';
import { PrismaService } from '../persistence/prisma.service.js';
import { PrismaIntegrityStore } from './adapters/prisma-integrity.store.js';
import { PrismaReconciliationReader } from './adapters/prisma-reconciliation.reader.js';
import { IntegrityService } from './application/integrity.service.js';
import { ReconciliationService } from './application/reconciliation.service.js';
import { IntegrityController } from './http/integrity.controller.js';

/**
 * Reconciliação (DEV-011) e reconciliação que bloqueia (DEV-044). Não depende do PaymentExecution: lê ledger e saldos
 * diretamente e grava só evidência, bloqueio de integridade e auditoria. A rota é do facilitador vinculado e não libera.
 */
@Module({
  controllers: [IntegrityController],
  providers: [
    {
      provide: ReconciliationService,
      useFactory: (prisma: PrismaService) => new ReconciliationService(new PrismaReconciliationReader(prisma.client)),
      inject: [PrismaService],
    },
    {
      provide: IntegrityService,
      useFactory: (prisma: PrismaService) => new IntegrityService(new PrismaReconciliationReader(prisma.client), new PrismaIntegrityStore(prisma.client)),
      inject: [PrismaService],
    },
  ],
  exports: [ReconciliationService],
})
export class ReconciliationModule {}
