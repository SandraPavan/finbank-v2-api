import { Module } from '@nestjs/common';
import { DEFECT_SWITCH, type DefectSwitch } from '../education/application/defect-switch.js';
import { PrismaService } from '../persistence/prisma.service.js';
import { PrismaPixPaymentStore } from './adapters/prisma-pix-payment.store.js';
import { PixPaymentService } from './application/pix-payment.service.js';
import { PixPaymentController } from './http/pix-payment.controller.js';

/** PIX por chave: prévia, confirmação pelo PaymentExecution e consulta do resultado pelo próprio pagador. */
@Module({
  controllers: [PixPaymentController],
  providers: [
    {
      provide: PixPaymentService,
      useFactory: (prisma: PrismaService, defects: DefectSwitch) => new PixPaymentService(new PrismaPixPaymentStore(prisma.client), defects),
      inject: [PrismaService, DEFECT_SWITCH],
    },
  ],
})
export class PixPaymentModule {}
