import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  OrderStatus,
  Prisma,
  type Role,
  ShipmentStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OrdersService } from './orders.service';

// Most parcels hold a handful of lines. The cap is here so a malformed request
// cannot turn into an unbounded loop of guarded updates inside one
// transaction, the same reasoning as the restock cap on a refund.
const MAX_LINES = 50;

// How long a parcel may be in transit before the review queue calls it stuck.
// Deliberately generous: this is not a courier SLA, it is the point past which
// the parcel itself is the problem rather than the post.
const STALLED_SHIPMENT_DAYS = 14;

const DETECTOR_LIMIT = 100;

export interface ShipmentLineArgs {
  orderItemId: string;
  quantity: number;
}

export interface CreateShipmentArgs {
  lines: ShipmentLineArgs[];
  // Free text. Records where a parcel left from; it is NOT a warehouse the
  // system can reserve stock against — inventory has no location at all.
  origin?: string;
  carrier?: string;
  trackingNumber?: string;
  trackingUrl?: string;
  notes?: string;
}

export interface ShipArgs {
  carrier?: string;
  trackingNumber?: string;
  trackingUrl?: string;
}

type Actor = { id: string; email: string; role: Role };

// What a rollup did, so the caller can log and flag without recomputing it.
type RollUp = {
  shipped: boolean;
  delivered: boolean;
  reverted: boolean;
};

// Parcels.
//
// Lives in the orders module rather than its own: a shipment is order
// fulfilment, OrdersService owns every order status transition, and a separate
// module would mean importing orders for the rollup and exporting this back
// for the controller — a circular reference to carry no weight.
//
// Touches no inventory, deliberately and permanently. Stock is committed at
// payment, so a parcel going out moves nothing: `quantity` already came down
// when the money arrived. The only counter shipping maintains is
// OrderItem.shippedQuantity, which says how much of each line is allocated to
// a live parcel.
//
// Lock order is the house one, extended: orders first, then order_items, then
// shipments. Refund settlement claims the same order row, so the two serialise
// against each other rather than interleaving.
@Injectable()
export class ShipmentsService {
  private readonly logger = new Logger(ShipmentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    private readonly audit: AuditService,
  ) {}

  // ---------- packing ----------

  // Allocates lines to a new parcel. The parcel starts PENDING: packed and
  // spoken for, not yet handed to anyone, which is why creating one never
  // moves the order to SHIPPED.
  async createShipment(
    orderId: string,
    args: CreateShipmentArgs,
    actor: Actor,
  ) {
    const lines = this.validateLines(args.lines);

    // Outside the transaction, like order numbers and for the same reason: a
    // sequence does not roll back, so a failed create burns a number rather
    // than handing one number to two parcels.
    const shipmentNumber = await this.nextShipmentNumber();

    const shipment = await this.prisma.$transaction(async (tx) => {
      const order = await this.lockOrder(tx, orderId);

      // PENDING has no settled payment behind it. CANCELLED and REFUNDED are
      // not things to put in a box. DELIVERED means every line is already
      // allocated, so there is nothing left for a new parcel to carry.
      if (
        order.status !== OrderStatus.PAID &&
        order.status !== OrderStatus.PROCESSING &&
        order.status !== OrderStatus.SHIPPED
      ) {
        throw new ConflictException(
          `Order ${order.orderNumber} is ${order.status.toLowerCase()} — only a paid order can be shipped`,
        );
      }

      for (const line of lines) {
        await this.allocate(tx, orderId, order.orderNumber, line);
      }

      return tx.shipment.create({
        data: {
          orderId,
          shipmentNumber,
          status: ShipmentStatus.PENDING,
          origin: args.origin ?? null,
          carrier: args.carrier ?? null,
          trackingNumber: args.trackingNumber ?? null,
          trackingUrl: args.trackingUrl ?? null,
          notes: args.notes ?? null,
          createdBy: actor.id,
          items: {
            create: lines.map((line) => ({
              orderItem: { connect: { id: line.orderItemId } },
              quantity: line.quantity,
            })),
          },
        },
        include: { items: true },
      });
    });

    await this.audit.record({
      action: 'shipment.create',
      entityType: 'Order',
      entityId: orderId,
      actorId: actor.id,
      actorEmail: actor.email,
      actorRole: actor.role,
      after: {
        shipmentId: shipment.id,
        shipmentNumber: shipment.shipmentNumber,
        origin: shipment.origin,
        lines: lines.map((l) => ({
          orderItemId: l.orderItemId,
          quantity: l.quantity,
        })),
      },
    });

    this.logger.log(
      `Packed ${shipment.shipmentNumber} for order ${orderId}: ${lines.length} line(s), ${lines.reduce((n, l) => n + l.quantity, 0)} unit(s)`,
    );

    return shipment;
  }

