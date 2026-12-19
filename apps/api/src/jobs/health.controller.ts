import { InjectQueue } from '@nestjs/bullmq';
import { Controller, Get, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { JobSchedulerService } from './job-scheduler.service';
import { MAINTENANCE_QUEUE } from './jobs.constants';
import { MaintenanceProcessor } from './maintenance.processor';

// A sentinel, so a timeout is identified by its type rather than by matching
// a message a dependency could also produce.
class ProbeTimeout extends Error {}

type ProbeResult = 'ok' | 'down' | 'timeout';
type SweepResult = 'ok' | 'pending' | 'stale' | 'not_scheduled';
type Status = 'ok' | 'degraded';

// Deliberately unauthenticated and deliberately thin: enough for an uptime
// monitor to alert on, with no schema, version or dependency detail that
// would help someone probing the deployment.
//
// Not rate-limited beyond the global throttle, and the probes are cached
// instead. A tighter limit here would turn an over-eager monitor into a false
// outage, while the cache bounds the real cost — the round-trips — however
// often anyone polls.
@Controller('health')
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  // Three times the job interval. Tolerates one missed tick and a slow sweep
  // without flapping on every deploy.
  private static readonly SWEEP_STALE_AFTER_MS = 180_000;

  // A dependency that is merely slow must not make health slow: an
  // unreachable host typically blocks rather than refusing.
  private static readonly PROBE_TIMEOUT_MS = 2_000;

  private static readonly CACHE_MS = 2_000;

  private cached?: { at: number; body: unknown };
  private lastStatus?: Status;

  constructor(
    private readonly scheduler: JobSchedulerService,
    private readonly processor: MaintenanceProcessor,
    private readonly prisma: PrismaService,
    @InjectQueue(MAINTENANCE_QUEUE) private readonly queue: Queue,
  ) {}

  @Get()
  async check() {
    if (
      this.cached &&
      Date.now() - this.cached.at < HealthController.CACHE_MS
    ) {
      return this.cached.body;
    }

    const [database, queue] = await Promise.all([
      this.probe(() => this.prisma.$queryRaw`SELECT 1`),
      // Reads the queue's own counters: a Redis round-trip through a public
      // API. Tests the queue rather than just the socket, and does not depend
      // on reaching the driver's connection directly, which BullMQ 6 no
      // longer exposes on Queue.
      this.probe(() => this.queue.getJobCounts()),
    ]);

    const reservationSweep = this.sweepState();

    // 'pending' counts as healthy, so a freshly booted instance does not
    // report degraded for its first minute. The queue counts, because while
    // it is unreachable no stock is released even though checkout still
    // works.
    const status: Status =
      database === 'ok' &&
      queue === 'ok' &&
      (reservationSweep === 'ok' || reservationSweep === 'pending')
        ? 'ok'
        : 'degraded';

    const body = {
      status,
      checks: { database, queue, reservationSweep },
      lastReservationSweep:
        this.processor.lastReservationSweep?.toISOString() ?? null,
    };

    this.logTransition(status, body.checks);
    this.cached = { at: Date.now(), body };
    return body;
  }

  // Reported separately from the queue check, because the causes differ: a
  // worker wedged while Redis is fine needs a restart, not a Redis fix.
  private sweepState(): SweepResult {
    if (!this.scheduler.isScheduled) {
      return 'not_scheduled';
    }

    const last = this.processor.lastReservationSweep;
    if (!last) {
      return 'pending';
    }

    return Date.now() - last.getTime() > HealthController.SWEEP_STALE_AFTER_MS
      ? 'stale'
      : 'ok';
  }

  // The endpoint only knows its state when polled, so the transition is
  // written to the log as well: if nothing is scraping this, or the monitor
  // itself is down, the log is the only remaining record.
  private logTransition(status: Status, checks: Record<string, string>) {
    if (status === this.lastStatus) {
      return;
    }

    const detail = JSON.stringify(checks);

    if (status === 'degraded') {
      this.logger.error(`Health degraded: ${detail}`);
    } else if (this.lastStatus) {
      // Only on a real recovery. The first healthy poll after boot is not a
      // transition worth a line.
      this.logger.log(`Health recovered: ${detail}`);
    }

    this.lastStatus = status;
  }

  // Never throws. Two concurrent first requests can both probe; that is
  // cheaper than the bookkeeping to share one in-flight promise.
  private async probe(fn: () => Promise<unknown>): Promise<ProbeResult> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        fn(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new ProbeTimeout()),
            HealthController.PROBE_TIMEOUT_MS,
          );
          timer.unref();
        }),
      ]);
      return 'ok';
    } catch (error) {
      return error instanceof ProbeTimeout ? 'timeout' : 'down';
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
