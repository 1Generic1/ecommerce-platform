import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { CatalogAdminService } from '../modules/catalog/catalog-admin.service';
import { InventoryService } from '../modules/inventory/inventory.service';
import { OrdersService } from '../modules/orders/orders.service';
import { PaymentsService } from '../modules/payments/payments.service';
import { ShipmentsService } from '../modules/orders/shipments.service';
import { RefundsService } from '../modules/payments/refunds.service';
import { SCHEDULES } from './job-scheduler.service';
import * as jobs from './jobs.constants';
import { MaintenanceProcessor } from './maintenance.processor';

// Wiring, not behaviour. Every job here has its own coverage of what it does;
// what nothing covered was whether it runs at all.
//
// Two bugs in the refund work were the same shape: code that was written,
// tested and unreachable. RefundsService.applyRefundEvent had no caller in
// handleWebhook for a fortnight, and reconcilePendingRefunds was never added
// to SCHEDULES or to the processor's switch. Both passed every test in the
// suite, because the tests called the methods directly.
//
// A scheduled job needs three things to agree — a constant, an entry in
// SCHEDULES, and a case in the processor — and any two of them without the
// third produce silence rather than an error. This file is the thing that
// notices.
//
// No database, no Redis, no Nest container: the processor is constructed by
// hand with stubs that record which one was called.
describe('MaintenanceProcessor wiring', () => {
  // Every constant in jobs.constants whose name ends in Job. Read off the
  // module rather than listed here, so adding a constant adds it to this test
  // automatically instead of needing someone to remember.
  const declared = Object.entries(jobs)
    .filter(([name]) => name.endsWith('Job'))
    .map(([name, id]) => ({ name, id: id as string }));

  beforeAll(() => {
    // The default branch logs at error on purpose, and one case below drives
    // it deliberately.
    Logger.overrideLogger(process.env.TEST_LOG ? ['error'] : false);
  });

  it('declares at least the five jobs this suite knows about', () => {
    // A floor, not an exact count — a sixth job should not fail this file,
    // it should be picked up by the two checks below.
    expect(declared.length).toBeGreaterThanOrEqual(6);
    expect(declared.map((d) => d.name)).toEqual(
      expect.arrayContaining([
        'ReservationExpiryJob',
        'InventoryReconcileJob',
        'GatewayReconcileJob',
        'RefundReconcileJob',
        'ShipmentReconcileJob',
        'MinPriceReconcileJob',
      ]),
    );
  });

  it('schedules every declared job, and declares every scheduled job', () => {
    const declaredIds = declared.map((d) => d.id).sort();
    const scheduledIds = SCHEDULES.map((s) => s.id).sort();

    // Both directions. A constant with no schedule never runs; a schedule
    // with no constant is a string literal nobody will find by grep.
    expect(scheduledIds).toEqual(declaredIds);
  });

  it('gives every schedule a repeat that BullMQ will accept', () => {
    for (const schedule of SCHEDULES) {
      const { every, pattern } = schedule.repeat;

      // Exactly one of the two. Both is ambiguous; neither registers a
      // scheduler that never fires.
      expect(
        (every === undefined) !== (pattern === undefined),
      ).toBe(true);

      if (every !== undefined) {
        expect(Number.isSafeInteger(every)).toBe(true);
        expect(every).toBeGreaterThanOrEqual(60_000);
      }
    }
  });

  describe('dispatch', () => {
    let called: string[];
    let processor: MaintenanceProcessor;

    // Hand-maintained on purpose. Reading it off the module would only prove
    // that SOME method ran, which a transposed case label satisfies just as
    // well as a correct one. A sixth job makes the lookup undefined and the
    // test fails until someone says where it routes — the right direction for
    // this coupling to run.
    const expectedMethods: Record<string, string> = {
      [jobs.ReservationExpiryJob]: 'orders.expireStaleReservations',
      [jobs.InventoryReconcileJob]: 'inventory.reconcileReserved',
      [jobs.GatewayReconcileJob]: 'payments.reconcilePendingPayments',
      [jobs.RefundReconcileJob]: 'refunds.reconcilePendingRefunds',
      [jobs.ShipmentReconcileJob]: 'shipments.reconcileShippedQuantity',
      [jobs.MinPriceReconcileJob]: 'catalogAdmin.reconcileMinPrices',
    };

    beforeEach(() => {
      called = [];

      const record = <T>(name: string, result: T) => async () => {
        called.push(name);
        return result;
      };

      processor = new MaintenanceProcessor(
        {
          expireStaleReservations: record('orders.expireStaleReservations', {
            cancelled: 0,
          }),
        } as unknown as OrdersService,
        {
          reconcileReserved: record('inventory.reconcileReserved', []),
        } as unknown as InventoryService,
        {
          reconcileMinPrices: record('catalogAdmin.reconcileMinPrices', {
            fixed: 0,
          }),
        } as unknown as CatalogAdminService,
        {
          reconcilePendingPayments: record(
            'payments.reconcilePendingPayments',
            { scanned: 0 },
          ),
        } as unknown as PaymentsService,
        {
          reconcilePendingRefunds: record('refunds.reconcilePendingRefunds', {
            scanned: 0,
          }),
        } as unknown as RefundsService,
        {
          reconcileShippedQuantity: record(
            'shipments.reconcileShippedQuantity',
            { scanned: 0, fixed: 0, impossible: 0 },
          ),
        } as unknown as ShipmentsService,
      );
    });

    // The assertion that would have caught the unscheduled reconciler, and a
    // transposed case label with it: drive every id that is actually on a
    // schedule and require the one method it is supposed to reach.
    it.each(SCHEDULES.map((s) => s.id))(
      'routes %s to exactly the correct service method',
      async (id) => {
        const result = await processor.process({ name: id } as Job);

        expect(called).toEqual([expectedMethods[id]]);
        expect(result).not.toBeNull();
      },
    );

    // Which makes the assertion above mean something: an unhandled name
    // really does reach the default branch and really does do nothing.
    it('calls nothing for a job name it does not handle', async () => {
      const result = await processor.process({
        name: 'not-a-real-job',
      } as Job);

      expect(called).toEqual([]);
      expect(result).toBeNull();
    });

    it('stamps the reservation sweep, and only the reservation sweep', async () => {
      expect(processor.lastReservationSweep).toBeNull();

      await processor.process({ name: jobs.RefundReconcileJob } as Job);
      expect(processor.lastReservationSweep).toBeNull();

      await processor.process({ name: jobs.ReservationExpiryJob } as Job);
      expect(processor.lastReservationSweep).toBeInstanceOf(Date);
    });

    // The timestamp is assigned AFTER the await for this reason. Move it above
    // and a database outage keeps reporting healthy sweeps while no stock is
    // being released — the health check's 180s staleness alarm would never
    // fire, because the stamp is what it reads.
    it('does not stamp the reservation sweep when expiry fails', async () => {
      const failingProcessor = new MaintenanceProcessor(
        {
          expireStaleReservations: async () => {
            throw new Error('Database unavailable');
          },
        } as unknown as OrdersService,
        {
          reconcileReserved: async () => [],
        } as unknown as InventoryService,
        {
          reconcileMinPrices: async () => ({ fixed: 0 }),
        } as unknown as CatalogAdminService,
        {
          reconcilePendingPayments: async () => ({ scanned: 0 }),
        } as unknown as PaymentsService,
        {
          reconcilePendingRefunds: async () => ({ scanned: 0 }),
        } as unknown as RefundsService,
        {
          reconcileShippedQuantity: async () => ({
            scanned: 0,
            fixed: 0,
            impossible: 0,
          }),
        } as unknown as ShipmentsService,
      );

      await expect(
        failingProcessor.process({
          name: jobs.ReservationExpiryJob,
        } as Job),
      ).rejects.toThrow('Database unavailable');

      expect(failingProcessor.lastReservationSweep).toBeNull();
    });
  });
});