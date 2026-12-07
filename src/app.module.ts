import { type DynamicModule, Module } from '@nestjs/common';
import { AccessModule } from './access/access.module.js';
import { AdministrationModule } from './administration/administration.module.js';
import { AuthenticationModule } from './authentication/authentication.module.js';
import { BankAccountModule } from './bank-account/bank-account.module.js';
import { BrCodeModule } from './br-code/br-code.module.js';
import { WorkspacePreparationModule } from './workspace-preparation/workspace-preparation.module.js';
import { WorkspaceResetModule } from './workspace-reset/workspace-reset.module.js';
import type { AppConfig } from './config/app-config.js';
import { EducationModule } from './education/education.module.js';
import { EnrollmentModule } from './enrollment/enrollment.module.js';
import { HealthModule } from './health/health.module.js';
import { HttpModule } from './http/http.module.js';
import { IdentityModule } from './identity/identity.module.js';
import { JsonLog } from './observability/json-log.js';
import type { EventLog } from './observability/log.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { ObservabilityModule } from './observability/observability.module.js';
import { OnboardingModule } from './onboarding/onboarding.module.js';
import { PaymentExecutionModule } from './payment-execution/payment-execution.module.js';
import { PersistenceModule } from './persistence/persistence.module.js';
import { PixAutomaticModule } from './pix-automatic/pix-automatic.module.js';
import { PixKeyModule } from './pix-key/pix-key.module.js';
import { PixPaymentModule } from './pix-payment/pix-payment.module.js';
import { ReconciliationModule } from './reconciliation/reconciliation.module.js';
import { SimulationClockModule } from './simulation-clock/simulation-clock.module.js';

@Module({})
export class AppModule {
  /** `log`: o mesmo do bootstrap, quando o `main.ts` já o criou; senão, um novo pela configuração. */
  static forRoot(config: AppConfig, log: EventLog = new JsonLog({ level: config.logLevel, environment: config.environment })): DynamicModule {
    const authentication = AuthenticationModule.forRoot(config);
    return {
      module: AppModule,
      imports: [
        AccessModule.forRoot(authentication),
        AdministrationModule.forRoot(config),
        EducationModule.forRoot(config),
        EnrollmentModule,
        authentication,
        BankAccountModule.forRoot(config),
        BrCodeModule,
        WorkspacePreparationModule.forRoot(config),
        WorkspaceResetModule.forRoot(config),
        HealthModule,
        HttpModule,
        IdentityModule,
        NotificationsModule,
        ObservabilityModule.forRoot(log),
        OnboardingModule.forRoot(authentication, config),
        PaymentExecutionModule,
        PixAutomaticModule,
        PixKeyModule,
        PixPaymentModule,
        ReconciliationModule,
        SimulationClockModule,
        PersistenceModule.forRoot({ databaseUrl: config.databaseUrl }),
      ],
    };
  }
}
