import { CacheModule } from '@nestjs/cache-manager';
import { Logger } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { AuditModule } from '../../src/modules/audit/audit.module';
import { CartModule } from '../../src/modules/cart/cart.module';
import { InventoryModule } from '../../src/modules/inventory/inventory.module';
import { OrdersModule } from '../../src/modules/orders/orders.module';
import { OrdersService } from '../../src/modules/orders/orders.service';
import { PaymentsModule } from '../../src/modules/payments/payments.module';
import { PaymentsService } from '../../src/modules/payments/payments.service';
import { PAYMENT_PROVIDER } from '../../src/modules/payments/providers/payment-provider';
import { RefundsService } from '../../src/modules/payments/refunds.service';
import { ShipmentsService } from '../../src/modules/orders/shipments.service';
import { StubPaymentProvider } from '../../src/modules/payments/providers/stub.provider';
import { PrismaModule } from '../../src/prisma/prisma.module';
import { PrismaService } from '../../src/prisma/prisma.service';

export interface Harness {
  module: TestingModule;
  prisma: PrismaService;
  payments: PaymentsService;
  orders: OrdersService;
  refunds: RefundsService;
  // Provided and exported by OrdersModule beside OrdersService, so this needs
  // no extra import in the module list below.
  shipments: ShipmentsService;
  gateway: StubPaymentProvider;
  close: () => Promise<void>;
}

// Builds the smallest module that can exercise the payment paths.
//
// Deliberately NOT AppModule. Three reasons, all of which cost real time
// otherwise:
//
//   - AppModule's validate() rejects the development JWT secret outside
//     development, so every spec would need a fabricated 32-character secret
//     before it could boot.
//   - JobsModule registers repeatable schedules on boot. reservation-expiry
//     runs every 60 seconds and CANCELS PENDING ORDERS, which is to say it
//     would mutate test fixtures mid-assertion, nondeterministically. Left
//     out, the reconciler and the sweep run only when a test calls them —
//     which also makes them testable instead of something you wait five
//     minutes to observe.
//   - The global idempotency interceptor is an HTTP concern and these tests
//     call services directly.
//
// AuditModule and InventoryModule are @Global, but a global module still has
// to be imported once somewhere to be registered — normally AppModule does it,
// so they are imported here instead. Same for the cache: CatalogService
// injects CACHE_MANAGER, and CatalogModule is reachable from the modules under
// test, so something has to provide it.
export async function createHarness(): Promise<Harness> {
  // Silent by default. Eight tests across the two specs deliberately drive the
  // paths that log at error — amount mismatch, money-received-order-not-
  // settled, double payment, reconciler-had-to-settle, declined refund,
  // unreachable gateway, a verification that confirms money without naming an
  // amount, and a full refund that could not close its order. A passing run
  // would otherwise print eight ERROR lines, which is how people learn to skim
  // ERROR lines.
  //
  // TEST_LOG=1 brings it all back when a test fails and the service's own
  // narration is the fastest way to see why.
  Logger.overrideLogger(
    process.env.TEST_LOG ? ['log', 'warn', 'error'] : false,
  );

  const module = await Test.createTestingModule({
    imports: [
      // No validate(). The setup file has already put sane values in the
      // environment, and the app's own validation is not what these tests are
      // checking.
      ConfigModule.forRoot({ isGlobal: true }),
      // In-memory, NOT the app's Redis-backed AppCacheModule. Two reasons:
      // the suite would otherwise need Redis running to do anything at all,
      // and a shared Redis carries one run's cached values into the next,
      // which is a test that passes because of something that happened
      // yesterday. Nothing here tests caching; CACHE_MANAGER just has to
      // resolve.
      CacheModule.register({ isGlobal: true }),
      PrismaModule,
      AuditModule,
      InventoryModule,
      CartModule,
      OrdersModule,
      PaymentsModule,
    ],
  })
    // The whole reason the stub exists. PaymentsModule binds PAYMENT_PROVIDER
    // to PaystackProvider via useExisting; this replaces the binding, so the
    // service under test is unchanged and only the network is faked.
    .overrideProvider(PAYMENT_PROVIDER)
    .useClass(StubPaymentProvider)
    .compile();

  await module.init();

  const prisma = module.get(PrismaService);

  return {
    module,
    prisma,
    payments: module.get(PaymentsService),
    orders: module.get(OrdersService),
    refunds: module.get(RefundsService),
    shipments: module.get(ShipmentsService),
    gateway: module.get<StubPaymentProvider>(PAYMENT_PROVIDER),
    close: async () => {
      await module.close();
    },
  };
}

// Empties every table in the public schema except Prisma's own migration
// history.
//
// Discovered from pg_tables rather than listed, for two reasons: a hand-kept
// list goes stale the moment a model is added, and the failure mode of a stale
// list is a test that passes because it is reading a row the previous test
// left behind. CASCADE handles the foreign keys so the order does not matter.
//
// Safe only because setup-env.ts refuses to run against a database whose name
// does not end in _test.
export async function truncateAll(prisma: PrismaService): Promise<void> {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
      AND tablename <> '_prisma_migrations'
  `;

  if (tables.length === 0) {
    throw new Error(
      'No tables found in the test database. Apply migrations first:\n' +
        '  DATABASE_URL="$TEST_DATABASE_URL" pnpm prisma migrate deploy',
    );
  }

  const list = tables
    .map((t) => `"public"."${t.tablename}"`)
    .join(', ');

  await prisma.$executeRawUnsafe(
    `TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`,
  );
}