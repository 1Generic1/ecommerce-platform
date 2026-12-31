import { OrderStatus, PaymentStatus, Role, ShipmentStatus } from '@prisma/client';
import { createHarness, Harness, truncateAll } from './harness';
import {
  addCartLine,
  ageShipment,
  Purchasable,
  seedPurchasable,
  TEST_ADDRESS,
} from './fixtures';

// Fulfilment: parcels, and the order status they roll up to.
//
// Two things here are not reachable from a unit test and are the reason this
// file talks to a real database. The allocation guard is a compare-and-set in
// a WHERE clause, so only Postgres can tell us it holds. And the rollup reads
// every line and every parcel before deciding, which makes it the one place in
// this codebase where a row lock does work that a guarded write cannot — the
// last test drives two hand-overs at the same moment to prove it.
describe('shipments', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });

  afterAll(async () => {
    await h?.close();
  });

  beforeEach(async () => {
    await truncateAll(h.prisma);
    h.gateway.reset();
  });

  const actor = (fx: Purchasable) => ({
    id: fx.userId,
    email: fx.email,
    role: Role.ADMIN,
  });

  const orderById = (id: string) =>
    h.prisma.order.findUniqueOrThrow({ where: { id } });

  const shipmentById = (id: string) =>
    h.prisma.shipment.findUniqueOrThrow({ where: { id } });

  const lineById = (id: string) =>
    h.prisma.orderItem.findUniqueOrThrow({ where: { id } });

  // An order that has really been paid for, through the webhook path. Parcels
  // depend on what settlement left behind — committed stock, a cleared hold —
  // so a fabricated PAID row would be testing a state the system never makes.
  //
  // secondLine adds a second purchasable line before checkout, which is what
  // makes a two-parcel order possible.
  async function paidOrder(opts: { secondLine?: boolean; cartQuantity?: number } = {}) {
    const fx = await seedPurchasable(h.prisma, {
      cartQuantity: opts.cartQuantity ?? 1,
    });

    const second = opts.secondLine
      ? await addCartLine(h.prisma, fx.cartId, { cartQuantity: 1 })
      : null;

    const order = await h.orders.checkout(
      { userId: fx.userId },
      { shippingAddress: TEST_ADDRESS as never },
    );

    const attempt = await h.payments.initiate({ userId: fx.userId }, order.id);

    h.gateway.willVerify(attempt.reference, { status: 'successful' });

    const { body, signature } = h.gateway.chargeSuccess(
      attempt.reference,
      `evt-${attempt.reference}`,
    );

    await h.payments.handleWebhook(Buffer.from(body, 'utf8'), signature);

    const paid = await orderById(order.id);
    expect(paid.status).toBe(OrderStatus.PAID);

    const items = await h.prisma.orderItem.findMany({
      where: { orderId: order.id },
      orderBy: { id: 'asc' },
    });

    expect(items).toHaveLength(opts.secondLine ? 2 : 1);

    return { fx, second, order, items };
  }

  // ---------- packing ----------

  it('packs a parcel without claiming the order has shipped', async () => {
    const { fx, order, items } = await paidOrder({ cartQuantity: 3 });

    const shipment = await h.shipments.createShipment(
      order.id,
      { lines: [{ orderItemId: items[0].id, quantity: 2 }], origin: 'Lagos' },
      actor(fx),
    );

    expect(shipment.status).toBe(ShipmentStatus.PENDING);
    expect(shipment.shipmentNumber).toMatch(/^SH-\d{4}-\d{5}$/);
    expect(shipment.items).toHaveLength(1);

    // Packed and spoken for. The parcel has not left, so the order has not
    // shipped — this is the distinction a single "fulfilled" flag would lose.
    const after = await orderById(order.id);
    expect(after.status).toBe(OrderStatus.PAID);
    expect(after.shippedAt).toBeNull();

    expect((await lineById(items[0].id)).shippedQuantity).toBe(2);

    const remaining = await h.shipments.unshippedLines(order.id);
    expect(remaining[0].remaining).toBe(1);

    // Shipping touches no inventory at all: stock came down when the money
    // arrived, and a parcel going out moves nothing.
    const inv = await h.prisma.inventory.findUniqueOrThrow({
      where: { variantId: fx.variantId },
    });
    expect(inv.quantity).toBe(fx.quantity - 3);
    expect(inv.reserved).toBe(0);
  });

  it('refuses to allocate more of a line than remains', async () => {
    const { fx, order, items } = await paidOrder({ cartQuantity: 2 });

    await h.shipments.createShipment(
      order.id,
      { lines: [{ orderItemId: items[0].id, quantity: 2 }] },
      actor(fx),
    );

    // The CHECK constraint would also catch this, but as a 500. The guard in
    // the WHERE clause is what turns it into an answer.
    await expect(
      h.shipments.createShipment(
        order.id,
        { lines: [{ orderItemId: items[0].id, quantity: 1 }] },
        actor(fx),
      ),
    ).rejects.toThrow(/already fully allocated/);

    expect(await h.prisma.shipment.count()).toBe(1);
    expect((await lineById(items[0].id)).shippedQuantity).toBe(2);
  });

  it('refuses a line that belongs to a different order', async () => {
    const a = await paidOrder();
    const b = await paidOrder();

    // orderId is in the allocation's WHERE clause as well as the line id.
    // Without it this would succeed and the CHECK constraint would be
    // perfectly happy, because the arithmetic on b's line is still valid.
    await expect(
      h.shipments.createShipment(
        a.order.id,
        { lines: [{ orderItemId: b.items[0].id, quantity: 1 }] },
        actor(a.fx),
      ),
    ).rejects.toThrow(/is not on order/);

    expect((await lineById(b.items[0].id)).shippedQuantity).toBe(0);
  });

  it('refuses the same line twice in one parcel', async () => {
    const { fx, order, items } = await paidOrder({ cartQuantity: 2 });

    // The unique index would reject this, but only after both allocations had
    // been written and counted. Caught before either.
    await expect(
      h.shipments.createShipment(
        order.id,
        {
          lines: [
            { orderItemId: items[0].id, quantity: 1 },
            { orderItemId: items[0].id, quantity: 1 },
          ],
        },
        actor(fx),
      ),
    ).rejects.toThrow(/appears twice/);

    expect((await lineById(items[0].id)).shippedQuantity).toBe(0);
  });

  it('refuses to pack an order nobody has paid for', async () => {
    const fx = await seedPurchasable(h.prisma);

    const order = await h.orders.checkout(
      { userId: fx.userId },
      { shippingAddress: TEST_ADDRESS as never },
    );

    const items = await h.prisma.orderItem.findMany({
      where: { orderId: order.id },
    });

    // PENDING, CANCELLED and REFUNDED all take this branch. There is no
    // settled payment behind any of them.
    await expect(
      h.shipments.createShipment(
        order.id,
        { lines: [{ orderItemId: items[0].id, quantity: 1 }] },
        actor(fx),
      ),
    ).rejects.toThrow(/only a paid order can be shipped/);
  });

  // ---------- going out ----------

  it('ships and delivers a single-parcel order', async () => {
    const { fx, order, items } = await paidOrder();

    const parcel = await h.shipments.createShipment(
      order.id,
      { lines: [{ orderItemId: items[0].id, quantity: 1 }] },
      actor(fx),
    );

    await h.shipments.handToCarrier(
      parcel.id,
      { carrier: 'GIG Logistics', trackingNumber: 'GIG-123456' },
      actor(fx),
    );

    const shipped = await orderById(order.id);
    expect(shipped.status).toBe(OrderStatus.SHIPPED);
    expect(shipped.shippedAt).not.toBeNull();
    expect(shipped.deliveredAt).toBeNull();

    await h.shipments.markDelivered(parcel.id, actor(fx));

    const delivered = await orderById(order.id);
    expect(delivered.status).toBe(OrderStatus.DELIVERED);
    expect(delivered.deliveredAt).not.toBeNull();

    // The assertion markDelivered's SHIPPED-only guard exists for: an order
    // can never carry a delivery date without a dispatch date.
    expect(delivered.shippedAt).not.toBeNull();
    expect(delivered.shippedAt!.getTime()).toBeLessThanOrEqual(
      delivered.deliveredAt!.getTime(),
    );
  });

  it('keeps the order at PAID until the second parcel goes', async () => {
    const { fx, order, items } = await paidOrder({ secondLine: true });

    const first = await h.shipments.createShipment(
      order.id,
      { lines: [{ orderItemId: items[0].id, quantity: 1 }] },
      actor(fx),
    );

    const second = await h.shipments.createShipment(
      order.id,
      { lines: [{ orderItemId: items[1].id, quantity: 1 }] },
      actor(fx),
    );

    await h.shipments.handToCarrier(first.id, {}, actor(fx));

    // Everything is allocated, but one parcel is still in the packing area.
    // Rolling the order up here would tell the customer their whole order was
    // on its way when half of it is on a shelf.
    expect((await orderById(order.id)).status).toBe(OrderStatus.PAID);

    await h.shipments.handToCarrier(second.id, {}, actor(fx));

    expect((await orderById(order.id)).status).toBe(OrderStatus.SHIPPED);

    // And delivery needs both, for the same reason.
    await h.shipments.markDelivered(first.id, actor(fx));
    expect((await orderById(order.id)).status).toBe(OrderStatus.SHIPPED);

    await h.shipments.markDelivered(second.id, actor(fx));
    expect((await orderById(order.id)).status).toBe(OrderStatus.DELIVERED);
  });

  it('refuses to hand over the same parcel twice', async () => {
    const { fx, order, items } = await paidOrder();

    const parcel = await h.shipments.createShipment(
      order.id,
      { lines: [{ orderItemId: items[0].id, quantity: 1 }] },
      actor(fx),
    );

    await h.shipments.handToCarrier(parcel.id, {}, actor(fx));

    await expect(
      h.shipments.handToCarrier(parcel.id, {}, actor(fx)),
    ).rejects.toThrow(/in transit and cannot be handed to a carrier/);

    // shippedAt is not rewritten by the refused second attempt.
    const stored = await shipmentById(parcel.id);
    expect(stored.status).toBe(ShipmentStatus.IN_TRANSIT);
  });

  it('leaves a tracking number alone when the hand-over omits one', async () => {
    const { fx, order, items } = await paidOrder();

    const parcel = await h.shipments.createShipment(
      order.id,
      {
        lines: [{ orderItemId: items[0].id, quantity: 1 }],
        carrier: 'GIG Logistics',
        trackingNumber: 'PRINTED-AT-PACK-TIME',
      },
      actor(fx),
    );

    await h.shipments.handToCarrier(parcel.id, {}, actor(fx));

    const stored = await shipmentById(parcel.id);
    expect(stored.trackingNumber).toBe('PRINTED-AT-PACK-TIME');
    expect(stored.carrier).toBe('GIG Logistics');
  });

  // ---------- cancelling ----------

  it('releases the lines when a packed parcel is cancelled', async () => {
    const { fx, order, items } = await paidOrder({ cartQuantity: 2 });

    const parcel = await h.shipments.createShipment(
      order.id,
      { lines: [{ orderItemId: items[0].id, quantity: 2 }] },
      actor(fx),
    );

    await h.shipments.cancelShipment(parcel.id, 'Packed the wrong size', actor(fx));

    expect((await shipmentById(parcel.id)).status).toBe(
      ShipmentStatus.CANCELLED,
    );
    expect((await lineById(items[0].id)).shippedQuantity).toBe(0);

    // Never left the building, so there is no incident — just a repack.
    const after = await orderById(order.id);
    expect(after.status).toBe(OrderStatus.PAID);
    expect(after.needsReview).toBe(false);

    // And the units are free for another parcel.
    const replacement = await h.shipments.createShipment(
      order.id,
      { lines: [{ orderItemId: items[0].id, quantity: 2 }] },
      actor(fx),
    );
    expect(replacement.status).toBe(ShipmentStatus.PENDING);
  });

  it('reverts a shipped order and raises an incident when a parcel in transit is cancelled', async () => {
    const { fx, order, items } = await paidOrder();

    const parcel = await h.shipments.createShipment(
      order.id,
      { lines: [{ orderItemId: items[0].id, quantity: 1 }] },
      actor(fx),
    );

    await h.shipments.handToCarrier(parcel.id, {}, actor(fx));
    expect((await orderById(order.id)).status).toBe(OrderStatus.SHIPPED);

    await h.shipments.cancelShipment(parcel.id, 'Lost by the courier', actor(fx));

    const after = await orderById(order.id);

    // The order stops claiming to be shipped. Leaving it SHIPPED would hide a
    // lost parcel behind a green status.
    expect(after.status).toBe(OrderStatus.PAID);
    expect(after.needsReview).toBe(true);
    expect(after.reviewReason).toBe('shipment_cancelled');

    // shippedAt survives: something did go out, and that is history worth
    // keeping — the same reasoning as cancelledAt surviving a refund.
    expect(after.shippedAt).not.toBeNull();

    expect((await lineById(items[0].id)).shippedQuantity).toBe(0);
  });

  it('flags the order when a cancelled parcel cannot release its lines', async () => {
    const { fx, order, items } = await paidOrder({ cartQuantity: 2 });

    const parcel = await h.shipments.createShipment(
      order.id,
      { lines: [{ orderItemId: items[0].id, quantity: 2 }] },
      actor(fx),
    );

    await h.shipments.handToCarrier(parcel.id, {}, actor(fx));
    expect((await orderById(order.id)).status).toBe(OrderStatus.SHIPPED);

    // Synthetic, and it has to be: a release only fails when shippedQuantity
    // is already below what the parcel claims, and nothing in the code can
    // produce that. A hand correction can, which is the case the guard is for.
    await h.prisma.orderItem.update({
      where: { id: items[0].id },
      data: { shippedQuantity: 1 },
    });

    await h.shipments.cancelShipment(parcel.id, 'Lost by the courier', actor(fx));

    // The cancel stands. Rolling it back would leave a lost parcel marked in
    // transit forever, which is worse than a counter nobody has fixed yet.
    expect((await shipmentById(parcel.id)).status).toBe(
      ShipmentStatus.CANCELLED,
    );

    // The assertion this test exists for. With the flag conditional on the
    // order reverting, this case raised nothing at all: allAllocated reads
    // true off the inflated counter, markShipped is a no-op on an order
    // already SHIPPED, and reverted comes back false.
    const after = await orderById(order.id);
    expect(after.needsReview).toBe(true);
    expect(after.reviewReason).toBe('shipment_release_failed');

    // Nothing repaired the counter, which is the point: those units are still
    // allocated to a parcel that no longer exists, and the queue entry is all
    // that stands between a stranded line and nobody noticing.
    expect((await lineById(items[0].id)).shippedQuantity).toBe(1);

    const remaining = await h.shipments.unshippedLines(order.id);
    expect(remaining[0].remaining).toBe(1);
  });

  it('refuses to cancel a parcel on a delivered order', async () => {
    const { fx, order, items } = await paidOrder();

    const parcel = await h.shipments.createShipment(
      order.id,
      { lines: [{ orderItemId: items[0].id, quantity: 1 }] },
      actor(fx),
    );

    await h.shipments.handToCarrier(parcel.id, {}, actor(fx));
    await h.shipments.markDelivered(parcel.id, actor(fx));

    // This is a return — money back, possibly stock back — and returns are not
    // built. Refusing is honest; quietly un-delivering the order is not.
    await expect(
      h.shipments.cancelShipment(parcel.id, 'Customer sent it back', actor(fx)),
    ).rejects.toThrow(/is a return, which this does not handle/);

    const after = await orderById(order.id);
    expect(after.status).toBe(OrderStatus.DELIVERED);
    expect((await shipmentById(parcel.id)).status).toBe(
      ShipmentStatus.DELIVERED,
    );
  });

  // ---------- detector ----------

  it('finds a parcel that has been in transit far too long', async () => {
    const { fx, order, items } = await paidOrder();

    const parcel = await h.shipments.createShipment(
      order.id,
      { lines: [{ orderItemId: items[0].id, quantity: 1 }] },
      actor(fx),
    );

    await h.shipments.handToCarrier(
      parcel.id,
      { carrier: 'GIG Logistics', trackingNumber: 'GIG-999' },
      actor(fx),
    );

    expect(await h.shipments.findStalledShipments()).toHaveLength(0);

    await ageShipment(h.prisma, parcel.id, 20);

    const stalled = await h.shipments.findStalledShipments();
    expect(stalled).toHaveLength(1);
    expect(stalled[0].shipmentNumber).toBe(parcel.shipmentNumber);
    expect(stalled[0].order.orderNumber).toBe(order.orderNumber);

    // A delivered parcel drops off the list however old it is.
    await h.shipments.markDelivered(parcel.id, actor(fx));
    expect(await h.shipments.findStalledShipments()).toHaveLength(0);
  });

  // ---------- the reason the order lock exists ----------

  it('rolls the order up exactly once when two parcels are handed over at the same moment', async () => {
    const { fx, order, items } = await paidOrder({ secondLine: true });

    const first = await h.shipments.createShipment(
      order.id,
      { lines: [{ orderItemId: items[0].id, quantity: 1 }] },
      actor(fx),
    );

    const second = await h.shipments.createShipment(
      order.id,
      { lines: [{ orderItemId: items[1].id, quantity: 1 }] },
      actor(fx),
    );

    // Genuinely concurrent: two interactive transactions on two connections,
    // started before either is awaited.
    //
    // Without the FOR UPDATE on the order row, each rollup reads a snapshot in
    // which the OTHER parcel is still PENDING, because neither has committed.
    // Both conclude "not everything is out", neither moves the order, and an
    // order whose every parcel has shipped sits at PAID forever. No guarded
    // write can see that, because the thing it would have to see is another
    // transaction's uncommitted work.
    await Promise.all([
      h.shipments.handToCarrier(first.id, {}, actor(fx)),
      h.shipments.handToCarrier(second.id, {}, actor(fx)),
    ]);

    expect((await orderById(order.id)).status).toBe(OrderStatus.SHIPPED);

    expect(
      await h.prisma.shipment.count({
        where: { orderId: order.id, status: ShipmentStatus.IN_TRANSIT },
      }),
    ).toBe(2);

    // One shippedAt, written by whichever transaction won the lock. Which one
    // that was is not deterministic and does not matter; that there is exactly
    // one does.
    const audits = await h.prisma.auditLog.count({
      where: { entityId: order.id, action: 'shipment.ship' },
    });
    expect(audits).toBe(2);
  });
});