import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { InvalidConfigError, loadAppConfig } from './config/app-config.js';
import { configureHttp, HTTP_APPLICATION_OPTIONS } from './http/configure-http.js';
import { JsonLog } from './observability/json-log.js';
import { NestLog } from './observability/nest-log.js';
import { DatabaseUnavailableError } from './persistence/database-errors.js';

async function bootstrap(): Promise<void> {
  const config = loadAppConfig(process.env);
  const log = new JsonLog({ level: config.logLevel, environment: config.environment });
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config, log), {
    ...HTTP_APPLICATION_OPTIONS,
    abortOnError: false,
    logger: new NestLog(log),
  });
  configureHttp(app);
  app.enableShutdownHooks();
  await app.listen(config.port);
  log.write('info', 'app.started', { message: 'API iniciada' });
}

try {
  await bootstrap();
} catch (error) {
  if (error instanceof InvalidConfigError || error instanceof DatabaseUnavailableError) {
    // Sem configuração válida não há nível nem ambiente: registra o erro fixo, que nunca traz valores recebidos.
    new JsonLog({ level: 'error', environment: 'UNKNOWN' }).write('error', 'app.start_failed', { errorType: error.name, message: error.message });
    process.exitCode = 1;
  } else {
    throw error;
  }
}
