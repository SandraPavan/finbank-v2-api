import { Module } from '@nestjs/common';
import { PrismaService } from '../persistence/prisma.service.js';
import { PrismaPixPaymentStore } from '../pix-payment/adapters/prisma-pix-payment.store.js';
import { PrismaBrCodeStore } from './adapters/prisma-br-code.store.js';
import { BrCodeService } from './application/br-code.service.js';
import { BrCodeController } from './http/br-code.controller.js';

/** BR Code estático: geração e interpretação, com a mesma resolução de destinatário da prévia do PIX por chave. */
@Module({
  controllers: [BrCodeController],
  providers: [
    {
      provide: BrCodeService,
      useFactory: (prisma: PrismaService) => new BrCodeService(new PrismaBrCodeStore(prisma.client), new PrismaPixPaymentStore(prisma.client)),
      inject: [PrismaService],
    },
  ],
})
export class BrCodeModule {}
