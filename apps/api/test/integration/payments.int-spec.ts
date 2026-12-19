import { OrderStatus, PaymentStatus } from '@prisma/client';
import { createHarness, Harness, truncateAll } from './harness';
import {
  agePayment,
  expireHold,
  seedPurchasable,
  TEST_ADDRESS,
} from './fixtures';

// Every case here is a branch that had never executed before this file.
//
// Four review rounds argued about these paths and a live Paystack test could
// not reach any of them: you cannot ask a real gateway to report an amount
// different from the one it charged, to be unreachable for exactly one
// request, or to still be undecided on demand. The stub can, which is the
// whole reason it exists.
describe('payments', () => {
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

  // Places an order from a fresh fixture and starts one payment attempt.
  async function placeAndInitiate(
    opts: { quantity?: number } = {},
  ) {
    const fx = await seedPurchasable(h.prisma, opts);

    const order = await h.orders.checkout(
      { userId: fx.userId },
      { shippingAddress: TEST_ADDRESS as never },
    );

    const attempt = await h.payments.initiate({ userId: fx.userId }, order.id);

    return { fx, order, reference: attempt.reference };
  }

  function deliver(reference: string, eventId: string) {
    const { body, signature } = h.gateway.chargeSuccess(reference, eventId);

    return h.payments.handleWebhook(Buffer.from(body, 'utf8'), signature);
  }

  const inventoryFor = (variantId: string) =>
    h.prisma.inventory.findUniqueOrThrow({ where: { variantId } });

  const orderById = (id: string) =>
    h.prisma.order.findUniqueOrThrow({ where: { id } });

  const paymentByRef = (reference: string) =>
    h.prisma.payment.findUniqueOrThrow({ where: { reference } });

  // ---------- 1 ----------

  it('settles once when the same event is delivered twice', async () => {
    const { fx, order, reference } = await placeAndInitiate();

    h.gateway.willVerify(reference, { status: 'successful' });

    // Same eventId both times. That is what a gateway retry looks like, and
    // the dedupe key is the eventId, not the reference.
    await deliver(reference, 'evt-duplicate');
    await deliver(reference, 'evt-duplicate');

    expect((await orderById(order.id)).status).toBe(OrderStatus.PAID);

    // The assertion that matters. A second settlement would take a second
    // unit out of stock, and nothing downstream would ever reveal it.
    const inventory = await inventoryFor(fx.variantId);
    expect(inventory.quantity).toBe(fx.quantity - 1);
    expect(inventory.reserved).toBe(0);
    expect(inventory.available).toBe(fx.quantity - 1);

    expect(await h.prisma.webhookEvent.count()).toBe(1);
    expect(
      await h.prisma.payment.count({
        where: { status: PaymentStatus.SUCCESSFUL },
      }),
    ).toBe(1);

    expect((await orderById(order.id)).needsReview).toBe(false);
  });

  // ---------- 2 ----------

  it('refuses to settle when the gateway collected a different amount', async () => {
    const { fx, order, reference } = await placeAndInitiate();

    // The gateway says the charge succeeded — for 1 kobo.
    h.gateway.willVerify(reference, { status: 'successful', amountMinor: 1 });

    await deliver(reference, 'evt-mismatch');

    const payment = await paymentByRef(reference);

    // Not settled, but the evidence is persisted. This is what
    // verifiedAmountMinor and verifiedCurrency exist for: without them the
    // only trace of money moving against a refused charge is a log line.
    expect(payment.status).toBe(PaymentStatus.PENDING);
    expect(payment.verifiedAmountMinor).toBe(1);
    expect(payment.verifiedCurrency).toBe('NGN');

    const settled = await orderById(order.id);
    expect(settled.status).toBe(OrderStatus.PENDING);
    expect(settled.needsReview).toBe(true);
    expect(settled.reviewReason).toBe('payment_amount_mismatch');

    // Stock still held, not taken. The hold is correct: the order has not
    // been paid for and the customer may yet pay properly.
    const inventory = await inventoryFor(fx.variantId);
    expect(inventory.quantity).toBe(fx.quantity);
    expect(inventory.reserved).toBe(1);
    expect(inventory.available).toBe(fx.quantity - 1);
  });

  // ---------- 3 ----------

  it('leaves a pending verification unprocessed, then settles on redelivery', async () => {
    const { order, reference } = await placeAndInitiate();

    // The body claims success; the gateway has not caught up with itself.
    h.gateway.willVerify(reference, { status: 'pending' });

    // Must throw. A 2xx tells the gateway to stop retrying, and this event is
    // unfinished — returning normally here is how a payment gets lost.
    await expect(deliver(reference, 'evt-slow')).rejects.toThrow();

    const stored = await h.prisma.webhookEvent.findFirstOrThrow();

    // The crux of the terminal-vs-retryable fix. Marked processed, the retry
    // below would be discarded by claimEvent and the money never applied.
    expect(stored.processedAt).toBeNull();
    expect(stored.reference).toBe(reference);
    expect((await orderById(order.id)).status).toBe(OrderStatus.PENDING);

    // Same event, redelivered after the gateway settles.
    h.gateway.willVerify(reference, { status: 'successful' });
    await deliver(reference, 'evt-slow');

    expect(
      (await h.prisma.webhookEvent.findFirstOrThrow()).processedAt,
    ).not.toBeNull();
    expect((await orderById(order.id)).status).toBe(OrderStatus.PAID);
    expect((await paymentByRef(reference)).status).toBe(
      PaymentStatus.SUCCESSFUL,
    );
  });

  // ---------- 4 ----------

  it('records the money but flags the order when payment arrives after cancellation', async () => {
    const { fx, order, reference } = await placeAndInitiate();

    await expireHold(h.prisma, order.id);
    await h.orders.expireStaleReservations();

    expect((await orderById(order.id)).status).toBe(OrderStatus.CANCELLED);

    h.gateway.willVerify(reference, { status: 'successful' });
    await deliver(reference, 'evt-too-late');

    // The payment MUST read SUCCESSFUL. A refund is owed, and nobody chases a
    // refund for a payment that looks unpaid.
    const payment = await paymentByRef(reference);
    expect(payment.status).toBe(PaymentStatus.SUCCESSFUL);
    expect(payment.paidAt).not.toBeNull();

    const settled = await orderById(order.id);
    expect(settled.status).toBe(OrderStatus.CANCELLED);
    expect(settled.needsReview).toBe(true);
    expect(settled.reviewReason).toBe('paid_but_not_settled');

    // Released by the sweep and never committed — markPaid's guard refused to
    // move an order that was no longer PENDING, so no stock left the shelf.
    const inventory = await inventoryFor(fx.variantId);
    expect(inventory.quantity).toBe(fx.quantity);
    expect(inventory.reserved).toBe(0);
    expect(inventory.available).toBe(fx.quantity);
  });

  // ---------- 5 ----------

  it('flags a double payment and finds it from state', async () => {
    const fx = await seedPurchasable(h.prisma);

    const order = await h.orders.checkout(
      { userId: fx.userId },
      { shippingAddress: TEST_ADDRESS as never },
    );

    // Two live checkout links for one order — the two-tabs case. References
    // are minted per attempt, so both are valid at the gateway.
    const first = await h.payments.initiate({ userId: fx.userId }, order.id);
    const second = await h.payments.initiate({ userId: fx.userId }, order.id);

    expect(first.reference).not.toBe(second.reference);

    h.gateway.willVerify(first.reference, { status: 'successful' });
    h.gateway.willVerify(second.reference, { status: 'successful' });

    await deliver(first.reference, 'evt-pay-1');
    await deliver(second.reference, 'evt-pay-2');

    expect(
      await h.prisma.payment.count({
        where: { status: PaymentStatus.SUCCESSFUL },
      }),
    ).toBe(2);

    const settled = await orderById(order.id);
    expect(settled.status).toBe(OrderStatus.PAID);
    expect(settled.needsReview).toBe(true);
    expect(settled.reviewReason).toBe('possible_double_payment');

    // Only one unit left the shelf despite two charges.
    const inventory = await inventoryFor(fx.variantId);
    expect(inventory.quantity).toBe(fx.quantity - 1);

    // The state-based detector finds it independently of the flag, which is
    // the point of having both: the flag is best-effort, this is not.
    const doublePaid = await h.payments.findDoublePaidOrders();
    expect(doublePaid).toHaveLength(1);
    expect(doublePaid[0].orderId).toBe(order.id);
    expect(doublePaid[0].successfulPayments).toBe(2);
  });

  // ---------- 6 ----------

  it('settles a charge the webhook path never settled', async () => {
    const { fx, order, reference } = await placeAndInitiate();

    // No webhook ever arrives. This is the 18 November failure exactly: the
    // customer paid, the gateway had no URL to deliver to, and nothing in the
    // system knew.
    await agePayment(h.prisma, reference);
    h.gateway.willVerify(reference, { status: 'successful' });

    const result = await h.payments.reconcilePendingPayments();

    expect(result.checked).toBe(1);
    expect(result.settled).toBe(1);
    expect(result.unreachable).toBe(0);

    expect((await orderById(order.id)).status).toBe(OrderStatus.PAID);
    expect((await paymentByRef(reference)).status).toBe(
      PaymentStatus.SUCCESSFUL,
    );

    // Settled through applySuccessfulCharge, so the stock moved exactly as it
    // would have on the webhook path — one implementation, both callers.
    const inventory = await inventoryFor(fx.variantId);
    expect(inventory.quantity).toBe(fx.quantity - 1);
    expect(inventory.reserved).toBe(0);

    // Nothing left to do on a second run.
    expect((await h.payments.reconcilePendingPayments()).scanned).toBe(0);
  });

  // ---------- 7 ----------

  it('terminalises nothing when the gateway is unreachable, and steps aside', async () => {
    const { order, reference } = await placeAndInitiate();

    await agePayment(h.prisma, reference);
    h.gateway.willFailVerify(reference, new Error('gateway unreachable'));

    const result = await h.payments.reconcilePendingPayments();

    expect(result.checked).toBe(1);
    expect(result.unreachable).toBe(1);
    expect(result.settled).toBe(0);
    expect(result.resolved).toBe(0);

    // The outage protection. Terminalising here would mark live payments dead
    // in bulk, and one bad afternoon at the gateway would cost more than the
    // problem the reconciler solves.
    const payment = await paymentByRef(reference);
    expect(payment.status).toBe(PaymentStatus.PENDING);
    expect(payment.verifiedAmountMinor).toBeNull();
    expect((await orderById(order.id)).status).toBe(OrderStatus.PENDING);

    // The starvation fix, directly. An unreachable attempt is stamped, so the
    // next run looks past it instead of re-reading the same row forever while
    // newer payments are never reached.
    expect(payment.lastReconciledAt).not.toBeNull();

    const second = await h.payments.reconcilePendingPayments();
    expect(second.scanned).toBe(0);
  });
});
