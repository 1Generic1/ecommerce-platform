import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CatalogModule } from '../modules/catalog/catalog.module';
import { OrdersModule } from '../modules/orders/orders.module';
import { PaymentsModule } from '../modules/payments/payments.module';
import { HealthController } from './health.controller';
import { JobSchedulerService } from './job-scheduler.service';
import { MAINTENANCE_QUEUE } from './jobs.constants';
import { MaintenanceProcessor } from './maintenance.processor';

@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const url = new URL(config.getOrThrow<string>('REDIS_URL'));
        return {
          connection: {
            host: url.hostname,
            port: Number(url.port || 6379),
            password: url.password || undefined,
            // Required by BullMQ workers: their blocking commands must not be
            // given up on after a bounded number of retries.
            maxRetriesPerRequest: null,
          },
        };
      },
    }),
    BullModule.registerQueue({ name: MAINTENANCE_QUEUE }),
    OrdersModule,
    CatalogModule,
    // For the gateway reconciler. The dependency runs one way only —
    // PaymentsModule knows nothing about jobs — so the reconciler being a
    // scheduled job is a detail of this module, not of payments. InventoryModule
    // and AuditModule are global and need no import.
    PaymentsModule,
  ],
  controllers: [HealthController],
  providers: [JobSchedulerService, MaintenanceProcessor],
})
export class JobsModule {}