  // The guarded allocation. Zero rows affected means one of two different
  // things, so the row is re-read to say which — but only after the write has
  // already failed, which is what keeps this a compare-and-set rather than a
  // check followed by a write.
  //
  // orderId is in the WHERE clause as well as the id: without it an admin
  // could put another order's line into this parcel, and the CHECK constraint
  // would be perfectly happy about it.
  private async allocate(
    tx: Prisma.TransactionClient,
    orderId: string,
    orderNumber: string,
    line: ShipmentLineArgs,
  ) {
    const taken = await tx.$executeRaw(Prisma.sql`
      UPDATE order_items
      SET "shippedQuantity" = "shippedQuantity" + ${line.quantity}
      WHERE id = ${line.orderItemId}
        AND "orderId" = ${orderId}
        AND "shippedQuantity" + ${line.quantity} <= quantity
    `);

    if (taken === 1) {
      return;
    }

    const item = await tx.orderItem.findFirst({
      where: { id: line.orderItemId, orderId },
      select: { productName: true, quantity: true, shippedQuantity: true },
    });

    if (!item) {
      throw new BadRequestException(
        `Line ${line.orderItemId} is not on order ${orderNumber}`,
      );
    }

    const remaining = item.quantity - item.shippedQuantity;

    throw new ConflictException(
      remaining <= 0
        ? `"${item.productName}" is already fully allocated to parcels on order ${orderNumber}`
        : `Cannot ship ${line.quantity} of "${item.productName}": only ${remaining} of ${item.quantity} remain unshipped`,
    );
  }

  // ---------- handing over ----------

