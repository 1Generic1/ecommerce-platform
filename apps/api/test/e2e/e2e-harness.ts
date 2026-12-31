import { CacheModule } from '@nestjs/cache-manager';
import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import { Role } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaExceptionFilter } from '../../src/common/filters/prisma-exception.filter';
import { AuditModule } from '../../src/modules/audit/audit.module';
import { AuthModule } from '../../src/modules/auth/auth.module';
import { CartModule } from '../../src/modules/cart/cart.module';
import { InventoryModule } from '../../src/modules/inventory/inventory.module';
import { OrdersModule } from '../../src/modules/orders/orders.module';
import { OrdersService } from '../../src/modules/orders/orders.service';
import { PaymentsModule } from '../../src/modules/payments/payments.module';
import { PaymentsService } from '../../src/modules/payments/payments.service';
import { PAYMENT_PROVIDER } from '../../src/modules/payments/providers/payment-provider';
import { StubPaymentProvider } from '../../src/modules/payments/providers/stub.provider';
import { RefundsService } from '../../src/modules/payments/refunds.service';
import { ShipmentsService } from '../../src/modules/orders/shipments.service';
import { ShipmentsService } from '../../src/modules/orders/shipments.service';
import { PrismaModule } from '../../src/prisma/prisma.module';
import { PrismaService } from '../../src/prisma/prisma.service';

export interface TestUser {
  id: string;
  email: string;
  role: Role;
}

export interface E2EHarness {
  app: INestApplication;
  module: TestingModule;
  prisma: PrismaService;
  payments: PaymentsService;
  refunds: RefundsService;
  shipments: ShipmentsService;
  orders: OrdersService;
  shipments: ShipmentsService;
  gateway: StubPaymentProvider;
  makeUser: (role: Role) => Promise<TestUser>;
  tokenFor: (user: TestUser) => Promise<string>;
  close: () => Promise<void>;
}

// The same module list as the integration harness, plus AuthModule, wrapped in
// a real HTTP application.
//
// The point of this suite is everything the integration tests cannot reach:
// the guards, the global pipe, ParseUUIDPipe, and the order they run in. All
// 25 integration tests call services directly, so a guard that failed open
// would pass every one of them.
//
// Still not AppModule, for the same reasons: validate() would reject the test
// JWT secret, and JobsModule's reservation-expiry sweep cancels PENDING orders
// every sixty seconds, which would mutate fixtures mid-assertion.
//
// AuthModule is new here and is what makes the tokens real. Its JwtStrategy
// provider registers itself with passport on instantiation, which is what
// AuthGuard('jwt') resolves — so importing the module is enough, and the
// strategy's own validate() runs, database reload and isActive check included.
export async function createE2EHarness(): Promise<E2EHarness> {
  Logger.overrideLogger(
    process.env.TEST_LOG ? ['log', 'warn', 'error'] : false,
  );

  const module = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true }),
      CacheModule.register({ isGlobal: true }),
      PrismaModule,
      AuditModule,
      InventoryModule,
      CartModule,
      OrdersModule,
      AuthModule,
      PaymentsModule,
    ],
  })
    .overrideProvider(PAYMENT_PROVIDER)
    .useClass(StubPaymentProvider)
    .compile();

  // Every line below mirrors main.ts. An e2e app configured differently from
  // production tests a different application — and the pipe options in
  // particular are load-bearing here: forbidNonWhitelisted is what turns an
  // unexpected key in a restock line into a 400 instead of something that
  // reaches the database.
  const app = module.createNestApplication({ rawBody: true });

  app.setGlobalPrefix('api');

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  app.useGlobalFilters(new PrismaExceptionFilter());

  await app.init();

  const prisma = module.get(PrismaService);

  // Resolved non-strictly: JwtService belongs to JwtModule inside AuthModule,
  // which does not re-export it, and the test module is not in its scope.
  const jwt = module.get(JwtService, { strict: false });

  return {
    app,
    module,
    prisma,
    payments: module.get(PaymentsService),
    refunds: module.get(RefundsService),
    shipments: module.get(ShipmentsService),
    orders: module.get(OrdersService),
    shipments: module.get(ShipmentsService),
    gateway: module.get<StubPaymentProvider>(PAYMENT_PROVIDER),

    // A real user row, because a token alone is not enough: the strategy
    // reloads by payload.sub and throws Unauthorized when the row is missing
    // or inactive. A token for a user that was never created returns 401, not
    // 403, which would make a role assertion look like it passed for the
    // wrong reason.
    makeUser: async (role: Role) => {
      const suffix = randomUUID().slice(0, 8);

      const user = await prisma.user.create({
        data: {
          email: `${role.toLowerCase()}-${suffix}@example.invalid`,
          // Never compared. No test logs in — tokens are signed directly, so
          // bcrypt never runs and the suite does not pay for 12 rounds per
          // user.
          passwordHash: `not-a-hash-${suffix}`,
          role,
        },
        select: { id: true, email: true, role: true },
      });

      return user;
    },

    // Signed with the app's own JwtService, so the secret, the algorithm and
    // the expiry are the production ones and the payload is the exact shape
    // AuthService.buildAuthResponse produces.
    tokenFor: (user: TestUser) =>
      jwt.signAsync({ sub: user.id, email: user.email, role: user.role }),

    close: async () => {
      await app.close();
    },
  };
}