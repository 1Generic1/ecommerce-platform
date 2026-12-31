import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { OrderStatus, Prisma, Role, ShipmentStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CartService, type CartOwner } from '../cart/cart.service';
import { InventoryService } from '../inventory/inventory.service';
import { CheckoutDto } from './dto/checkout.dto';

// How long a PENDING order holds its stock before the expiry job releases it.
const RESERVATION_MINUTES = 15;

// How long the hold becomes once the customer starts paying. Card settles in
// seconds, but bank transfer and USSD routinely take longer than the initial
// hold, and the sweep would otherwise cancel an order whose money is already
// in flight.
const PAYMENT_HOLD_MINUTES = 30;

// Ceiling measured from placedAt, so repeated payment attempts cannot pin
// stock indefinitely.
const MAX_HOLD_MINUTES = 60;

// Flat zero until the shipping module lands. Named so the order-total
// arithmetic reads the same before and after.
const SHIPPING_MINOR = 0;

// How many stale orders one sweep will handle. Bounds the work per tick so a
// large backlog is drained over several runs instead of one long transaction
// storm.
const EXPIRY_BATCH = 100;

// Upper bound on the review queue page, clamped rather than trusted. The
// route does not currently expose it, but a method that takes a limit should
// not depend on that staying true.
const REVIEW_LIST_MAX = 200;

// Why an order is on the review queue. Strings rather than an enum so adding
// one needs no migration, same reasoning as AuditAction.
export type ReviewReason =
  | 'paid_but_not_settled'
  | 'stock_commit_failed'
  | 'possible_double_payment'
  | 'payment_amount_mismatch'
  | 'refund_needs_attention'
  | 'refund_failed'
  // A parcel that went out and was then cancelled — lost in transit, or
  // recalled. Its quantities return to the unshipped pool and the order drops
  // back to PAID, so somebody has to decide whether to re-ship or refund.
  | 'shipment_cancelled'
  // A parcel that has been in transit far longer than the carrier's own
  // worst case. Nothing is wrong with our data; the parcel is the problem.
  | 'shipment_stalled'
  // A cancelled parcel whose lines could not be released, because
  // shippedQuantity was already below what it claimed. The units stay
  // allocated to a parcel that no longer exists and no reconciler repairs
  // them, so this is a correction somebody makes by hand.
  | 'shipment_release_failed';
  
// What a customer may see of a parcel. A select rather than an include,
// because Shipment also carries createdBy (an admin's user id), origin (which
// warehouse packed it) and notes (written for colleagues), none of which
// belong in a customer-facing payload.
const CUSTOMER_SHIPMENT_SELECT = {
  shipmentNumber: true,
  status: true,
  carrier: true,
  trackingNumber: true,
  trackingUrl: true,
  shippedAt: true,
  deliveredAt: true,
  items: {
    select: {
      quantity: true,
      orderItem: {
        select: {
          id: true,
          productName: true,
          variantName: true,
          sku: true,
        },
      },
    },
  },
} as const;

