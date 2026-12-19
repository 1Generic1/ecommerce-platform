import { ServiceUnavailableException } from '@nestjs/common';
import { OrderStatus, PaymentStatus, Role } from '@prisma/client';
import { createHarness, Harness, truncateAll } from './harness';
import {
  ageRefund,
  Purchasable,
  seedPurchasable,
  TEST_ADDRESS,
} from './fixtures';

// The refund path, which until this file had never executed outside a review
// argument. None of it can be reached against a live gateway: Paystack will
// not confirm a refund for an amount it will not state, will not be
// unreachable for exactly one request, and will not echo back a reference it
// case-folded on the way out.
//
// Two things here are deliberately NOT tested, because they cannot be reached
// through the service's own surface:
//
//   - `skipped` in reconcilePendingRefunds. It counts a refund resolved
//     between the candidate query and the reload, which needs two writers.
//     The candidate query already filters on PENDING, so a single-threaded
//     test can never produce the gap.
//   - The currency-mismatch block in requestRefund. Reaching it needs a
//     SUCCESSFUL refund whose verifiedCurrency differs from its payment's,
//     and refunds_successful_is_verified plus settle()'s own guard make that
//     unwritable through the code. A hand-corrected row is the only way in,
//     which is exactly what the block is there to survive.
describe('refunds', () => {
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

  // An order that has actually been paid for, through the real webhook path
  // rather than by writing a SUCCESSFUL payment row. Refund behaviour depends
  // on what settlement left behind — committed stock, a cleared hold, a
  // verified amount — so a fabricated payment row would be testing a state the
  // system never produces.
  async function paidOrder(
    opts: { quantity?: number; priceMinor?: number; cartQuantity?: number } = {},
  ) {
    const fx = await seedPurchasable(h.prisma, opts);

    const order = await h.orders.checkout(
      { userId: fx.userId },
      { shippingAddress: TEST_ADDRESS as never },
    );

    const attempt = await h.payments.initiate({ userId: fx.userId }, order.id);

    h.gateway.willVerify(attempt.reference, { status: 'successful' });

    const { body, signature } = h.gateway.chargeSuccess(
      attempt.reference,
      `evt-charge-${attempt.reference}`,
    );

    await h.payments.handleWebhook(Buffer.from(body, 'utf8'), signature);

    const payment = await h.prisma.payment.findUniqueOrThrow({
      where: { reference: attempt.reference },
    });

    expect(payment.status).toBe(PaymentStatus.SUCCESSFUL);

    return { fx, order, payment, reference: attempt.reference };
  }

  const actor = (fx: Purchasable) => ({
    id: fx.userId,
    email: fx.email,
    role: Role.ADMIN,
  });

  // Delivers a refund lifecycle event through the real webhook door, so the
  // signature check, the dedupe claim and the refund dispatch all run.
  function deliverRefund(
    type:
      | 'refund.pending'
      | 'refund.processing'
      | 'refund.processed'
      | 'refund.failed'
      | 'refund.needs-attention',
    args: { transactionReference: string; refundReference?: string | null },
  ) {
    const { body, signature } = h.gateway.refundEvent(type, args);

    return h.payments.handleWebhook(Buffer.from(body, 'utf8'), signature);
  }

  const inventoryFor = (variantId: string) =>
    h.prisma.inventory.findUniqueOrThrow({ where: { variantId } });

  const orderById = (id: string) =>
    h.prisma.order.findUniqueOrThrow({ where: { id } });

  const refundById = (id: string) =>
    h.prisma.refund.findUniqueOrThrow({ where: { id } });

  // ---------- 1 ----------

  it('closes the order on the second of two partial refunds, not the first', async () => {
    const { fx, order, payment, reference } = await paidOrder();

    // Split from what was actually charged rather than from a figure typed
    // here. The order total is the variant price plus whatever checkout adds,
    // and a test that hardcodes 10_000 starts failing the day shipping does.
    const first = Math.floor(payment.amountMinor / 2);
    const second = payment.amountMinor - first;

    expect(first).toBeGreaterThan(0);
    expect(first + second).toBe(payment.amountMinor);

    const refundA = await h.refunds.requestRefund(
      payment.id,
      { amountMinor: first },
      actor(fx),
    );

    h.gateway.willProcessRefund(refundA.reference!, { status: 'successful' });
    await deliverRefund('refund.processed', {
      transactionReference: reference,
      refundReference: refundA.reference,
    });

    // Half the money back is not a refunded order. The customer has paid for
    // something and is owed part of it; the order is still an order.
    const afterFirst = await orderById(order.id);
    expect(afterFirst.status).toBe(OrderStatus.PAID);
    expect(afterFirst.refundedAt).toBeNull();

    const settledA = await refundById(refundA.id);
    expect(settledA.status).toBe(PaymentStatus.SUCCESSFUL);
    expect(settledA.verifiedAmountMinor).toBe(first);
    expect(settledA.verifiedCurrency).toBe(payment.currency);
    expect(settledA.processedAt).not.toBeNull();

    const refundB = await h.refunds.requestRefund(
      payment.id,
      { amountMinor: second },
      actor(fx),
    );

    h.gateway.willProcessRefund(refundB.reference!, { status: 'successful' });
    await deliverRefund('refund.processed', {
      transactionReference: reference,
      refundReference: refundB.reference,
    });

    const afterSecond = await orderById(order.id);
    expect(afterSecond.status).toBe(OrderStatus.REFUNDED);
    expect(afterSecond.refundedAt).not.toBeNull();

    // Neither refund asked for a restock, so no units came back. This is the
    // default and the whole reason restockLines is nullable: a refund says
    // money went back and says nothing about whether goods did.
    const inventory = await inventoryFor(fx.variantId);
    expect(inventory.quantity).toBe(fx.quantity - 1);
    expect(inventory.reserved).toBe(0);
    expect(inventory.available).toBe(fx.quantity - 1);

    expect(afterSecond.needsReview).toBe(false);
  });

  // ---------- 2 ----------

  it('restocks on gateway confirmation and not on the request', async () => {
    const { fx, payment, reference } = await paidOrder({ cartQuantity: 2 });

    const sold = await inventoryFor(fx.variantId);
    expect(sold.quantity).toBe(fx.quantity - 2);

    const refund = await h.refunds.requestRefund(
      payment.id,
      { restock: [{ variantId: fx.variantId, quantity: 2 }] },
      actor(fx),
    );

    expect(refund.status).toBe(PaymentStatus.PENDING);
    expect(refund.restockLines).toEqual([
      { variantId: fx.variantId, quantity: 2 },
    ]);

    // The assertion this test exists for. A refund can be accepted and then
    // fail, and restocking on acceptance invents units that never came back —
    // which reconcileReserved() cannot detect, because it only ever repairs
    // `reserved`.
    const onRequest = await inventoryFor(fx.variantId);
    expect(onRequest.quantity).toBe(fx.quantity - 2);

    h.gateway.willProcessRefund(refund.reference!, { status: 'successful' });
    await deliverRefund('refund.processed', {
      transactionReference: reference,
      refundReference: refund.reference,
    });

    const restocked = await inventoryFor(fx.variantId);
    expect(restocked.quantity).toBe(fx.quantity);
    expect(restocked.reserved).toBe(0);
    expect(restocked.available).toBe(fx.quantity);
  });

  // ---------- 3 ----------

  it('refuses a restock another refund on the same order already authorised', async () => {
    const { fx, payment, reference } = await paidOrder({ cartQuantity: 2 });

    const half = Math.floor(payment.amountMinor / 2);

    // Partial on purpose. A full first refund would make the second fail on
    // the amount, and the amount check is not what is under test here.
    const first = await h.refunds.requestRefund(
      payment.id,
      { amountMinor: half, restock: [{ variantId: fx.variantId, quantity: 2 }] },
      actor(fx),
    );

    // Both units are already spoken for by a refund that has not settled.
    // PENDING counts, because it may yet complete.
    await expect(
      h.refunds.requestRefund(
        payment.id,
        {
          amountMinor: payment.amountMinor - half,
          restock: [{ variantId: fx.variantId, quantity: 1 }],
        },
        actor(fx),
      ),
    ).rejects.toThrow(/already authorised by another refund/);

    // The rejected request wrote nothing.
    expect(await h.prisma.refund.count()).toBe(1);

    h.gateway.willProcessRefund(first.reference!, { status: 'successful' });
    await deliverRefund('refund.processed', {
      transactionReference: reference,
      refundReference: first.reference,
    });

    // Two units ordered, two units back. Without the sibling scan both
    // requests would have been accepted and this would read fx.quantity + 2.
    const inventory = await inventoryFor(fx.variantId);
    expect(inventory.quantity).toBe(fx.quantity);
    expect(inventory.available).toBe(fx.quantity);
  });

  // ---------- 4 ----------

  it('terminalises a declined refund, flags the order, and returns no stock', async () => {
    const { fx, order, payment, reference } = await paidOrder({
      cartQuantity: 2,
    });

    const refund = await h.refunds.requestRefund(
      payment.id,
      { restock: [{ variantId: fx.variantId, quantity: 2 }] },
      actor(fx),
    );

    h.gateway.willProcessRefund(refund.reference!, { status: 'failed' });
    await deliverRefund('refund.failed', {
      transactionReference: reference,
      refundReference: refund.reference,
    });

    const failed = await refundById(refund.id);
    expect(failed.status).toBe(PaymentStatus.FAILED);
    expect(failed.processedAt).not.toBeNull();
    expect(failed.verifiedAmountMinor).toBeNull();

    // The customer is still owed this money and nothing automatic will try
    // again, so it has to be on the queue rather than in a log line.
    const flagged = await orderById(order.id);
    expect(flagged.status).toBe(OrderStatus.PAID);
    expect(flagged.needsReview).toBe(true);
    expect(flagged.reviewReason).toBe('refund_failed');

    // restockLines was an authorisation, not an instruction. No money went
    // back, so no goods did either.
    const inventory = await inventoryFor(fx.variantId);
    expect(inventory.quantity).toBe(fx.quantity - 2);

    // And the units are free again for a replacement refund.
    const replacement = await h.refunds.requestRefund(
      payment.id,
      { restock: [{ variantId: fx.variantId, quantity: 2 }] },
      actor(fx),
    );

    expect(replacement.status).toBe(PaymentStatus.PENDING);
  });

  // ---------- 5 ----------

  it('settles once when the same refund event is delivered twice', async () => {
    const { fx, payment, reference } = await paidOrder({ cartQuantity: 2 });

    const refund = await h.refunds.requestRefund(
      payment.id,
      { restock: [{ variantId: fx.variantId, quantity: 2 }] },
      actor(fx),
    );

    h.gateway.willProcessRefund(refund.reference!, { status: 'successful' });

    const args = {
      transactionReference: reference,
      refundReference: refund.reference,
    };

    await deliverRefund('refund.processed', args);
    await deliverRefund('refund.processed', args);

    // The assertion that matters: a second settlement would restock the same
    // two units again, and the CHECK constraints would not catch it because
    // available would still equal quantity - reserved.
    const inventory = await inventoryFor(fx.variantId);
    expect(inventory.quantity).toBe(fx.quantity);

    expect(
      await h.prisma.refund.count({
        where: { status: PaymentStatus.SUCCESSFUL },
      }),
    ).toBe(1);

    // Deduped at the door, so only one event was ever stored. The eventId is
    // the composed `${type}:${key}`, which is also what makes this a dedupe
    // test rather than a settle-guard test: both deliveries claimed the same
    // key, so the second never reached applyRefundEvent at all.
    expect(
      await h.prisma.webhookEvent.count({
        where: { eventId: { startsWith: 'refund.processed:' } },
      }),
    ).toBe(1);
  });

  // ---------- 6 ----------

  it('matches a refund by its transaction when the reference does not match a row', async () => {
    const { fx, order, payment, reference } = await paidOrder();

    const refund = await h.refunds.requestRefund(payment.id, {}, actor(fx));

    h.gateway.willProcessRefund(refund.reference!, { status: 'successful' });

    // A refund_reference that belongs to no row of ours. Paystack compares
    // refund references case-insensitively, so a case-folded echo of our own
    // reference arrives looking exactly like this — unrecognisable to a
    // case-sensitive equality in Postgres.
    //
    // Before locate() fell through, this was a silent drop: logged as an
    // unmatched event, left for the reconciler, which would then announce
    // that the webhook path had failed when delivery had been fine.
    await deliverRefund('refund.processed', {
      transactionReference: reference,
      refundReference: refund.reference!.toLowerCase(),
    });

    expect((await refundById(refund.id)).status).toBe(
      PaymentStatus.SUCCESSFUL,
    );
    expect((await orderById(order.id)).status).toBe(OrderStatus.REFUNDED);

    // The fallback is deliberately narrow: it only resolves when exactly one
    // refund on the payment is PENDING. With two, which refund an unlabelled
    // event settles is genuinely unknowable, and guessing is worse than
    // waiting for the reconciler.
    expect(
      await h.prisma.refund.count({ where: { paymentId: payment.id } }),
    ).toBe(1);
    expect((await inventoryFor(fx.variantId)).quantity).toBe(fx.quantity - 1);
  });

  // ---------- 7 ----------

  it('settles a refund the webhook path never resolved, through the reconciler', async () => {
    const { fx, order, payment } = await paidOrder();

    const refund = await h.refunds.requestRefund(
      payment.id,
      { restock: [{ variantId: fx.variantId, quantity: 1 }] },
      actor(fx),
    );

    // No webhook ever arrives — the 18 November failure, in its refund form.
    await ageRefund(h.prisma, refund.reference!);
    h.gateway.willProcessRefund(refund.reference!, { status: 'successful' });

    const result = await h.refunds.reconcilePendingRefunds();

    expect(result.checked).toBe(1);
    expect(result.settled).toBe(1);
    expect(result.resolved).toBe(1);
    expect(result.unreachable).toBe(0);
    expect(result.malformed).toBe(0);
    expect(result.skipped).toBe(0);

    expect((await refundById(refund.id)).status).toBe(
      PaymentStatus.SUCCESSFUL,
    );
    expect((await orderById(order.id)).status).toBe(OrderStatus.REFUNDED);

    // Settled through the same settle() the webhook uses, so the restock
    // happened exactly as it would have — one implementation, both callers.
    expect((await inventoryFor(fx.variantId)).quantity).toBe(fx.quantity);

    // Nothing left to do on a second run.
    expect((await h.refunds.reconcilePendingRefunds()).scanned).toBe(0);
  });

  // ---------- 8 ----------

  it('counts an unreachable gateway as unreachable and leaves the refund alone', async () => {
    const { fx, order, payment } = await paidOrder();

    const refund = await h.refunds.requestRefund(payment.id, {}, actor(fx));

    await ageRefund(h.prisma, refund.reference!);
    h.gateway.willFailVerifyRefund(
      refund.reference!,
      new ServiceUnavailableException('gateway unreachable'),
    );

    const result = await h.refunds.reconcilePendingRefunds();

    expect(result.checked).toBe(1);
    expect(result.unreachable).toBe(1);
    expect(result.malformed).toBe(0);
    expect(result.resolved).toBe(0);

    // Terminalising here would tell a customer their refund failed because the
    // gateway had a bad afternoon.
    expect((await refundById(refund.id)).status).toBe(PaymentStatus.PENDING);
    expect((await orderById(order.id)).needsReview).toBe(false);
  });

  // ---------- 9 ----------

  it('counts a successful verification with no amount as unusable, not unreachable', async () => {
    const { fx, order, payment } = await paidOrder();

    const refund = await h.refunds.requestRefund(payment.id, {}, actor(fx));

    await ageRefund(h.prisma, refund.reference!);

    // The gateway says it returned money and will not say how much. Reachable
    // only here: a real gateway cannot be asked to contradict itself.
    h.gateway.willProcessRefund(refund.reference!, {
      status: 'successful',
      amountMinor: null,
      currency: null,
    });

    const result = await h.refunds.reconcilePendingRefunds();

    expect(result.checked).toBe(1);
    // The distinction this test exists for. Counted as unreachable, this is
    // filed as a network blip at warn level and scrolled past.
    expect(result.malformed).toBe(1);
    expect(result.unreachable).toBe(0);
    expect(result.settled).toBe(0);
    expect(result.resolved).toBe(0);

    // Still PENDING, so the next run asks again rather than guessing.
    const stuck = await refundById(refund.id);
    expect(stuck.status).toBe(PaymentStatus.PENDING);
    expect(stuck.verifiedAmountMinor).toBeNull();
    expect((await orderById(order.id)).status).toBe(OrderStatus.PAID);
  });

  // ---------- 10 ----------

  it('flags a full refund that could not close its order', async () => {
    const { fx, order, payment, reference } = await paidOrder();

    const refund = await h.refunds.requestRefund(payment.id, {}, actor(fx));

    // Synthetic, and it has to be. markRefunded accepts every status but
    // PENDING and REFUNDED, and nothing in the code produces a SUCCESSFUL
    // payment on a PENDING order — markPaid's guard runs in the same
    // transaction. This is the state a bad manual correction leaves, which is
    // the only thing the stranded branch is there to catch.
    await h.prisma.order.update({
      where: { id: order.id },
      data: { status: OrderStatus.PENDING },
    });

    h.gateway.willProcessRefund(refund.reference!, { status: 'successful' });
    await deliverRefund('refund.processed', {
      transactionReference: reference,
      refundReference: refund.reference,
    });

    // The refund itself is fine — the money did go back.
    expect((await refundById(refund.id)).status).toBe(
      PaymentStatus.SUCCESSFUL,
    );

    // The order could not close, and that contradiction is on the queue
    // instead of being an omitted clause in a log line.
    const stranded = await orderById(order.id);
    expect(stranded.status).toBe(OrderStatus.PENDING);
    expect(stranded.refundedAt).toBeNull();
    expect(stranded.needsReview).toBe(true);
    expect(stranded.reviewReason).toBe('refund_needs_attention');
  });

  // ---------- 11 ----------

  it('refuses to refund more than the payment collected', async () => {
    const { fx, payment } = await paidOrder();

    await expect(
      h.refunds.requestRefund(
        payment.id,
        { amountMinor: payment.amountMinor + 1 },
        actor(fx),
      ),
    ).rejects.toThrow(/remains refundable/);

    expect(await h.prisma.refund.count()).toBe(0);

    // And the boundary itself is allowed.
    const full = await h.refunds.requestRefund(
      payment.id,
      { amountMinor: payment.amountMinor },
      actor(fx),
    );

    expect(full.amountMinor).toBe(payment.amountMinor);

    // Which then leaves nothing refundable, because a PENDING refund reserves
    // the amount it asked for.
    await expect(
      h.refunds.requestRefund(payment.id, { amountMinor: 1 }, actor(fx)),
    ).rejects.toThrow(/already fully refunded/);
  });

  // ---------- 12 ----------

  it('finds a refund nobody resolved, for the operations queue', async () => {
    const { fx, payment } = await paidOrder();

    const refund = await h.refunds.requestRefund(payment.id, {}, actor(fx));

    // Younger than the stuck threshold: not on the queue yet.
    expect(await h.refunds.findStuckRefunds()).toHaveLength(0);

    await ageRefund(h.prisma, refund.reference!, 60 * 48);

    const stuck = await h.refunds.findStuckRefunds();
    expect(stuck).toHaveLength(1);
    expect(stuck[0].id).toBe(refund.id);
    expect(stuck[0].createdBy).toBe(fx.userId);
  });
});
