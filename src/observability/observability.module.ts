import { type DynamicModule, Global, Module } from '@nestjs/common';
import { EVENT_LOG, type EventLog } from './log.js';

/** Fornece o log estruturado a todo o app. Só a fronteira HTTP, o health e a raiz o usam (teste de arquitetura). */
@Global()
@Module({})
export class ObservabilityModule {
  static forRoot(log: EventLog): DynamicModule {
    return { module: ObservabilityModule, providers: [{ provide: EVENT_LOG, useValue: log }], exports: [EVENT_LOG] };
  }
}
