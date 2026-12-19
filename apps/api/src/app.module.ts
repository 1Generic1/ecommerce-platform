import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AppCacheModule } from './cache/cache.module';
import { PrismaModule } from './prisma/prisma.module';
import { AuditModule } from './modules/audit/audit.module';
import { AuthModule } from './modules/auth/auth.module';
import { CatalogModule } from './modules/catalog/catalog.module';
import { UsersModule } from './modules/users/users.module';
import { InventoryModule } from './modules/inventory/inventory.module';
import { CartModule } from './modules/cart/cart.module';
import { OrdersModule } from './modules/orders/orders.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { JobsModule } from './jobs/jobs.module';
import { WishlistModule } from './modules/wishlist/wishlist.module';
import { IdempotencyInterceptor } from './common/interceptors/idempotency.interceptor';

const DEV_JWT_SECRET = 'dev-secret-change-in-production';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: (config: Record<string, unknown>) => {
        const required = ['DATABASE_URL', 'REDIS_URL', 'JWT_SECRET', 'NODE_ENV'];
        const missing = required.filter((key) => !config[key]);
        if (missing.length) {
          throw new Error(`Missing required env vars: ${missing.join(', ')}`);
        }

        const secret = config.JWT_SECRET;
        if (typeof secret !== 'string') {
          throw new Error('JWT_SECRET must be a string');
        }

        // Inverted on purpose: the strict rules run UNLESS we are
        // explicitly in development, so a missing or misspelled
        // NODE_ENV fails safe instead of skipping the check.
        if (config.NODE_ENV !== 'development') {
          if (secret === DEV_JWT_SECRET) {
            throw new Error('JWT_SECRET is still the development default');
          }
          if (secret.length < 32) {
            throw new Error(
              'JWT_SECRET must be at least 32 characters outside development',
            );
          }
          // Not required in development, so a dev instance boots without
          // gateway keys. Production cannot start unable to take money.
          if (!config.PAYSTACK_SECRET_KEY) {
            throw new Error(
              'PAYSTACK_SECRET_KEY is required outside development',
            );
          }
        }

        return config;
      },
    }),
    // Global default: 100 requests per minute per IP.
    // Individual routes tighten this with @Throttle().
    ThrottlerModule.forRoot([{ ttl: 60000, limit: 100 }]),
    // Global — injectable anywhere without being imported.
    PrismaModule,
    AppCacheModule,
    AuditModule,
    InventoryModule,

    // Features.
    AuthModule,
    UsersModule,
    CatalogModule,
    CartModule,
    OrdersModule,
    PaymentsModule,
    JobsModule,
    WishlistModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: IdempotencyInterceptor,
    },
  ],
})
export class AppModule {}