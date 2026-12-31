import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { CatalogAdminService } from '../modules/catalog/catalog-admin.service';
import { InventoryService } from '../modules/inventory/inventory.service';
import { OrdersService } from '../modules/orders/orders.service';
import { PaymentsService } from '../modules/payments/payments.service';
import { ShipmentsService } from '../modules/orders/shipments.service';
import { RefundsService } from '../modules/payments/refunds.service';
import {
  GatewayReconcileJob,
  InventoryReconcileJob,
  MAINTENANCE_QUEUE,
  MinPriceReconcileJob,
  RefundReconcileJob,
  ReservationExpiryJob,
  ShipmentReconcileJob,
} from './jobs.constants';

// One worker for scheduled maintenance, keyed by job name. Webhook retries
// and idempotency-key purging will land here too.
//
// A throw inside process() fails that job and leaves the worker alive —
// BullMQ's retry policy handles it. The failures that actually silence the
// sweep are a lost connection and a schedule that never registered, which is
// what the staleness check in HealthController is for.
//
// Jobs run one at a time here, which is what keeps two reconcilers off the
// same rows. It also means a slow job delays every other job, so anything
// that talks to a network dependency bounds its own run time rather than
// relying on the queue to sort it out.
@Processor(MAINTENANCE_QUEUE)
export class MaintenanceProcessor extends WorkerHost {
  private readonly logger = new Logger(MaintenanceProcessor.name);

  // Per-process, so with more than one API instance each reports its own view
  // and only one of them runs the job. Moves to a Redis key when this scales
  // out.
  private lastSweepAt: Date | null = null;

  constructor(
    private readonly orders: OrdersService,
    private readonly inventory: InventoryService,
    private readonly catalogAdmin: CatalogAdminService,
    private readonly payments: PaymentsService,
    // Exported by PaymentsModule alongside PaymentsService, so JobsModule
    // needs no new import for this.
    private readonly refunds: RefundsService,
    // Exported by OrdersModule beside OrdersService, which JobsModule already
    // imports for the expiry sweep.
    private readonly shipments: ShipmentsService,
  ) {
    super();
  }

  get lastReservationSweep() {
    return this.lastSweepAt;
  }

  async process(job: Job) {
    switch (job.name) {
      case ReservationExpiryJob: {
        const result = await this.orders.expireStaleReservations();
        // Set after the await, so a sweep that throws does not count as a
        // successful run.
        this.lastSweepAt = new Date();
        return result;
      }

      // A reconciler that repairs silently hides the bug that caused the
      // drift, so a repair is a warning with the numbers attached. A clean
      // night produces no output at all.
      case InventoryReconcileJob: {
        const repaired = await this.inventory.reconcileReserved();
        if (repaired.length > 0) {
          this.logger.warn(
            `Repaired inventory.reserved on ${repaired.length} variant(s): ${repaired
              .map((r) => `${r.variantId} ${r.before}->${r.after}`)
              .join(', ')}`,
          );
        }
        return { repaired: repaired.length };
      }

      // Asks the gateway about attempts no webhook reported. Logs its own
      // outcomes — including a loud one when it has to settle a payment,
      // since that means the webhook path failed for real money — so there is
      // nothing to add here.
      case GatewayReconcileJob:
        return this.payments.reconcilePendingPayments();

      // The same, for money going the other way. Its loud cases are a refund
      // it had to settle itself — meaning a customer was waiting on money the
      // webhook never reported — and a gateway that confirms a refund without
      // saying how much, which is a data problem rather than a slow one.
      case RefundReconcileJob:
        return this.refunds.reconcilePendingRefunds();

      // Same contract as the inventory repair: a clean night says nothing, a
      // repair is a warning with the numbers attached, and an allocation that
      // exceeds what was ordered is an error this cannot fix.
      case ShipmentReconcileJob: {
        const result = await this.shipments.reconcileShippedQuantity();

        if (result.fixed > 0) {
          this.logger.warn(
            `Repaired shippedQuantity on ${result.fixed} order line(s) of ${result.scanned} drifted`,
          );
        }

        return result;
      }

      case MinPriceReconcileJob:
        return this.catalogAdmin.reconcileMinPrices();

      // Error, not warn. A scheduled job with no handler here runs on its
      // schedule forever and does nothing, and nothing else in the system
      // will ever mention it. That is not strange input arriving — it is a
      // wiring mistake, and it has happened.
      default:
        this.logger.error(
          `No handler for job ${job.name} — it is scheduled and doing nothing`,
        );
        return null;
    }
  }
}