type CartView = Awaited<ReturnType<CartService['getCart']>>;
type CartLine = CartView['items'][number];

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cart: CartService,
    private readonly inventory: InventoryService,
    private readonly audit: AuditService,
  ) {}

  // ---------- checkout ----------

  async checkout(owner: CartOwner, dto: CheckoutDto) {
    const cart = await this.cart.getCart(owner);
    if (!cart.id || cart.items.length === 0) {
      throw new BadRequestException('Your cart is empty');
    }

    const lines = this.selectLines(cart.items, dto.itemIds);

    // The cart has already decided what is purchasable and why. Deriving the
    // rule again here would be a third copy of it.
    for (const line of lines) {
      if (!line.purchasable) {
        throw new ConflictException(this.unavailableMessage(line));
      }
    }

    if (owner.userId) {
      await this.assertNoPendingOrder(owner.userId);
    }

    const email = await this.resolveEmail(owner, dto);
    const shippingAddress = await this.resolveAddress(owner, dto);

    // Snapshots. Everything below is copied onto the order, so later edits to
    // a product, a price or an address do not rewrite history.
    const priced = lines.map((line) => ({
      variantId: line.variantId,
      quantity: line.quantity,
      productName: line.product.name,
      variantName: line.variant.name,
      sku: line.variant.sku,
      imageUrl: line.product.imageUrl,
      unitPriceMinor: line.unitPriceMinor,
      totalMinor: line.lineTotalMinor,
    }));

    const subtotalMinor = priced.reduce((sum, p) => sum + p.totalMinor, 0);
    const totalMinor = subtotalMinor + SHIPPING_MINOR;

    // Taken outside the transaction on purpose. A sequence does not roll back,
    // so a failed checkout burns a number rather than handing the same one to
    // two orders. Gaps in the customer-facing series are acceptable;
    // duplicates are not.
    const orderNumber = await this.nextOrderNumber();

    const reservationExpiresAt = new Date(
      Date.now() + RESERVATION_MINUTES * 60_000,
    );

    const order = await this.prisma.$transaction(async (tx) => {
      // Every claim is inside the transaction, so a throw on line three
      // releases the holds taken on lines one and two.
      for (const p of priced) {
        const ok = await this.inventory.reserve(p.variantId, p.quantity, tx);
        if (!ok) {
          // Read outside the transaction is accurate here: the UPDATE that
          // just failed matched zero rows, so nothing uncommitted affects
          // this variant, and every successful claim before it was for a
          // different one.
          const available =
            (await this.inventory.getAvailable([p.variantId])).get(
              p.variantId,
            ) ?? 0;
          throw new ConflictException(
            available === 0
              ? `"${p.productName}" is out of stock`
              : `Only ${available} left of "${p.productName}"`,
          );
        }
      }

      // Relations are written with connect rather than raw foreign keys.
      // Prisma's create input is a union of a "checked" shape that exposes
      // relations and an "unchecked" shape that exposes the FK columns, and
      // which one a given object resolves to depends on the fields present.
      // connect is valid in both, so this cannot break again when the model
      // gains a field.
      return tx.order.create({
        data: {
          orderNumber,
          user: owner.userId ? { connect: { id: owner.userId } } : undefined,
          email,
          status: OrderStatus.PENDING,
          subtotalMinor,
          discountMinor: 0,
          shippingMinor: SHIPPING_MINOR,
          totalMinor,
          shippingAddress,
          notes: dto.notes ?? null,
          cartId: cart.id,
          reservationExpiresAt,
          items: {
            create: priced.map((p) => ({
              variant: { connect: { id: p.variantId } },
              productName: p.productName,
              variantName: p.variantName,
              sku: p.sku,
              imageUrl: p.imageUrl,
              unitPriceMinor: p.unitPriceMinor,
              quantity: p.quantity,
              totalMinor: p.totalMinor,
            })),
          },
        },
        include: { items: true },
      });
    });

    // record() never throws, so no try/catch here by contract.
    await this.audit.record({
      action: 'order.create',
      entityType: 'Order',
      entityId: order.id,
      actorId: owner.userId ?? null,
      after: {
        orderNumber,
        totalMinor,
        lineCount: priced.length,
        partial: Boolean(dto.itemIds),
      },
    });

    // The cart is deliberately left alone. Stock is held, not paid for; if the
    // customer abandons payment the lines are still theirs. Purchased lines
    // are cleared on payment success, not here.
    return order;
  }

  // ---------- reads ----------

  async list(userId: string) {
    return this.prisma.order.findMany({
      where: { userId },
      orderBy: [{ placedAt: 'desc' }, { id: 'asc' }],
      include: { items: true },
    });
  }

  async findOne(userId: string, id: string) {
    // Scoped by userId rather than fetched then checked, so a wrong owner and
    // a missing id are the same 404.
    //
    // Cancelled parcels are left out. A customer who was given a tracking
    // number and then sees the parcel marked CANCELLED with no explanation
    // phones support; one whose order simply reads as being prepared again,
    // while the review queue has somebody following it up, is told the real
    // story by a person. The parcel rows stay in the database either way.
    const order = await this.prisma.order.findFirst({
      where: { id, userId },
      include: {
        items: true,
        payments: true,
        shipments: {
          where: { status: { not: ShipmentStatus.CANCELLED } },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: CUSTOMER_SHIPMENT_SELECT,
        },
      },
    });
    if (!order) {
      throw new NotFoundException('Order not found');
    }
    return order;
  }

  // For the payments module. Unscoped by owner on purpose: a guest order has
  // no owner to scope by, so the caller authorizes. Returns payments too, so
  // initiate can see whether one already succeeded.
  async getForPayment(orderId: string) {
    return this.prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, payments: true },
    });
  }

  // ---------- review queue ----------

  // Flags an order for a human. Called from the payment incident paths, where
  // a log line alone is not a process: nobody greps logs, and the customer
  // whose money is stuck finds out by complaining.
  //
  // Never throws. Every caller is already handling an incident, and failing
  // to flag must not mask the thing being flagged. The incident-sweep
  // detectors are the durable backstop for exactly that reason.
  async flagForReview(
    orderId: string,
    reason: ReviewReason,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const client = tx ?? this.prisma;

    try {
      // Last reason wins. An order with two problems is one visit either
      // way, and the audit trail holds the full history.
      await client.order.update({
        where: { id: orderId },
        data: { needsReview: true, reviewReason: reason },
      });

      await this.audit.record(
        {
          action: 'order.flag_review',
          entityType: 'Order',
          entityId: orderId,
          actorId: null,
          after: { reason },
        },
        tx,
      );

      this.logger.warn(`Order ${orderId} flagged for review: ${reason}`);
    } catch (error) {
      this.logger.error(
        `Could not flag order ${orderId} for review (${reason}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  // The worklist. Oldest first, because the one that has been waiting longest
  // is the one a customer is most likely already chasing.
  async listNeedsReview(limit = 100) {
    const take = Math.min(Math.max(Math.trunc(limit) || 1, 1), REVIEW_LIST_MAX);

    return this.prisma.order.findMany({
      where: { needsReview: true },
      orderBy: { placedAt: 'asc' },
      take,
      select: {
        id: true,
        orderNumber: true,
        status: true,
        email: true,
        totalMinor: true,
        currency: true,
        reviewReason: true,
        placedAt: true,
        paidAt: true,
        cancelledAt: true,
        payments: {
          select: {
            reference: true,
            status: true,
            amountMinor: true,
            verifiedAmountMinor: true,
            verifiedCurrency: true,
            paidAt: true,
          },
        },
      },
    });
  }

  // Clears the flag once a human has dealt with it. reviewReason is left in
  // place: what went wrong is history worth keeping, and the audit row records
  // who closed it.
  //
  // expectedReason is optimistic concurrency, and it is mandatory. An admin
  // resolves the incident they actually read; if a different one was raised in
  // between, the update matches nothing and they are told to look again.
  // Making it optional would have let a caller omit it and silently clear
  // whatever happened to be there, which is the exact failure the check
  // exists to prevent. It does not close the window where a NEW incident
  // carries the SAME reason — for that the sweep detectors re-raise it, which
  // is the same backstop that justifies flagForReview being best-effort.
  async resolveReview(
    orderId: string,
    actor: { id: string; email: string; role: Role },
    expectedReason: string,
    note?: string,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { orderNumber: true, needsReview: true, reviewReason: true },
    });

    if (!order) {
      throw new NotFoundException('Order not found');
    }

    if (!order.needsReview) {
      throw new ConflictException(
        `Order ${order.orderNumber} is not flagged for review`,
      );
    }

    const cleared = await this.prisma.order.updateMany({
      where: {
        id: orderId,
        needsReview: true,
        reviewReason: expectedReason,
      },
      data: { needsReview: false },
    });

    if (cleared.count !== 1) {
      throw new ConflictException(
        `Order ${order.orderNumber} changed while you were looking at it — reload the queue`,
      );
    }

    await this.audit.record({
      action: 'order.review_resolved',
      entityType: 'Order',
      entityId: orderId,
      actorId: actor.id,
      actorEmail: actor.email,
      actorRole: actor.role,
      before: { reviewReason: order.reviewReason },
      after: { note: note ?? null },
    });

    this.logger.log(
      `Order ${order.orderNumber} review resolved by ${actor.email}`,
    );

    return { orderNumber: order.orderNumber, needsReview: false };
  }

  // ---------- payment ----------

  // Called by the payments module inside its webhook transaction. The status
  // guard is in the WHERE clause rather than an if-statement above it, so a
  // webhook that arrives after the expiry sweep already cancelled the order
  // matches zero rows and nothing is paid twice.
  //
  // Returns the order's lines when THIS call is the one that flipped it, and
  // null when it was already paid or no longer PENDING. The caller commits
  // stock only on a non-null result — which is what makes a replayed webhook,
  // or the gateway reconciler running alongside one, harmless.
  // Moves a settled order to REFUNDED. Called only by RefundsService, once a
  // refund the gateway has CONFIRMED covers the order's full total.
  //
  // Guarded the same way markPaid is, and for the same reason: a replayed
  // refund webhook must flip nothing. Returns null when the order was not in a
  // refundable state, which the caller treats as "already done or never
  // eligible" rather than as a failure.
  //
  // Refundable from PAID and from CANCELLED. The second is the
  // paid_but_not_settled case — money arrived against an order the sweep had
  // already thrown away — and it is the one most likely to need refunding of
  // all. Also from the post-payment fulfilment states, because a delivered
  // order can be refunded.
  //
  // NOT from PENDING: there is no settled payment to refund. And not from
  // REFUNDED, so a second confirmation is a no-op rather than a second
  // refundedAt.
  //
  // cancelledAt is deliberately left set when moving CANCELLED -> REFUNDED.
  // Status says where the order ended up; the timestamps say how it got
  // there, and losing the record that the sweep cancelled it would make the
  // incident unreadable afterwards.
  //
  // Inventory is untouched. A refund says money went back and says nothing
  // about whether goods did — see restock() in InventoryService, which the
  // refund caller invokes only for lines an admin explicitly names.
  async markRefunded(
    orderId: string,
    refundedAt: Date,
    tx: Prisma.TransactionClient,
  ) {
    const taken = await tx.order.updateMany({
      where: {
        id: orderId,
        status: {
          in: [
            OrderStatus.PAID,
            OrderStatus.PROCESSING,
            OrderStatus.SHIPPED,
            OrderStatus.DELIVERED,
            OrderStatus.CANCELLED,
          ],
        },
      },
      data: {
        status: OrderStatus.REFUNDED,
        refundedAt,
      },
    });

    if (taken.count !== 1) {
      return null;
    }

    return tx.order.findUniqueOrThrow({
      where: { id: orderId },
      select: {
        id: true,
        orderNumber: true,
        userId: true,
        totalMinor: true,
        currency: true,
      },
    });
  }

  // ---------- fulfilment ----------

  // Called by ShipmentsService inside its transaction, once every line of the
  // order is allocated to a live parcel and no parcel is still sitting packed.
  //
  // Guarded exactly like markPaid, and for the same reason: a refund settling
  // between the rollup's read and this write must not then be overwritten by a
  // status claiming the goods went out afterwards. Zero rows means the order
  // moved under us, and the caller treats that as "nothing to do".
  //
  // From PAID or PROCESSING only. A second call is a no-op rather than a
  // second shippedAt, and REFUNDED and CANCELLED are never reachable from
  // here — a refunded order does not become shipped because a parcel scanned.
  async markShipped(
    orderId: string,
    shippedAt: Date,
    tx: Prisma.TransactionClient,
  ) {
    const taken = await tx.order.updateMany({
      where: {
        id: orderId,
        status: { in: [OrderStatus.PAID, OrderStatus.PROCESSING] },
      },
      data: { status: OrderStatus.SHIPPED, shippedAt },
    });

    if (taken.count !== 1) {
      return null;
    }

    return tx.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { id: true, orderNumber: true, userId: true, email: true },
    });
  }

  // From SHIPPED only, deliberately. A parcel handed over and delivered inside
  // one transaction rolls up through markShipped first, so shippedAt is always
  // set before deliveredAt is. Accepting PAID here instead would let an order
  // carry a delivery date with no dispatch date, which reads as corruption to
  // anyone looking at it later.
  async markDelivered(
    orderId: string,
    deliveredAt: Date,
    tx: Prisma.TransactionClient,
  ) {
    const taken = await tx.order.updateMany({
      where: { id: orderId, status: OrderStatus.SHIPPED },
      data: { status: OrderStatus.DELIVERED, deliveredAt },
    });

    if (taken.count !== 1) {
      return null;
    }

    return tx.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { id: true, orderNumber: true, userId: true, email: true },
    });
  }

  // The one status transition in this service that goes backwards.
  //
  // Cancelling a parcel that was already in transit releases its quantities,
  // so the order is no longer fully shipped and must stop claiming to be.
  // Leaving it SHIPPED would hide a lost parcel behind a green status.
  //
  // From SHIPPED only. A DELIVERED order whose parcel is later cancelled is a
  // return, and returns are not built — ShipmentsService refuses that case
  // rather than pretending this handles it.
  //
  // shippedAt is deliberately left set: something did go out, and that is
  // history worth keeping, the same reasoning as cancelledAt surviving
  // CANCELLED -> REFUNDED. deliveredAt is untouched because SHIPPED never had
  // one. The caller flags the order for review in the same transaction.
  async revertFulfilment(orderId: string, tx: Prisma.TransactionClient) {
    const taken = await tx.order.updateMany({
      where: { id: orderId, status: OrderStatus.SHIPPED },
      data: { status: OrderStatus.PAID },
    });

    return taken.count === 1;
  }

  // Optional and purely informational: somebody has started packing. Nothing
  // depends on an order passing through it, and markShipped accepts PAID and
  // PROCESSING alike, so a store that packs same-day can ignore it entirely.
  async startProcessing(
    orderId: string,
    actor: { id: string; email: string; role: Role },
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { orderNumber: true, status: true },
    });

    if (!order) {
      throw new NotFoundException('Order not found');
    }

    const taken = await this.prisma.order.updateMany({
      where: { id: orderId, status: OrderStatus.PAID },
      data: { status: OrderStatus.PROCESSING },
    });

    if (taken.count !== 1) {
      throw new ConflictException(
        `Order ${order.orderNumber} is ${order.status.toLowerCase()} — only a paid order can be moved to processing`,
      );
    }

    await this.audit.record({
      action: 'order.processing',
      entityType: 'Order',
      entityId: orderId,
      actorId: actor.id,
      actorEmail: actor.email,
      actorRole: actor.role,
      before: { status: order.status },
      after: { status: OrderStatus.PROCESSING },
    });

    return { orderNumber: order.orderNumber, status: OrderStatus.PROCESSING };
  }

  async markPaid(
    orderId: string,
    paidAt: Date,
    tx: Prisma.TransactionClient,
  ) {
    const taken = await tx.order.updateMany({
      where: { id: orderId, status: OrderStatus.PENDING },
      data: {
        status: OrderStatus.PAID,
        paidAt,
        // Cleared so the expiry sweep can never cancel a paid order.
        reservationExpiresAt: null,
      },
    });

    if (taken.count !== 1) {
      return null;
    }

    return tx.order.findUniqueOrThrow({
      where: { id: orderId },
      select: {
        id: true,
        orderNumber: true,
        userId: true,
        cartId: true,
        totalMinor: true,
        items: { select: { variantId: true, quantity: true } },
      },
    });
  }

  // Called when a customer starts paying. Without this, the sweep cancels
  // orders whose money is in flight on the slower channels, and the webhook
  // then lands on a cancelled order — money taken, nothing to ship.
  //
  // Returns the expiry now in force, or null when the order cannot be held
  // any longer. The caller must treat null as "do not send this customer to
  // the gateway".
  async extendReservationForPayment(orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { status: true, placedAt: true, reservationExpiresAt: true },
    });

    if (!order || order.status !== OrderStatus.PENDING) {
      return null;
    }

    const now = Date.now();
    const wanted = new Date(now + PAYMENT_HOLD_MINUTES * 60_000);
    const ceiling = new Date(
      order.placedAt.getTime() + MAX_HOLD_MINUTES * 60_000,
    );
    const until = wanted > ceiling ? ceiling : wanted;

    // The ceiling can already be behind us: an order still PENDING more than
    // MAX_HOLD_MINUTES after it was placed, which is what you see when the
    // expiry sweep has not been running. Writing a past expiry would send the
    // customer to the gateway for an order the next sweep cancels seconds
    // later — the exact failure this method exists to prevent. Refuse, and
    // say why, because the underlying problem is that the sweep is down.
    if (until.getTime() <= now) {
      this.logger.warn(
        `Order ${orderId} is past its ${MAX_HOLD_MINUTES}-minute hold ceiling and cannot be extended — check that the reservation-expiry job is running`,
      );
      return null;
    }

    // Already held at least this long: nothing to write, and a later attempt
    // must not shorten it. This is the common path once the ceiling binds,
    // not a defensive corner.
    if (order.reservationExpiresAt && order.reservationExpiresAt >= until) {
      return order.reservationExpiresAt;
    }

    // Monotonic in the WHERE clause, not only in the check above. Two
    // concurrent attempts compute targets a few seconds apart, and without
    // this the one that reads first can overwrite the later value the other
    // already wrote. The status guard in the same clause is what stops a paid
    // order's null expiry being resurrected.
    const updated = await this.prisma.order.updateMany({
      where: {
        id: orderId,
        status: OrderStatus.PENDING,
        OR: [
          { reservationExpiresAt: null },
          { reservationExpiresAt: { lt: until } },
        ],
      },
      data: { reservationExpiresAt: until },
    });

    if (updated.count === 1) {
      return until;
    }

    // Zero rows means one of two different things: the order stopped being
    // PENDING, or another attempt already set an expiry at least as late as
    // ours. The first must refuse the payment and the second must allow it,
    // so re-read rather than guess.
    const current = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { status: true, reservationExpiresAt: true },
    });

    if (!current || current.status !== OrderStatus.PENDING) {
      return null;
    }

    return current.reservationExpiresAt;
  }

  // ---------- reservation expiry ----------

  // Called by the reservation-expiry job every minute. Each order is handled
  // in its own transaction so one bad row cannot block the rest of the sweep.
  async expireStaleReservations(limit = EXPIRY_BATCH) {
    const now = new Date();

    const stale = await this.prisma.order.findMany({
      where: {
        status: OrderStatus.PENDING,
        reservationExpiresAt: { lt: now },
      },
      orderBy: { reservationExpiresAt: 'asc' },
      take: limit,
      select: {
        id: true,
        orderNumber: true,
        items: { select: { variantId: true, quantity: true } },
      },
    });

    let cancelled = 0;

    for (const order of stale) {
      try {
        const result = await this.prisma.$transaction(async (tx) => {
          // The guard is in the WHERE clause, not an if-statement above it. A
          // payment landing between the read and here flips the status, this
          // matches zero rows, and the order is left alone — stock included.
          // Checking first and writing after would cancel a paid order.
          const taken = await tx.order.updateMany({
            where: {
              id: order.id,
              status: OrderStatus.PENDING,
              reservationExpiresAt: { lt: now },
            },
            data: {
              status: OrderStatus.CANCELLED,
              cancelledAt: new Date(),
              // Cleared so a later run cannot pick the order up again.
              reservationExpiresAt: null,
            },
          });

          if (taken.count !== 1) {
            return { claimed: false, failures: 0 };
          }

          let failures = 0;

          for (const item of order.items) {
            // variantId is nullable: deleting a variant nulls the link but
            // keeps the snapshot, so the order stays readable. There is no
            // inventory row left to release in that case.
            if (!item.variantId) continue;

            const released = await this.inventory.release(
              item.variantId,
              item.quantity,
              tx,
            );

            // A failed release means `reserved` was already lower than this
            // order's hold — drift that predates this sweep. Throwing here
            // would roll back the cancel, leaving the order PENDING and
            // expired, so the next tick would retry it forever. The cancel
            // stands; the counter is left for the nightly reconciler, and
            // the mismatch is counted so it is visible rather than silent.
            if (!released) failures += 1;
          }

          return { claimed: true, failures };
        });

        if (result.claimed) {
          cancelled += 1;

          if (result.failures > 0) {
            this.logger.warn(
              `Expired order ${order.orderNumber} but ${result.failures} line(s) could not be released — inventory.reserved has drifted; the nightly reconciler will repair it`,
            );
          }

          await this.audit.record({
            action: 'order.expire',
            entityType: 'Order',
            entityId: order.id,
            actorId: null,
            after: {
              orderNumber: order.orderNumber,
              releasedLines: order.items.length - result.failures,
              releaseFailures: result.failures,
            },
          });
        }
      } catch (error) {
        // Logged and skipped. The next run tries again, because a failed
        // transaction leaves the order PENDING and still expired.
        this.logger.error(
          `Failed to expire order ${order.orderNumber}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    if (cancelled > 0) {
      this.logger.log(
        `Expired ${cancelled} of ${stale.length} stale reservations`,
      );
    }

    return { scanned: stale.length, cancelled };
  }

  // ---------- line selection ----------

  // Omitting itemIds means the whole cart. An id that is not in the cart is a
  // client error, not something to silently drop.
  private selectLines(items: CartLine[], itemIds?: string[]): CartLine[] {
    if (!itemIds) return items;

    const byId = new Map(items.map((i) => [i.id, i]));
    const selected: CartLine[] = [];

    for (const id of new Set(itemIds)) {
      const item = byId.get(id);
      if (!item) {
        throw new BadRequestException(`Cart item ${id} is not in your cart`);
      }
      selected.push(item);
    }

    return selected;
  }

  private unavailableMessage(line: CartLine) {
    switch (line.unavailableReason) {
      case 'no_longer_sold':
        return `"${line.product.name}" is no longer available`;
      case 'out_of_stock':
        return `"${line.product.name}" is out of stock`;
      default:
        return `Only ${line.available} left of "${line.product.name}"`;
    }
  }

  // ---------- guards ----------

  // Keys on userId only, because Order has no sessionId column. A guest can
  // therefore stack pending orders; recorded in docs/inventory-invariants.md.
  // Lapsed holds are ignored so an abandoned checkout cannot lock an account
  // out between expiry and the next sweep.
  private async assertNoPendingOrder(userId: string) {
    const pending = await this.prisma.order.findFirst({
      where: {
        userId,
        status: OrderStatus.PENDING,
        OR: [
          { reservationExpiresAt: null },
          { reservationExpiresAt: { gt: new Date() } },
        ],
      },
      select: { orderNumber: true },
    });
    if (pending) {
      throw new ConflictException(
        `Finish or cancel order ${pending.orderNumber} before starting another`,
      );
    }
  }

  // ---------- email ----------

  // Order.email is NOT NULL: every order needs somewhere to send the
  // confirmation. A signed-in order takes the account's address and ignores
  // dto.email, so nobody can route someone else's order mail to a form value.
  private async resolveEmail(owner: CartOwner, dto: CheckoutDto) {
    if (owner.userId) {
      const user = await this.prisma.user.findUnique({
        where: { id: owner.userId },
        select: { email: true },
      });
      if (!user) {
        throw new UnauthorizedException('Account not found');
      }
      return user.email;
    }

    if (!dto.email) {
      throw new BadRequestException(
        'An email address is required to place a guest order',
      );
    }

    // Lowercased here rather than in the DTO so the stored value matches the
    // users table, which lowercases on register.
    return dto.email.trim().toLowerCase();
  }

  // ---------- address ----------

  // Branches on what the caller sent, not on who they are. That is what lets a
  // signed-in customer ship to a one-off address, and a guest ship at all.
  private async resolveAddress(owner: CartOwner, dto: CheckoutDto) {
    if (dto.shippingAddress && dto.addressId) {
      throw new BadRequestException(
        'Send either addressId or shippingAddress, not both',
      );
    }

    if (dto.shippingAddress) {
      return this.snapshot(dto.shippingAddress);
    }

    if (owner.userId) {
      const address = dto.addressId
        ? await this.prisma.address.findUnique({ where: { id: dto.addressId } })
        : await this.prisma.address.findFirst({
            where: { userId: owner.userId, isDefault: true },
          });

      // Same message for "not yours" as for "does not exist", so the endpoint
      // cannot be used to probe for valid address ids.
      if (!address || address.userId !== owner.userId) {
        throw new BadRequestException(
          dto.addressId
            ? 'Address not found'
            : 'Add a delivery address before checking out',
        );
      }

      return this.snapshot(address);
    }

    throw new BadRequestException(
      'A delivery address is required to place a guest order',
    );
  }

  // Order.shippingAddress is a Json column, so the database cannot check this
  // shape. CreateAddressDto is the only validation it gets.
  private snapshot(a: {
    fullName: string;
    phone: string;
    line1: string;
    line2?: string | null;
    city: string;
    state: string;
    postalCode?: string | null;
    country?: string | null;
  }): Prisma.InputJsonObject {
    return {
      fullName: a.fullName,
      phone: a.phone,
      line1: a.line1,
      line2: a.line2 ?? null,
      city: a.city,
      state: a.state,
      postalCode: a.postalCode ?? null,
      country: a.country ?? 'NG',
    };
  }

  // ---------- order numbers ----------

  private async nextOrderNumber() {
    const rows = await this.prisma.$queryRaw<{ nextval: bigint }[]>(
      Prisma.sql`SELECT nextval('order_number_seq')`,
    );
    const seq = String(rows[0].nextval).padStart(5, '0');
    return `EC-${new Date().getUTCFullYear()}-${seq}`;
  }
}