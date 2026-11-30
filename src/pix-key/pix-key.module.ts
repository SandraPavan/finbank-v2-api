import { Module } from '@nestjs/common';
import { PrismaService } from '../persistence/prisma.service.js';
import { PrismaPixKeyStore } from './adapters/prisma-pix-key.store.js';
import { PixKeyService } from './application/pix-key.service.js';
import { FacilitatorPixKeyController } from './http/facilitator-pix-key.controller.js';
import { PixKeyController } from './http/pix-key.controller.js';

/** Chaves PIX: cadastro, consulta e exclusão pelo cliente; consulta das ativas pelo facilitador. Não movimenta saldo. */
@Module({
  controllers: [PixKeyController, FacilitatorPixKeyController],
  providers: [
    {
      provide: PixKeyService,
      useFactory: (prisma: PrismaService) => new PixKeyService(new PrismaPixKeyStore(prisma.client)),
      inject: [PrismaService],
    },
  ],
})
export class PixKeyModule {}
