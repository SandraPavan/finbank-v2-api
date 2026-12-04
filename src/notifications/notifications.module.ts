import { Module } from '@nestjs/common';
import { PrismaService } from '../persistence/prisma.service.js';
import { PrismaNotificationStore } from './adapters/prisma-notification.store.js';
import { NotificationService } from './application/notification.service.js';
import { NotificationController } from './http/notification.controller.js';

/**
 * Notificações internas (DEV-059): consulta e leitura pelo próprio cliente. Os eventos são gravados pelos casos de uso
 * na outbox (`insertOutboxEvent`) e entregues pelo worker (`src/worker.ts`); nada aqui movimenta saldo.
 */
@Module({
  controllers: [NotificationController],
  providers: [
    {
      provide: NotificationService,
      useFactory: (prisma: PrismaService) => new NotificationService(new PrismaNotificationStore(prisma.client)),
      inject: [PrismaService],
    },
  ],
})
export class NotificationsModule {}
