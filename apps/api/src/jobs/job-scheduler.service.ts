import { InjectQueue } from '@nestjs/bullmq';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Queue } from 'bullmq';
import {
  GatewayReconcileJob,
  InventoryReconcileJob,
  MAINTENANCE_QUEUE,
  MinPriceReconcileJob,
  RefundReconcileJob,
  ReservationExpiryJob,
  ShipmentReconcileJob,
} from './jobs.constants';

// Cron patterns run in the server's timezone, which is UTC in the container.
//
// These are NOT staggered, and do not need to be: the maintenance worker
// processes one job at a time, so two schedules firing in the same second
// queue rather than collide. That serialization is also why a long-running
// job is a problem — while the gateway reconciler is working, the expiry
// sweep is not, which is what its wall-clock budget bounds.
//
// The gateway reconciler runs every five minutes against candidates that
// must already be ten minutes old (RECONCILE_AFTER_MINUTES). Anything faster
// would mostly re-read an empty set while still costing a round trip to a
// paid dependency.
//
// The refund reconciler runs every ten minutes rather than five. Its
// candidates must already be fifteen minutes old, and a gateway settles
// refunds against the card network over hours rather than seconds, so asking
// more often mostly re-reads the same rows at the same price.
//
// Exported for maintenance.processor.spec.ts, which asserts that every job
// declared in jobs.constants appears here AND has a handler in the processor.
// A job present in only two of those three places does nothing at all, and
// says nothing about it — which is how the refund reconciler sat written,
// tested and unscheduled for a fortnight.
export const SCHEDULES: {
  id: string;
  repeat: { every?: number; pattern?: string };
}[] = [
  { id: ReservationExpiryJob, repeat: { every: 60_000 } },
  { id: InventoryReconcileJob, repeat: { pattern: '20 3 * * *' } },
  { id: ShipmentReconcileJob, repeat: { pattern: '35 3 * * *' } },
  { id: GatewayReconcileJob, repeat: { every: 300_000 } },
  { id: RefundReconcileJob, repeat: { every: 600_000 } },
  { id: MinPriceReconcileJob, repeat: { pattern: '50 3 * * *' } },
];

// Owns the repeatable-job registrations. Separate from the module so the
// health check can ask whether scheduling succeeded without injecting a
// module class into a controller.
@Injectable()
export class JobSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(JobSchedulerService.name);
  private static readonly RETRY_MS = 30_000;

  private retry?: NodeJS.Timeout;
  private scheduled = false;

  constructor(@InjectQueue(MAINTENANCE_QUEUE) private readonly queue: Queue) {}

  async onModuleInit() {
    await this.schedule();
  }

  onModuleDestroy() {
    if (this.retry) {
      clearTimeout(this.retry);
    }
  }

  // True only when every schedule registered. The expiry sweep is the one the
  // health check cares about, and it is registered first, so a partial
  // failure still reports unhealthy rather than pretending.
  get isScheduled() {
    return this.scheduled;
  }

  // Never throws. A queue that cannot be reached must not take down checkout,
  // cart or catalog, none of which need it. But it must not be forgotten
  // either: this keeps retrying, and upsertJobScheduler is keyed by its
  // scheduler id, so a late success replaces the schedule rather than
  // stacking a second copy of it.
  //
  // BullMQ 6 removed `repeat` from job options; job schedulers replace it.
  private async schedule() {
    try {
      for (const s of SCHEDULES) {
        await this.queue.upsertJobScheduler(s.id, s.repeat, {
          name: s.id,
          opts: { removeOnComplete: 20, removeOnFail: 50 },
        });
      }

      this.scheduled = true;
      this.retry = undefined;
      this.logger.log(
        `Scheduled ${SCHEDULES.length} maintenance jobs: ${SCHEDULES.map(
          (s) => s.id,
        ).join(', ')}`,
      );
    } catch (error) {
      this.scheduled = false;
      // Error level on purpose: while this is failing, no stock is ever
      // released and products silently read as out of stock.
      this.logger.error(
        `Could not schedule maintenance jobs: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.retry = setTimeout(
        () => void this.schedule(),
        JobSchedulerService.RETRY_MS,
      );
    }
  }
}