  // PENDING -> IN_TRANSIT. The moment the parcel stops being ours.
  async handToCarrier(shipmentId: string, args: ShipArgs, actor: Actor) {
    const orderId = await this.orderIdFor(shipmentId);
    const shippedAt = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      await this.lockOrder(tx, orderId);

      const taken = await tx.shipment.updateMany({
        where: { id: shipmentId, status: ShipmentStatus.PENDING },
        data: {
          status: ShipmentStatus.IN_TRANSIT,
          shippedAt,
          // Only overwritten when the caller supplies one, so handing over a
          // parcel whose label was printed at pack time does not blank the
          // tracking number it already carries.
          ...(args.carrier !== undefined ? { carrier: args.carrier } : {}),
          ...(args.trackingNumber !== undefined
            ? { trackingNumber: args.trackingNumber }
            : {}),
          ...(args.trackingUrl !== undefined
            ? { trackingUrl: args.trackingUrl }
            : {}),
        },
      });

      if (taken.count !== 1) {
        return null;
      }

      return this.rollUp(tx, orderId, shippedAt);
    });

    if (!result) {
      await this.refuseTransition(shipmentId, 'handed to a carrier');
    }

    const shipment = await this.readShipment(shipmentId);

    await this.audit.record({
      action: 'shipment.ship',
      entityType: 'Order',
      entityId: orderId,
      actorId: actor.id,
      actorEmail: actor.email,
      actorRole: actor.role,
      after: {
        shipmentId,
        shipmentNumber: shipment.shipmentNumber,
        carrier: shipment.carrier,
        trackingNumber: shipment.trackingNumber,
        shippedAt,
        orderMovedToShipped: result?.shipped ?? false,
      },
    });

    this.logger.log(
      `${shipment.shipmentNumber} handed to ${shipment.carrier ?? 'a carrier'}${
        result?.shipped ? ` — order ${orderId} is now SHIPPED` : ''
      }`,
    );

    return shipment;
  }

  // IN_TRANSIT -> DELIVERED. Set by a person in the admin UI; a carrier
  // webhook would be a provider integration of its own and is not built.
  async markDelivered(shipmentId: string, actor: Actor) {
    const orderId = await this.orderIdFor(shipmentId);
    const deliveredAt = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      await this.lockOrder(tx, orderId);

      const taken = await tx.shipment.updateMany({
        where: { id: shipmentId, status: ShipmentStatus.IN_TRANSIT },
        data: { status: ShipmentStatus.DELIVERED, deliveredAt },
      });

      if (taken.count !== 1) {
        return null;
      }

      return this.rollUp(tx, orderId, deliveredAt);
    });

    if (!result) {
      await this.refuseTransition(shipmentId, 'marked delivered');
    }

    const shipment = await this.readShipment(shipmentId);

    await this.audit.record({
      action: 'shipment.deliver',
      entityType: 'Order',
      entityId: orderId,
      actorId: actor.id,
      actorEmail: actor.email,
      actorRole: actor.role,
      after: {
        shipmentId,
        shipmentNumber: shipment.shipmentNumber,
        deliveredAt,
        orderMovedToDelivered: result?.delivered ?? false,
      },
    });

    this.logger.log(
      `${shipment.shipmentNumber} delivered${
        result?.delivered ? ` — order ${orderId} is now DELIVERED` : ''
      }`,
    );

    return shipment;
  }

  // ---------- cancelling ----------

  // PENDING or IN_TRANSIT -> CANCELLED. A parcel that never went out, or one
  // lost in transit. Its quantities return to the unshipped pool so the lines
  // can go in another parcel.
  async cancelShipment(shipmentId: string, reason: string, actor: Actor) {
    const orderId = await this.orderIdFor(shipmentId);

    const result = await this.prisma.$transaction(async (tx) => {
      const order = await this.lockOrder(tx, orderId);

      // A delivered order whose parcel is then cancelled is a RETURN, which
      // means money back and possibly stock back, and none of that is built.
      // Refusing is honest; quietly un-delivering the order is not.
      if (order.status === OrderStatus.DELIVERED) {
        throw new ConflictException(
          `Order ${order.orderNumber} is delivered — cancelling a delivered parcel is a return, which this does not handle. Issue a refund instead.`,
        );
      }

      const taken = await tx.shipment.updateMany({
        where: {
          id: shipmentId,
          status: {
            in: [ShipmentStatus.PENDING, ShipmentStatus.IN_TRANSIT],
          },
        },
        data: { status: ShipmentStatus.CANCELLED, cancelledAt: new Date() },
      });

      if (taken.count !== 1) {
        return null;
      }

      const items = await tx.shipmentItem.findMany({
        where: { shipmentId },
        select: { orderItemId: true, quantity: true },
      });

      let drifted = 0;

      for (const item of items) {
        const released = await tx.$executeRaw(Prisma.sql`
          UPDATE order_items
          SET "shippedQuantity" = "shippedQuantity" - ${item.quantity}
          WHERE id = ${item.orderItemId}
            AND "shippedQuantity" >= ${item.quantity}
        `);

        // Zero rows means shippedQuantity was already lower than this parcel's
        // claim — drift that predates this cancel. Throwing would roll the
        // cancel back and leave a lost parcel marked in transit forever, so
        // the cancel stands and the mismatch is counted instead of hidden.
        if (released !== 1) drifted += 1;
      }

      const rolled = await this.rollUp(tx, orderId, new Date());

      // Both flags go inside the transaction, like the refund flags: that
      // closes the window where the process dies after the cancel commits,
      // leaving a released parcel with nothing on the queue.
      //
      // They are INDEPENDENT. An earlier version raised the drift incident
      // only when the order also reverted, which left the worst case silent:
      // one parcel, in transit, order SHIPPED, release fails, so
      // shippedQuantity stays at what the cancelled parcel claimed,
      // allAllocated reads true, markShipped is a no-op on an order already
      // SHIPPED, reverted comes back false — and nothing is flagged. The
      // parcel is cancelled, the order says shipped, and one error line is the
      // whole record.
      //
      // Last reason wins, so the more serious goes last: a reverted order
      // needs somebody to decide between re-shipping and refunding, while a
      // drifted counter means the data is wrong and no amount of deciding
      // fixes it.
      if (rolled.reverted) {
        await this.orders.flagForReview(orderId, 'shipment_cancelled', tx);
      }

      if (drifted > 0) {
        await this.orders.flagForReview(orderId, 'shipment_release_failed', tx);
      }

      return { drifted, rolled, lineCount: items.length };
    });

    if (!result) {
      await this.refuseTransition(shipmentId, 'cancelled');
    }

    const shipment = await this.readShipment(shipmentId);

    if (result!.drifted > 0) {
      this.logger.error(
        `Cancelled ${shipment.shipmentNumber} but ${result!.drifted} line(s) could not be released — order_items.shippedQuantity is below what this parcel claimed, so those units stay allocated to a parcel that no longer exists. unshippedLines will under-report them and nothing repairs the counter. Order flagged; fix the affected lines by hand.`,
      );
    }

    if (result!.rolled.reverted) {
      this.logger.error(
        `${shipment.shipmentNumber} was in transit and has been cancelled — order ${orderId} is no longer fully shipped and is back to PAID. Somebody must decide whether to re-ship or refund.`,
      );
    }

    await this.audit.record({
      action: 'shipment.cancel',
      entityType: 'Order',
      entityId: orderId,
      actorId: actor.id,
      actorEmail: actor.email,
      actorRole: actor.role,
      after: {
        shipmentId,
        shipmentNumber: shipment.shipmentNumber,
        reason,
        linesReleased: result!.lineCount - result!.drifted,
        releaseFailures: result!.drifted,
        orderRevertedToPaid: result!.rolled.reverted,
      },
    });

    return shipment;
  }

  // ---------- the rollup ----------

  // Derives the ORDER's status from its parcels. Called inside every
  // transaction that changes one.
  //
  // Every transition it asks for is itself guarded, which is what makes this
  // safe to call unconditionally: it states the end state it believes in and
  // OrdersService decides whether anything actually moves. A refund that
  // settled a moment earlier leaves the order REFUNDED, every guard matches
  // zero rows, and nothing here overwrites it.
  //
  // markShipped runs before markDelivered even when both apply, because
  // markDelivered only accepts SHIPPED — that ordering is what guarantees an
  // order never carries a delivery date without a dispatch date.
  private async rollUp(
    tx: Prisma.TransactionClient,
    orderId: string,
    at: Date,
  ): Promise<RollUp> {
    const items = await tx.orderItem.findMany({
      where: { orderId },
      select: { quantity: true, shippedQuantity: true },
    });

    // An order with no lines cannot be shipped. It also cannot exist, but the
    // every() below would answer true for it and that is not a thing to leave
    // to chance.
    const allAllocated =
      items.length > 0 &&
      items.every((i) => i.shippedQuantity >= i.quantity);

    // Cancelled parcels are excluded everywhere: they carry nothing and their
    // quantities have gone back to the pool.
    const live = await tx.shipment.findMany({
      where: { orderId, status: { not: ShipmentStatus.CANCELLED } },
      select: { status: true },
    });

    const anyPacked = live.some((s) => s.status === ShipmentStatus.PENDING);
    const allDelivered =
      live.length > 0 &&
      live.every((s) => s.status === ShipmentStatus.DELIVERED);

    // Fully allocated and nothing still sitting in the packing area.
    if (allAllocated && !anyPacked) {
      const shipped = await this.orders.markShipped(orderId, at, tx);

      const delivered = allDelivered
        ? await this.orders.markDelivered(orderId, at, tx)
        : null;

      return {
        shipped: shipped !== null,
        delivered: delivered !== null,
        reverted: false,
      };
    }

    // Not fully out any more. Only matters after a cancel — on every other
    // path the order is PAID or PROCESSING and the guard matches nothing.
    const reverted = await this.orders.revertFulfilment(orderId, tx);

    return { shipped: false, delivered: false, reverted };
  }

  // ---------- reads ----------

  async listForOrder(orderId: string) {
    return this.prisma.shipment.findMany({
      where: { orderId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: {
        items: {
          select: {
            quantity: true,
            orderItem: {
              select: {
                id: true,
                productName: true,
                variantName: true,
                sku: true,
                quantity: true,
                shippedQuantity: true,
              },
            },
          },
        },
      },
    });
  }

  // What is left to pack, per line. The packing screen's whole question, and a
  // column read rather than an aggregate because shippedQuantity is
  // maintained rather than derived.
  async unshippedLines(orderId: string) {
    const items = await this.prisma.orderItem.findMany({
      where: { orderId },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        productName: true,
        variantName: true,
        sku: true,
        quantity: true,
        shippedQuantity: true,
      },
    });

    return items.map((i) => ({
      ...i,
      remaining: i.quantity - i.shippedQuantity,
    }));
  }

  // ---------- detector ----------

  // For the review queue. Nothing is wrong with our data here — the parcel is
  // the problem — so this reports rather than repairs, like the other
  // detectors on that route.
  async findStalledShipments(
    olderThanDays = STALLED_SHIPMENT_DAYS,
    limit = DETECTOR_LIMIT,
  ) {
    const cutoff = new Date(Date.now() - olderThanDays * 86_400_000);

    return this.prisma.shipment.findMany({
      where: {
        status: ShipmentStatus.IN_TRANSIT,
        shippedAt: { lt: cutoff },
      },
      orderBy: { shippedAt: 'asc' },
      take: limit,
      select: {
        id: true,
        shipmentNumber: true,
        carrier: true,
        trackingNumber: true,
        shippedAt: true,
        order: {
          select: {
            id: true,
            orderNumber: true,
            status: true,
            email: true,
          },
        },
      },
    });
  }

  // ---------- reconciler ----------

  // shippedQuantity is a denormalised counter, so something has to be able to
  // recompute it from first principles. inventory.reserved has had that since
  // the orders module; this is its counterpart, and the invariants doc's rule
  // is that every such counter owes one.
  //
  // The truth is the sum of ShipmentItem.quantity across the order item's
  // non-CANCELLED parcels. Drift comes from a failed release during a cancel —
  // which flags the order but repairs nothing — or from a hand correction.
  //
  // Keyset-paginated by order item id, the same shape as reconcileMinPrices
  // and for the same reason: an unordered LIMIT can return the same rows every
  // iteration while others stay drifted forever.
  //
  // WARNING: the SELECT and the UPDATE each compute the expected allocation
  // independently and must stay in agreement. If one changes (the CANCELLED
  // filter, the SUM, the IS DISTINCT FROM) without the other, the SELECT keeps
  // finding drift the UPDATE will not repair: every run walks the whole table,
  // logs a warning per line, and reports fixed: 0. A persistent drift count
  // with fixed: 0 is the signature of exactly that mismatch.
  async reconcileShippedQuantity(): Promise<{
    scanned: number;
    fixed: number;
    impossible: number;
  }> {
    const BATCH = 500;
    let scanned = 0;
    let fixed = 0;
    let impossible = 0;
    let cursor = '';

    for (;;) {
      const drifted = await this.prisma.$queryRaw<
        Array<{
          id: string;
          stored: number;
          expected: number;
          ordered: number;
        }>
      >(Prisma.sql`
        SELECT oi.id,
               oi."shippedQuantity"      AS stored,
               COALESCE(s.allocated, 0)::int AS expected,
               oi.quantity               AS ordered
        FROM order_items oi
        LEFT JOIN (
          SELECT si."orderItemId", SUM(si.quantity) AS allocated
          FROM shipment_items si
          JOIN shipments sh ON sh.id = si."shipmentId"
          WHERE sh.status <> 'CANCELLED'
          GROUP BY si."orderItemId"
        ) s ON s."orderItemId" = oi.id
        WHERE oi."shippedQuantity" IS DISTINCT FROM COALESCE(s.allocated, 0)::int
          AND oi.id > ${cursor}
        ORDER BY oi.id
        LIMIT ${BATCH}
      `);

      if (drifted.length === 0) {
        break;
      }

      scanned += drifted.length;

      for (const row of drifted) {
        // A true allocation above what was ordered is not drift, it is
        // corruption: parcels between them claim more units than the line
        // holds, which the allocation guard cannot produce. The repair below
        // skips these, because writing one would violate
        // order_items_shipped_within_ordered and take the whole batch — and
        // the correct value is not knowable from here anyway.
        if (row.expected > row.ordered) {
          impossible += 1;

          this.logger.error(
            `order_items.${row.id} has ${row.expected} unit(s) allocated to live parcels but only ${row.ordered} were ordered. Not repairable automatically: find the parcels and decide which is wrong.`,
          );

          continue;
        }

        this.logger.warn(
          `shippedQuantity drift on order item ${row.id}: stored ${row.stored}, expected ${row.expected}`,
        );
      }

      const ids = drifted
        .filter((d) => d.expected <= d.ordered)
        .map((d) => d.id);

      if (ids.length > 0) {
        // Zero affected rows is normal rather than an error: a concurrent
        // pack or cancel may have corrected these between the select and the
        // update. The cursor advances regardless, so the loop terminates.
        const affected = await this.prisma.$executeRaw(Prisma.sql`
          UPDATE order_items oi
          SET "shippedQuantity" = v.allocated
          FROM (
            SELECT o.id,
                   COALESCE((
                     SELECT SUM(si.quantity)
                     FROM shipment_items si
                     JOIN shipments sh ON sh.id = si."shipmentId"
                     WHERE si."orderItemId" = o.id
                       AND sh.status <> 'CANCELLED'
                   ), 0)::int AS allocated,
                   o.quantity
            FROM order_items o
            WHERE o.id IN (${Prisma.join(ids)})
          ) v
          WHERE oi.id = v.id
            AND oi."shippedQuantity" IS DISTINCT FROM v.allocated
            AND v.allocated <= v.quantity
        `);

        fixed += affected;
      }

      cursor = drifted[drifted.length - 1].id;

      if (drifted.length < BATCH) {
        break;
      }
    }

    return { scanned, fixed, impossible };
  }

  // ---------- plumbing ----------

  // The order row, claimed first on every path. Nothing writes it here; the
  // lock is what serialises this against refund settlement, which claims the
  // same row before touching anything of its own.
  private async lockOrder(tx: Prisma.TransactionClient, orderId: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE
    `);

    if (rows.length === 0) {
      throw new NotFoundException('Order not found');
    }

    return tx.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { id: true, orderNumber: true, status: true },
    });
  }

  // A shipment's orderId never changes, so reading it outside the transaction
  // is safe and saves holding the order lock while we work out which order to
  // lock.
  private async orderIdFor(shipmentId: string) {
    const shipment = await this.prisma.shipment.findUnique({
      where: { id: shipmentId },
      select: { orderId: true },
    });

    if (!shipment) {
      throw new NotFoundException('Shipment not found');
    }

    return shipment.orderId;
  }

  private async readShipment(shipmentId: string) {
    return this.prisma.shipment.findUniqueOrThrow({
      where: { id: shipmentId },
      include: { items: true },
    });
  }

  // Always throws. Called when a guarded transition affected zero rows, to
  // turn "nothing moved" into a message naming the state it is actually in.
  private async refuseTransition(
    shipmentId: string,
    attempted: string,
  ): Promise<never> {
    const shipment = await this.prisma.shipment.findUnique({
      where: { id: shipmentId },
      select: { shipmentNumber: true, status: true },
    });

    if (!shipment) {
      throw new NotFoundException('Shipment not found');
    }

    throw new ConflictException(
      `${shipment.shipmentNumber} is ${shipment.status.toLowerCase().replace('_', ' ')} and cannot be ${attempted}`,
    );
  }

  private validateLines(lines: ShipmentLineArgs[]): ShipmentLineArgs[] {
    if (!Array.isArray(lines) || lines.length === 0) {
      throw new BadRequestException('A parcel needs at least one line');
    }

    if (lines.length > MAX_LINES) {
      throw new BadRequestException(
        `A parcel cannot carry more than ${MAX_LINES} lines`,
      );
    }

    const seen = new Set<string>();

    for (const line of lines) {
      if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0) {
        throw new BadRequestException(
          `Quantity for ${line.orderItemId} must be a positive whole number`,
        );
      }

      // The unique index on (shipmentId, orderItemId) would reject this at
      // insert time, but only after the allocations had already been written
      // — and both would have counted. Caught here instead.
      if (seen.has(line.orderItemId)) {
        throw new BadRequestException(
          `Line ${line.orderItemId} appears twice in the same parcel`,
        );
      }

      seen.add(line.orderItemId);
    }

    return lines.map((l) => ({
      orderItemId: l.orderItemId,
      quantity: l.quantity,
    }));
  }

  private async nextShipmentNumber() {
    const rows = await this.prisma.$queryRaw<{ nextval: bigint }[]>(
      Prisma.sql`SELECT nextval('shipment_number_seq')`,
    );

    const seq = String(rows[0].nextval).padStart(5, '0');

    return `SH-${new Date().getUTCFullYear()}-${seq}`;
  }
}