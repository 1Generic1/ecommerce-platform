import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrderStatus, PaymentStatus, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CartService } from '../cart/cart.service';
import { InventoryService } from '../inventory/inventory.service';
import { OrdersService } from '../orders/orders.service';
// Typed rather than a bare string, so a reason that is not on the queue's
// vocabulary fails to compile instead of becoming an unresolvable flag.
import type { ReviewReason } from '../orders/orders.service';
import { PAYMENT_PROVIDER } from './providers/payment-provider';
// Separate from the line above, and `import type`: a type referenced in a
// decorated signature cannot come from a value import under isolatedModules
// with emitDecoratorMetadata.
import type {
  PaymentProviderClient,
  VerifiedPayment,
} from './providers/payment-provider';
import { RefundsService } from './refunds.service';

// The only gateway event that moves money in our direction. Everything else
// is stored and acknowledged.
const CHARGE_SUCCESS = 'charge.success';

// Every refund lifecycle event, by prefix rather than by listing the five
// names Paystack currently sends. The vocabulary is the gateway's to extend,
// and an unrecognised refund.* event must reach RefundsService to be
// acknowledged rather than fall through to the charge path — where it would be
// stamped processed and dropped, which is precisely the bug this branch fixes.
const REFUND_PREFIX = 'refund.';

// How long an unprocessed webhook event may sit before it counts as stalled.
//
// Ten minutes produces some false positives and that is the right trade. A
// 'retry' outcome on a slow bank transfer is unprocessed BY DESIGN and will
// appear here while nothing is wrong. The alternative is worse: an order's
// hold ceiling is MAX_HOLD_MINUTES (60), so a genuinely lost payment must be
// visible well inside that window to be actionable at all.
const STALLED_WEBHOOK_MINUTES = 10;

// Bounds on the detector result sets. These feed a screen, and a detector
// that returns ten thousand rows is a detector nobody opens.
const DETECTOR_LIMIT = 100;

// How old a PENDING attempt must be before the reconciler asks about it.
// Long enough not to race a delivery that is still in flight, short enough
// that an unsettled charge is found well inside MAX_HOLD_MINUTES, while the
// order still exists to settle.
const RECONCILE_AFTER_MINUTES = 10;

// Candidates per run. Each costs one verify() round trip, run sequentially:
// in order not to hammer the gateway, and because concurrent settlements
// would be concurrent transactions over the same order and inventory rows.
const RECONCILE_BATCH = 25;

// Wall-clock budget for one run, and not a nicety. The maintenance worker
// processes one job at a time, so 25 candidates each able to burn a 15-second
// gateway timeout is over six minutes during which reservation-expiry — which
// runs every minute and CANCELS ORDERS — does not run at all.
//
// A SOFT budget. The loop declines to start a candidate it cannot finish in
// time, which is what makes it mean anything, but it cannot interrupt work
// already in flight and it cannot bound a slow database. Read it as "this job
// will not run for many minutes", not as a deadline.
//
// Whatever a run does not reach is picked up by the next one: an inconclusive
// candidate stamps lastReconciledAt and steps aside, which is what keeps the
// batch from being the same rows every time.
const RECONCILE_BUDGET_MS = 60_000;

// How long an inconclusive check holds a candidate back before it is asked
// about again. Four minutes against a five-minute schedule, so the threshold
// itself never excludes a candidate from the next run.
//
// It is not a promise that every attempt is checked every five minutes, and
// should not be read as one: queue delay, the wall-clock budget and a backlog
// deeper than one batch all decide how often any given attempt is actually
// reached. What it does guarantee is that a candidate set larger than one
// batch ROTATES, rather than the run re-reading its own front forever.
const RECONCILE_RECHECK_MINUTES = 4;

// Mirrors TIMEOUT_MS inside the provider. Duplicated rather than imported on
// purpose: this service must not know which gateway it is talking to. The
// drift is harmless in both directions — too high stops the loop a little
// early, too low costs one overshoot — which is a better trade than a
// service-level import of a Paystack constant.
const GATEWAY_WORST_CASE_MS = 15_000;

// Slack for the writes that follow a verify() inside applySuccessfulCharge:
// the settlement transaction, or a refusal and its review flag.
const RECONCILE_SAFETY_MS = 2_000;

// What processing an event concluded.
//
// 'done' means the event has been taken as far as it can go — settled,
// refused, or recognised as something we will never settle. It gets
// processedAt and a 200, and the gateway stops.
//
// 'retry' means the event is genuinely unfinished: the state it describes
// has not arrived yet. It must NOT get processedAt, and must NOT get a 200,
// because the gateway's own retry is the cheapest way to finish it. Marking
// an unfinished event processed is how a payment gets lost — the retry
// arrives, claimEvent sees a processed row, and the delivery is discarded.
type ChargeOutcome =
  // settled is true only when THIS call is the one that moved the order to
  // PAID and committed its stock. The gateway reconciler reports on it
  // separately from every other terminal outcome, because a settlement it
  // found means the webhook path failed for a real payment — news, where a
  // terminalised dead attempt is just housekeeping.
  | { kind: 'done'; detail: string; settled: boolean }
  | { kind: 'retry'; detail: string };

// Which inventory lines needed rescuing, not how many. A count tells you
// something went wrong; this tells you which variant to go and count on the
// shelf.
type LineRef = { variantId: string; quantity: number };

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    private readonly cart: CartService,
    private readonly inventory: InventoryService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
    // One direction only: payments knows about refunds, refunds knows nothing
    // about payments. handleWebhook is the single door every gateway event
    // arrives through, so it dispatches; RefundsService reads payment rows
    // through Prisma directly, which is fine because Payment and Refund are
    // both this module's own tables. Both directions would need forwardRef,
    // which is always a sign the split is wrong.
    private readonly refunds: RefundsService,
    @Inject(PAYMENT_PROVIDER)
    private readonly gateway: PaymentProviderClient,
  ) {}

  // ---------- initiate ----------

  // Starts a payment attempt and returns the gateway's checkout URL. Touches
  // no stock and no order status — the webhook does all of that.
  async initiate(owner: { userId?: string }, orderId: string) {
    const order = await this.orders.getForPayment(orderId);

    if (!order) {
      throw new NotFoundException('Order not found');
    }

    // A signed-in caller must own the order. A guest order has no owner, so
    // possession of its uuid is the only credential there is — the same level
    // of secrecy as a payment link in an email. That is acceptable because
    // this returns a checkout URL for a fixed amount and nothing else: paying
    // a stranger's order is not an attack, and reading it is not possible
    // here.
    if (order.userId && order.userId !== owner.userId) {
      throw new NotFoundException('Order not found');
    }

    if (order.status !== OrderStatus.PENDING) {
      throw new ConflictException(
        `Order ${order.orderNumber} is ${order.status.toLowerCase()} and cannot be paid`,
      );
    }

    if (order.payments.some((p) => p.status === PaymentStatus.SUCCESSFUL)) {
      throw new ConflictException('This order has already been paid');
    }

    // Extended first, before any row is written or the gateway is called,
    // because this doubles as the authoritative payability check: the sweep
    // may have cancelled the order in the moment since getForPayment. Its
    // guarded UPDATE is the real test — the status check above is only a fast
    // path.
    //
    // The extension itself is what stops the sweep cancelling an order whose
    // money is in flight, which matters because bank transfer and USSD
    // routinely take longer than the original hold.
    const holdUntil = await this.orders.extendReservationForPayment(order.id);

    if (!holdUntil) {
      // Sending this customer to the gateway would manufacture the exact
      // paid-against-a-cancelled-order case the extension exists to prevent.
      throw new ConflictException(
        `Order ${order.orderNumber} is no longer available for payment`,
      );
    }

    // A fresh reference on every attempt. Paystack rejects a reference it has
    // already seen with "Duplicate Transaction Reference", so reusing an
    // earlier PENDING attempt makes the retry fail — which would break
    // exactly the returning-customer case that reuse was meant to serve.
    //
    // Payment rows are therefore attempts, not one per order: several may sit
    // PENDING and at most one ever becomes SUCCESSFUL. A customer who pays
    // from a stale tab after already paying from a new one produces a second
    // SUCCESSFUL payment; markPaid refuses to settle the order twice, the
    // order is flagged possible_double_payment, and findDoublePaidOrders
    // finds it even if that flag write failed.
    //
    // The row is written BEFORE the gateway is called, for the same reason
    // the idempotency interceptor inserts before running the handler: if the
    // call succeeds and the response is lost, a webhook will arrive for a
    // reference that must already exist in our database.
    const payment = await this.prisma.payment.create({
      data: {
        orderId: order.id,
        provider: this.gateway.provider,
        reference: this.newReference(order.orderNumber),
        amountMinor: order.totalMinor,
        currency: order.currency,
      },
    });

    // Deliberately not wrapped in try/catch to mark the row FAILED. The
    // gateway may have accepted the transaction and only the response was
    // lost, in which case a webhook still arrives for this reference. If
    // nothing arrives, the reservation-expiry sweep cancels the order.
    const result = await this.gateway.initiate({
      reference: payment.reference,
      amountMinor: order.totalMinor,
      currency: order.currency,
      email: order.email,
      // Ours, not the gateway's: the same storefront page whichever provider
      // processed the money. Gateway-owned config stays inside the provider.
      callbackUrl: this.config.get<string>('PAYMENT_CALLBACK_URL'),
      metadata: { orderId: order.id, orderNumber: order.orderNumber },
    });

    await this.prisma.payment.update({
      where: { id: payment.id },
      data: { rawResponse: result.raw as Prisma.InputJsonValue },
    });

    this.logger.log(
      `Initiated ${payment.reference} for order ${order.orderNumber} (${order.totalMinor} ${order.currency}), held until ${holdUntil.toISOString()}`,
    );

    return {
      reference: payment.reference,
      authorizationUrl: result.authorizationUrl,
      amountMinor: order.totalMinor,
      currency: order.currency,
      // The extended value, so a client showing a countdown shows the hold
      // that is actually in force rather than the original 15 minutes.
      reservationExpiresAt: holdUntil,
    };
  }

  // ---------- webhook ----------

  // Response codes are the contract with the gateway: it retries a 5xx and
  // gives up on a 2xx. So anything transient must throw, and anything
  // permanently unprocessable must return normally after being logged —
  // getting that backwards either loses payments or produces retry storms.
  async handleWebhook(
    rawBody: Buffer | undefined,
    signature: string | undefined,
  ) {
    if (!rawBody) {
      // Only happens if main.ts lost `{ rawBody: true }`. A 500 is right:
      // this is our bug, and the gateway should retry once we fix it.
      this.logger.error(
        'Webhook arrived without a raw body — is rawBody enabled in main.ts?',
      );
      throw new InternalServerErrorException();
    }

    if (!this.gateway.verifySignature(rawBody, signature)) {
      // Nothing below this line may treat the body as meaningful.
      this.logger.warn('Rejected a webhook with a missing or invalid signature');
      throw new UnauthorizedException('Invalid signature');
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new BadRequestException('Malformed webhook body');
    }

    const parsed = this.gateway.parseWebhook(payload);

    if (!parsed) {
      // Signed, so it is genuinely from the gateway, but shaped in a way this
      // provider does not recognise. Retrying will not change that.
      this.logger.warn(
        `Signed webhook with an unrecognised shape: ${JSON.stringify(payload).slice(0, 200)}`,
      );
      return { received: true };
    }

    // The reference is stored on the event only here, past the signature
    // check. An unverified payload must never create a trusted association
    // between a gateway event and one of our payments.
    const claimed = await this.claimEvent(
      parsed.eventId,
      parsed.reference ?? null,
      payload,
    );

    if (!claimed) {
      this.logger.log(`Duplicate webhook ${parsed.eventId} ignored`);
      return { received: true };
    }

    // Refunds first, because the fall-through below treats everything that is
    // not a charge as nothing to do. A refund event reaching that line is
    // stored, stamped processed and discarded in silence — the refund stays
    // PENDING, no stock comes back, and the reconciler cleans up ten minutes
    // later while announcing that webhook delivery had failed when delivery
    // had in fact been fine.
    if (parsed.type.startsWith(REFUND_PREFIX)) {
      const outcome = await this.refunds.applyRefundEvent(parsed);

      if (outcome.kind === 'retry') {
        // Identical contract to a charge: unfinished means no processedAt and
        // no 2xx, because a processed event is one a redelivery discards.
        this.logger.warn(
          `Refund webhook ${parsed.eventId} left unprocessed for retry: ${outcome.detail}`,
        );
        throw new ServiceUnavailableException('Refund not settled yet');
      }

      await this.markProcessed(parsed.eventId);
      return { received: true };
    }

    // Every event is stored, which is what makes webhook_events a usable log,
    // but only a settlement does anything.
    if (parsed.type !== CHARGE_SUCCESS) {
      await this.markProcessed(parsed.eventId);
      return { received: true };
    }

    if (!parsed.reference) {
      this.logger.error(
        `${CHARGE_SUCCESS} webhook ${parsed.eventId} carried no reference`,
      );
      await this.markProcessed(parsed.eventId);
      return { received: true };
    }

    const outcome = await this.applySuccessfulCharge(
      parsed.reference,
      'webhook',
    );

    if (outcome.kind === 'retry') {
      // Left unprocessed on purpose, and answered with a 5xx rather than a
      // 200. The event is unfinished, so the gateway's retry is wanted. The
      // unprocessed row is also what findStalledWebhooks reports, so if the
      // gateway gives up before the state settles, a human still hears about
      // it rather than it vanishing.
      this.logger.warn(
        `Webhook ${parsed.eventId} left unprocessed for retry: ${outcome.detail}`,
      );
      throw new ServiceUnavailableException('Payment not settled yet');
    }

    await this.markProcessed(parsed.eventId);

    return { received: true };
  }

  // Insert-first dedupe, the same shape as the idempotency interceptor. A
  // unique violation means another delivery got here first — but only a row
  // with processedAt set is genuinely finished. An unprocessed row means a
  // previous attempt died partway, and this delivery should carry on rather
  // than be swallowed, which is what keeps a transient failure recoverable.
  //
  // Two concurrent deliveries can therefore both proceed. That is safe rather
  // than merely tolerated: markPaid's status guard means the second one flips
  // nothing and commits no stock. A second claim mechanism with a staleness
  // takeover would save one verify() call per rare duplicate and add a new
  // way to drop a webhook when a process dies mid-flight.
  private async claimEvent(
    eventId: string,
    reference: string | null,
    payload: Record<string, unknown>,
  ): Promise<boolean> {
    try {
      await this.prisma.webhookEvent.create({
        data: {
          provider: this.gateway.provider,
          eventId,
          reference,
          payload: payload as Prisma.InputJsonValue,
        },
      });
      return true;
    } catch (error) {
      if (
        !(error instanceof Prisma.PrismaClientKnownRequestError) ||
        error.code !== 'P2002'
      ) {
        // A real database failure. Throwing gives the gateway a 5xx and a
        // retry, which is what we want.
        throw error;
      }
    }

    const existing = await this.prisma.webhookEvent.findUnique({
      where: {
        provider_eventId: { provider: this.gateway.provider, eventId },
      },
      select: { processedAt: true },
    });

    return existing?.processedAt === null;
  }

  private async markProcessed(eventId: string) {
    const { count } = await this.prisma.webhookEvent.updateMany({
      where: { provider: this.gateway.provider, eventId },
      data: { processedAt: new Date() },
    });

    if (count !== 1) {
      // Should be impossible: this row was inserted or read seconds ago. Not
      // thrown — the money is already settled correctly, and a 5xx here would
      // make the gateway retry a bookkeeping failure.
      this.logger.warn(
        `Could not mark webhook ${eventId} processed (${count} rows matched) — a later delivery may be processed again`,
      );
    }
  }

  // origin is not decoration. The same verified state means different things
  // depending on who asked: a gateway that denies a reference is routine
  // cleanup for the reconciler and alarming from a webhook, and a log line
  // that cannot tell them apart has to hedge — which is how an ERROR that
  // matters ends up reading like one that does not.
  private async applySuccessfulCharge(
    reference: string,
    origin: 'webhook' | 'reconciler',
  ): Promise<ChargeOutcome> {
    const payment = await this.prisma.payment.findUnique({
      where: { reference },
      include: {
        order: {
          select: {
            id: true,
            orderNumber: true,
            totalMinor: true,
            currency: true,
          },
        },
      },
    });

    if (!payment) {
      // Retrying cannot help: we never issued this reference, and the Payment
      // row is always committed before the gateway is called, so there is no
      // window where a legitimate one is merely late. Logged at error because
      // it should be impossible — either a replay of another merchant's event,
      // or a Payment row we lost.
      this.logger.error(`Webhook for unknown payment reference ${reference}`);
      return { kind: 'done', detail: 'unknown reference', settled: false };
    }

    // The webhook body is a claim. This is the evidence. A correctly signed
    // body can still be a replay of an old event, and a signature says
    // nothing about the transaction's current state.
    //
    // Not wrapped: a network failure here throws, which gives the gateway a
    // 5xx and leaves the event unprocessed. That is the retry path, reached
    // by exception rather than by returning 'retry'.
    const verified = await this.gateway.verify(reference);

    // Pending is not failure. The body said success and the gateway has not
    // caught up with itself yet, which happens on the slower channels. This
    // is the one case that must stay unprocessed and come back.
    if (verified.status === 'pending') {
      return {
        kind: 'retry',
        detail: `verify still reports pending for ${reference}`,
      };
    }

    if (verified.status !== 'successful') {
      // A definite no. Terminalise the attempt so it stops being a PENDING
      // row that the gateway reconciler has to keep looking at. The order is
      // untouched and still PENDING — the customer can try again, and the
      // expiry sweep cancels it if they do not.
      //
      // Guarded, because this is reachable against an already-settled
      // payment: Paystack can report a transaction as reversed after it
      // succeeded, verify() collapses that to 'failed', and a duplicate
      // delivery of the original charge.success would then land here. See
      // recordRefusal.
      const refused = await this.recordRefusal(
        payment,
        verified,
        PaymentStatus.FAILED,
      );

      if (refused && verified.status === 'unknown' && origin === 'webhook') {
        // A signed event named a transaction the gateway then disowned. This
        // should not be possible: the signature proves the event came from
        // the gateway, and the gateway denies the reference in it. Most
        // likely the event belongs to another integration, which would mean
        // a secret key shared across environments.
        this.logger.error(
          `Signed event for ${reference} but the gateway denies all knowledge of it — attempt marked FAILED. A signed event naming a transaction the gateway disowns should not happen; check whether this event belongs to another integration.`,
        );
      } else if (refused && verified.status === 'unknown') {
        // The reconciler's bread and butter: no transaction exists, so the
        // initiate call never completed and the Payment row is the residue of
        // a half-finished attempt. The row is written before the gateway is
        // called, deliberately, so this is a designed-for state and not a
        // fault — warn, not error.
        this.logger.warn(
          `No transaction exists at the gateway for ${reference} — the initiate call never completed. Attempt marked FAILED.`,
        );
      } else if (refused) {
        this.logger.warn(
          `Verify reports ${verified.status} for ${reference} — attempt marked FAILED`,
        );
      }

      return {
        kind: 'done',
        detail: `verify reports ${verified.status}`,
        settled: false,
      };
    }

    // What we asked the gateway to charge is the contract the webhook is
    // reporting on, so that is the comparison that matters first.
    if (
      verified.amountMinor !== payment.amountMinor ||
      verified.currency !== payment.currency
    ) {
      // Written BEFORE returning, and this is the whole point of the
      // verifiedAmountMinor / verifiedCurrency columns. Money has moved and we
      // are refusing to settle against it; if the only record of that is a log
      // line, the incident is invisible by morning. With the columns written,
      // the discrepancy is a query, and the review flag puts it on the queue.
      //
      // The flag goes in the same transaction as the evidence, so the pair
      // cannot come apart: no refusal recorded without the incident raised,
      // and no incident raised on an attempt another delivery settled in the
      // gap between the two writes.
      const refused = await this.recordRefusal(
        payment,
        verified,
        undefined,
        'payment_amount_mismatch',
      );

      if (refused) {
        this.logger.error(
          `Amount mismatch on ${reference}: verified ${verified.amountMinor} ${verified.currency}, charged ${payment.amountMinor} ${payment.currency} — order flagged, not settled`,
        );
      }

      // Terminal: a retry re-reads the same transaction and reaches the same
      // refusal. Only a human can decide between refunding and accepting.
      return { kind: 'done', detail: 'amount mismatch', settled: false };
    }

    // An invariant rather than a gateway check: these are set equal at
    // initiate and nothing should alter an order's total after it is placed.
    // If they ever diverge, something upstream is wrong and this must not
    // settle.
    if (
      payment.amountMinor !== payment.order.totalMinor ||
      payment.currency !== payment.order.currency
    ) {
      const refused = await this.recordRefusal(
        payment,
        verified,
        undefined,
        'payment_amount_mismatch',
      );

      if (refused) {
        this.logger.error(
          `Payment ${reference} is for ${payment.amountMinor} ${payment.currency} but order ${payment.order.orderNumber} totals ${payment.order.totalMinor} ${payment.order.currency} — refusing to settle`,
        );
      }

      return { kind: 'done', detail: 'payment and order totals diverge', settled: false };
    }

    const paidAt = verified.paidAt ?? new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      // Guarded inside markPaid: null means the order was no longer PENDING,
      // so this delivery is a replay or the sweep already cancelled it.
      // Either way the stock must not move.
      const order = await this.orders.markPaid(payment.order.id, paidAt, tx);

      if (!order) {
        return null;
      }

      const variantIds = order.items
        .map((i) => i.variantId)
        .filter((v): v is string => Boolean(v));

      // Counted, not derived. Lines whose variant was deleted are skipped
      // entirely, so subtracting salvaged and failures from the line count
      // would quietly report them as committed.
      let committed = 0;
      let unlinked = 0;
      const salvaged: LineRef[] = [];
      const failures: LineRef[] = [];

      for (const item of order.items) {
        // Null variantId means the variant was deleted after the order was
        // placed; the snapshot survives but there is no inventory row.
        if (!item.variantId) {
          unlinked += 1;
          continue;
        }

        const ok = await this.inventory.commit(
          item.variantId,
          item.quantity,
          tx,
        );

        if (ok) {
          committed += 1;
          continue;
        }

        // The hold was already lost, but the unit has left. Record the sale
        // against quantity alone so the books move in the right direction
        // instead of pretending the item is still on the shelf.
        const sold = await this.inventory.sellWithoutReservation(
          item.variantId,
          item.quantity,
          tx,
        );

        // Which line, not just how many. A failure here is someone walking to
        // a shelf to count, and "3 lines failed" does not say which shelf.
        const ref: LineRef = {
          variantId: item.variantId,
          quantity: item.quantity,
        };

        if (sold) salvaged.push(ref);
        else failures.push(ref);
      }

      // Only the purchased lines. This is what makes partial checkout work,
      // and the reason Order.cartId exists — a guest cart is keyed by
      // sessionId, which a webhook has no way to know.
      const removed = order.cartId
        ? await this.cart.removePurchasedLines(order.cartId, variantIds, tx)
        : 0;

      await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: PaymentStatus.SUCCESSFUL,
          paidAt,
          verifiedAmountMinor: verified.amountMinor,
          verifiedCurrency: verified.currency,
          rawResponse: verified.raw as Prisma.InputJsonValue,
        },
      });

      return { order, committed, salvaged, failures, unlinked, removed };
    });

    if (!result) {
      // The money arrived but the order had moved on. The payment row must
      // still read SUCCESSFUL, because a cancelled-but-paid order needs a
      // refund and nobody will notice one that looks unpaid.
      //
      // DELIBERATELY UNCONDITIONAL — do not add a `status: PENDING` guard
      // here. This is the write that records that money was received, and the
      // whole reason it runs is that another process got to the order first.
      // Guarding it on PENDING would skip it in exactly the case it exists
      // for and lose the evidence. The guard belongs on recordRefusal, which
      // writes FAILED, not here, which writes SUCCESSFUL: one can destroy a
      // record of received money, the other is what creates it.
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: {
          status: PaymentStatus.SUCCESSFUL,
          paidAt,
          verifiedAmountMinor: verified.amountMinor,
          verifiedCurrency: verified.currency,
          rawResponse: verified.raw as Prisma.InputJsonValue,
        },
      });

      const current = await this.prisma.order.findUnique({
        where: { id: payment.order.id },
        select: { status: true, orderNumber: true },
      });

      // Counted after the write above, so this payment is included. One
      // SUCCESSFUL row means a duplicate delivery of a single charge, which
      // is routine. Two means the customer's card was charged twice, which is
      // a refund — and the two cases are indistinguishable from the log line
      // alone, which is why they are separated here rather than left to
      // whoever reads it.
      const successful = await this.prisma.payment.count({
        where: {
          orderId: payment.order.id,
          status: PaymentStatus.SUCCESSFUL,
        },
      });

      if (current?.status === OrderStatus.PAID) {
        if (successful > 1) {
          await this.orders.flagForReview(
            payment.order.id,
            'possible_double_payment',
          );

          this.logger.error(
            `DOUBLE PAYMENT: order ${current.orderNumber} has ${successful} successful payments (latest ${reference}). One needs refunding.`,
          );
          return { kind: 'done', detail: 'double payment flagged', settled: false };
        }

        // Routine. An alarm here would be an alarm on every concurrent
        // delivery, and an alarm that fires on routine events trains
        // everyone to ignore it.
        this.logger.log(
          `Payment ${reference} was already applied to order ${current.orderNumber} — duplicate delivery`,
        );
        return { kind: 'done', detail: 'already applied', settled: false };
      }

      await this.orders.flagForReview(
        payment.order.id,
        'paid_but_not_settled',
      );

      this.logger.error(
        `MONEY RECEIVED, ORDER NOT SETTLED: ${reference} succeeded but order ${payment.order.orderNumber} is ${
          current?.status ?? 'missing'
        }. Needs a refund, or a manual re-reserve if the stock is still there.`,
      );
      return { kind: 'done', detail: 'paid but not settled', settled: false };
    }

    if (result.salvaged.length > 0) {
      this.logger.warn(
        `Order ${result.order.orderNumber} paid; ${result.salvaged.length} line(s) had lost their hold and were recorded as unreserved sales — inventory.reserved had already drifted`,
      );
    }

    if (result.failures.length > 0) {
      // Flagged as well as logged. This is the one failure in this file that
      // no job can repair: the money is ours, the order is settled, and the
      // stock figure is wrong in a way only a physical count can fix.
      await this.orders.flagForReview(
        result.order.id,
        'stock_commit_failed',
      );

      this.logger.error(
        `Order ${result.order.orderNumber} paid but ${result.failures.length} line(s) could not be taken out of stock at all. Physical stock needs checking — no job can repair this.`,
      );
    }

    await this.audit.record({
      action: 'order.pay',
      entityType: 'Order',
      entityId: result.order.id,
      actorId: result.order.userId,
      after: {
        orderNumber: result.order.orderNumber,
        reference,
        amountMinor: verified.amountMinor,
        currency: verified.currency,
        committedLines: result.committed,
        salvagedLines: result.salvaged.length,
        commitFailures: result.failures.length,
        unlinkedLines: result.unlinked,
        cartLinesCleared: result.removed,
        // The detail, not just the counts. An audit row that says three lines
        // failed is a row that sends someone back to the logs; this one names
        // the variants.
        salvagedDetail: result.salvaged,
        commitFailureDetail: result.failures,
      },
    });

    this.logger.log(
      `Order ${result.order.orderNumber} paid (${reference}), ${result.removed} cart line(s) cleared`,
    );

    return { kind: 'done', detail: 'settled', settled: true };
  }

  // Records what the gateway actually reported on an attempt we are NOT
  // settling, guarded on the attempt still being PENDING. Returns whether the
  // write applied.
  //
  // The guard is not defensive dressing. Two deliveries of one charge.success
  // can be in flight at once, and Paystack can report a transaction as
  // reversed after it succeeded — which verify() collapses to 'failed'. An
  // unconditional write would then turn a SUCCESSFUL row into a FAILED one.
  // The order would stay PAID, because markPaid is guarded, leaving a paid
  // order with no successful payment: invisible to findDoublePaidOrders, to
  // the already-paid check in initiate, and to any revenue count. Same
  // reasoning for the mismatch columns — writing them onto an attempt someone
  // else settled invents a discrepancy on a correctly paid order.
  //
  // Guard in the WHERE clause, never check-then-write. Same as every other
  // claim in this codebase.
  //
  // INVARIANT, relied on by the gateway reconciler: a payment left PENDING
  // with verifiedAmountMinor set is one we verified and deliberately refused
  // to settle. Every write of verified* either terminalises the attempt
  // (FAILED here, SUCCESSFUL on the settling paths) or is a refusal that
  // leaves it PENDING. Nothing may write verified* and leave the attempt
  // PENDING without that meaning "refused" — the reconciler's selection
  // depends on it, and it is the only condition that covers both the
  // gateway-versus-payment mismatch and the payment-versus-order divergence.
  // Recorded in docs/inventory-invariants.md.
  private async recordRefusal(
    payment: { id: string; reference: string; orderId: string },
    verified: VerifiedPayment,
    nextStatus?: PaymentStatus,
    reviewReason?: ReviewReason,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      // LOCK ORDER. The codebase acquires row locks in the order
      // orders -> inventory -> payments, and this is the one path that would
      // otherwise go the other way: settlement takes the order row (markPaid),
      // then inventory, then the payment; a refusal that flags for review
      // takes the payment and then the order. Opposite orders on the same two
      // rows is a deadlock, and Postgres resolves it by killing one
      // transaction.
      //
      // So the order row is claimed up front, before the payment update, even
      // though it is not written until further down.
      //
      // This is NOT the SELECT ... FOR UPDATE that was rejected on the payment
      // row, and the difference is the point: there the lock duplicated work
      // the guarded UPDATE already does atomically. Here it does something no
      // other statement does — acquire a lock that will be needed later,
      // earlier, so the acquisition sequence is the same on both paths. Same
      // statement, different job.
      //
      // Taken only when there is a reason to flag. The FAILED path never
      // writes to the order, so it has no inversion to fix and no reason to
      // contend for the row.
      if (reviewReason) {
        const orderRows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT id FROM orders WHERE id = ${payment.orderId} FOR UPDATE
        `);

        if (orderRows.length === 0) {
          // Should be unreachable: Payment.order is onDelete: Restrict, so an
          // order with payments cannot be deleted. Logged rather than thrown,
          // and the evidence below is still worth writing.
          this.logger.error(
            `Order ${payment.orderId} for payment ${payment.reference} does not exist — recording the refusal without a review flag`,
          );
        }
      }

      // This single statement IS the lock and the compare-and-set. The UPDATE
      // takes a row lock on the payment; if a concurrent transaction has it,
      // Postgres blocks here and then re-evaluates `status = 'PENDING'`
      // against the committed row version (EvalPlanQual), so a payment
      // settled in the meantime matches zero rows. A SELECT ... FOR UPDATE
      // followed by a re-read and an if-statement is the manual, three-round-
      // trip spelling of exactly this.
      //
      // Note the contrast with the inventory reconciler, where the same
      // reasoning did NOT hold and an explicit lock was required: there the
      // expected value came from a CTE, and EvalPlanQual re-evaluates the
      // target row's qualifier but does not recompute a CTE. Here the
      // qualifier is a plain column on the row being updated, so the
      // re-evaluation is the whole guard.
      const { count } = await tx.payment.updateMany({
        where: { id: payment.id, status: PaymentStatus.PENDING },
        data: {
          ...(nextStatus ? { status: nextStatus } : {}),
          verifiedAmountMinor: verified.amountMinor,
          verifiedCurrency: verified.currency,
          rawResponse: verified.raw as Prisma.InputJsonValue,
        },
      });

      if (count === 1) {
        // Raised in the same transaction as the evidence. Separately, the two
        // can come apart: the refusal commits, another delivery settles the
        // payment, and the flag then lands on an order that is correctly paid
        // — a fabricated incident. Atomic, the pair is either both true or
        // neither.
        //
        // What atomicity does NOT prevent is a LATER transaction changing the
        // outcome: this refusal commits, a subsequent delivery verifies
        // successfully, and the payment becomes SUCCESSFUL with the flag still
        // raised. That state is intentional and must not be cleared
        // automatically. A mismatch flag records that a verified charge was
        // refused at the wrong amount, and a later attempt settling correctly
        // does not retract it — if one attempt took the wrong amount and
        // another took the right one, the wrong money is still out there and
        // needs refunding. The flag means "a human must look", not "this order
        // is broken"; resolveReview with a note is how it closes. Recorded in
        // docs/inventory-invariants.md.
        //
        // flagForReview swallows its own errors by contract, which outside a
        // transaction is what keeps an incident path from masking the
        // incident. Inside one the swallow does not help: a failed SQL
        // statement leaves the transaction aborted in Postgres whether or not
        // JavaScript caught the exception, so every later statement fails and
        // the commit fails with it. The whole refusal then rolls back and the
        // webhook gets a 5xx and a retry, which is the behaviour we want —
        // retrying re-verifies and re-refuses, whereas committing the evidence
        // with no incident raised is the silent failure. (An error thrown
        // before any statement reaches the database is different: that one the
        // catch genuinely absorbs and the transaction survives.)
        if (reviewReason) {
          await this.orders.flagForReview(payment.orderId, reviewReason, tx);
        }

        return true;
      }

      const current = await tx.payment.findUnique({
        where: { id: payment.id },
        select: { status: true },
      });

      // An attempt already SUCCESSFUL while the gateway now reports something
      // else is not a bookkeeping race. It is a reversal or chargeback against
      // money we have already settled, and possibly shipped against.
      //
      // This is precisely the case the guard above exists for, and precisely
      // why flipping the status to FAILED would be the wrong repair: the row
      // must keep saying SUCCESSFUL, with the reversal recorded beside it. That
      // record is the refunds module's job, which does not exist yet — so for
      // now this is an error-level log rather than a silent warn, because it is
      // the one outcome here that costs real money and nothing else surfaces
      // it. When Refund lands, this branch writes the reversal row.
      if (current?.status === PaymentStatus.SUCCESSFUL) {
        this.logger.error(
          `REVERSAL AFTER SETTLEMENT: ${payment.reference} is SUCCESSFUL but the gateway now reports ${verified.status}. Money may have been taken back on an order already treated as paid — this needs a refund record, not a status change.`,
        );
        return false;
      }

      this.logger.warn(
        `Left the verification of ${payment.reference} unrecorded: the attempt is now ${
          current?.status ?? 'missing'
        }, so another delivery resolved it first`,
      );

      return false;
    });
  }

  // ---------- gateway reconciler ----------

  // Finds charges the webhook path did not settle.
  //
  // This is the hole everything else in this file was built around and could
  // not close: on 18 November the dashboard webhook URL was unset, two
  // customers paid, and nothing in the system knew. A webhook-driven design
  // cannot detect a delivery that never arrived — nor one that arrived and
  // failed before it settled anything, which looks identical from in here.
  // Only asking the gateway can.
  //
  // Deliberately thin. Every decision belongs to applySuccessfulCharge — the
  // same function the webhook calls — so there is exactly one implementation
  // of "what does this verified charge mean", and a change to settlement
  // rules cannot apply to one path and not the other. This method decides
  // only WHICH attempts to ask about, and when to stop asking.
  //
  // Selection, and why each clause is there:
  //
  //   status PENDING          an attempt with no outcome yet.
  //   verifiedAmountMinor     NULL. The quarantine condition. A PENDING
  //                           attempt that already carries a verified amount
  //                           is one we asked about and deliberately refused
  //                           — a mismatch — and re-verifying it would
  //                           re-flag the same order on every run forever.
  //                           This one clause covers both refusal kinds, the
  //                           gateway-versus-payment mismatch and the
  //                           payment-versus-order divergence, which is why
  //                           the invariant in recordRefusal has to hold.
  //   createdAt < cutoff      old enough that a webhook in flight has had
  //                           its chance.
  //
  // Order status is deliberately NOT part of the selection. A PENDING attempt
  // against an order that is already PAID may be a second charge nobody has
  // noticed, and that is precisely the case worth finding.
  //
  //   lastReconciledAt        null, or older than the recheck interval. An
  //                           attempt asked about a moment ago is held back
  //                           so the batch cannot consist of the same rows
  //                           on every run. Without this the selection is
  //                           deterministic and an inconclusive outcome
  //                           writes nothing, so the front of the queue is
  //                           re-read forever and nothing behind it is ever
  //                           reached.
  //
  // Newest first, which looks backwards and is not. Ordering only matters
  // when the candidate set exceeds one batch, i.e. when there is a backlog,
  // and in a backlog the urgent rows are the NEW ones: a ten-minute-old
  // attempt has an order still holding stock, with MAX_HOLD_MINUTES to live.
  // Oldest-first spends the batch on references from months ago that cannot
  // resolve, while the live payment's order is cancelled underneath a
  // customer who is mid-transfer. The old rows are not starved in exchange,
  // because an inconclusive newer candidate is stamped and steps aside — so
  // everything still rotates, and terminal outcomes still drain at one batch
  // per run regardless of which end the batch comes from.
  //
  // The selection is a work queue, never a decision. It is read outside any
  // transaction and verify() is a network call, so by the time anything is
  // written the state may have moved — most realistically because a webhook
  // settled the same reference while this was waiting on the gateway, which
  // happens with a single instance and has nothing to do with worker
  // concurrency. It is safe only because every write re-decides atomically:
  // markPaid guards on the order's status, recordRefusal on the payment's,
  // and the stamp below on both. Treating this list as settled fact would be
  // the classic check-then-act bug.
  async reconcilePendingPayments(
    olderThanMinutes = RECONCILE_AFTER_MINUTES,
    limit = RECONCILE_BATCH,
  ) {
    const startedAt = Date.now();
    const cutoff = new Date(startedAt - olderThanMinutes * 60_000);
    const recheckBefore = new Date(
      startedAt - RECONCILE_RECHECK_MINUTES * 60_000,
    );
    const deadline = startedAt + RECONCILE_BUDGET_MS;

    const candidates = await this.prisma.payment.findMany({
      where: {
        status: PaymentStatus.PENDING,
        verifiedAmountMinor: null,
        createdAt: { lt: cutoff },
        OR: [
          { lastReconciledAt: null },
          { lastReconciledAt: { lt: recheckBefore } },
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { id: true, reference: true, createdAt: true },
    });

    if (candidates.length === 0) {
      return { scanned: 0, checked: 0, settled: 0, resolved: 0, pending: 0, unreachable: 0 };
    }

    let checked = 0;
    let settled = 0;
    let resolved = 0;
    let pending = 0;
    let unreachable = 0;

    for (const candidate of candidates) {
      // Enough budget left for a worst-case gateway call plus an allowance
      // for the writes that follow, rather than merely "the deadline has not
      // passed yet". Checking only the latter cannot interrupt a call already
      // in flight, so a candidate started with one second to spare overshoots
      // by a full timeout — and this budget exists to stop the job starving
      // the expiry sweep, which cancels orders.
      //
      // An estimate, not a guarantee: RECONCILE_SAFETY_MS is an allowance for
      // the settlement transaction, not a bound on it, so a slow database can
      // still take a run past its budget.
      if (Date.now() + GATEWAY_WORST_CASE_MS + RECONCILE_SAFETY_MS > deadline) {
        this.logger.warn(
          `Gateway reconcile stopped at its ${RECONCILE_BUDGET_MS / 1000}s budget after ${checked} of ${candidates.length} attempts — the rest are picked up next run`,
        );
        break;
      }

      checked += 1;

      // An attempt that neither resolved nor answered. Both cases must stamp
      // lastReconciledAt: if only the gateway's own 'pending' did, a gateway
      // OUTAGE would reinstate the exact starvation this is here to prevent
      // — every candidate throws, nothing is written, and the same rows are
      // re-read every run while newer payments are never reached.
      let inconclusive = false;

      try {
        const outcome = await this.applySuccessfulCharge(
          candidate.reference,
          'reconciler',
        );

        if (outcome.kind === 'retry') {
          // The gateway has a record and has not decided. Left PENDING on
          // purpose: this is the one state that must never be terminalised,
          // because the money may still arrive.
          pending += 1;
          inconclusive = true;
        } else {
          resolved += 1;

          if (outcome.settled) {
            settled += 1;

            // Loud, and deliberately so. The customer's money was in limbo
            // until this ran, and the cause is upstream of this job — an
            // unset webhook URL, a dead process, an expired tunnel, or a
            // delivery that arrived and failed before it settled anything.
            // Worded for what the code actually knows: that the webhook path
            // did not settle this, not that no webhook ever came. Finding it
            // is the job working; needing to is a fault worth chasing.
            this.logger.error(
              `RECONCILER SETTLED ${candidate.reference}, initiated ${candidate.createdAt.toISOString()} — the webhook path did not settle this payment. Check webhook delivery and processing for this provider.`,
            );
          }
        }
      } catch (error) {
        // The gateway could not be reached, or answered in a way that says
        // nothing about this transaction. Nothing about the payment's outcome
        // is written and it stays PENDING, which is the whole reason verify()
        // throws here instead of returning a status: terminalising during an
        // outage would mark live payments dead in bulk, and one bad afternoon
        // at the gateway would cost more than the problem this job solves.
        unreachable += 1;
        inconclusive = true;

        this.logger.warn(
          `Could not reconcile ${candidate.reference}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }

      if (inconclusive) {
        await this.markReconcileAttempted(candidate.id);
      }
    }

    // Logged only when something happened, so a healthy system is silent and
    // an unhealthy one is not buried.
    if (resolved > 0 || unreachable > 0) {
      this.logger.log(
        `Gateway reconcile: ${checked} checked, ${settled} settled, ${
          resolved - settled
        } terminalised, ${pending} still pending, ${unreachable} unreachable`,
      );
    }

    return {
      scanned: candidates.length,
      checked,
      settled,
      resolved,
      pending,
      unreachable,
    };
  }

  // Records that this attempt was asked about and did not resolve, so the
  // next run looks past it.
  //
  // Guarded on the attempt still being an unresolved PENDING one, because a
  // webhook can settle the same reference while this reconciler is waiting on
  // the gateway. Unguarded, the stamp would land on a row that is now
  // SUCCESSFUL or refused, bumping its updatedAt and writing reconciliation
  // bookkeeping onto a payment that no longer has anything to reconcile.
  // Zero rows matched is the correct and expected outcome in that race, not
  // an error — the webhook's settlement stands, untouched.
  private async markReconcileAttempted(paymentId: string) {
    await this.prisma.payment.updateMany({
      where: {
        id: paymentId,
        status: PaymentStatus.PENDING,
        verifiedAmountMinor: null,
      },
      data: { lastReconciledAt: new Date() },
    });
  }

  // ---------- detectors ----------
  //
  // Read-only, all of them. They find incidents from state rather than from
  // a flag, which is what makes them a backstop for flagForReview: a flag is
  // written by the process handling the incident, so the one case it cannot
  // cover is the process dying mid-incident. These see it anyway.
  //
  // Neither repairs anything. Detection and repair as the same write is how
  // you get two competing writers on one row.

  // Events we signed, stored, and never finished. Three things land here: a
  // deliberate 'retry' outcome whose state has not settled, a process that
  // died between claimEvent and markProcessed, and a markProcessed that
  // failed. All three mean a payment may be unapplied, which is why the
  // reference is included — it is the thing to go and check at the gateway.
  async findStalledWebhooks(
    olderThanMinutes = STALLED_WEBHOOK_MINUTES,
    limit = DETECTOR_LIMIT,
  ) {
    const cutoff = new Date(Date.now() - olderThanMinutes * 60_000);

    return this.prisma.webhookEvent.findMany({
      where: { processedAt: null, createdAt: { lt: cutoff } },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: {
        id: true,
        provider: true,
        eventId: true,
        reference: true,
        createdAt: true,
      },
    });
  }

  // Orders carrying more than one successful payment. Since references are
  // minted per attempt, a customer paying from two live checkout links
  // produces exactly this, and it is real money that needs refunding.
  //
  // Raw SQL because the question is an aggregate with a HAVING clause, which
  // reads far more plainly here than as a groupBy, and because the join gets
  // the order number in one round trip rather than a second query.
  async findDoublePaidOrders(limit = DETECTOR_LIMIT) {
    return this.prisma.$queryRaw<
      {
        orderId: string;
        orderNumber: string;
        orderStatus: string;
        successfulPayments: number;
        totalPaidMinor: number;
        currency: string;
      }[]
    >(Prisma.sql`
      SELECT
        p."orderId"                  AS "orderId",
        o."orderNumber"              AS "orderNumber",
        o.status::text               AS "orderStatus",
        COUNT(*)::int                AS "successfulPayments",
        SUM(p."amountMinor")::int    AS "totalPaidMinor",
        MIN(p.currency)              AS "currency"
      FROM payments p
      JOIN orders o ON o.id = p."orderId"
      WHERE p.status = 'SUCCESSFUL'
      GROUP BY p."orderId", o."orderNumber", o.status
      HAVING COUNT(*) > 1
      ORDER BY COUNT(*) DESC, o."orderNumber" ASC
      LIMIT ${limit}
    `);
  }

  // Signed events naming a reference we have no payment for. Either a Payment
  // row was lost, or someone is replaying another merchant's events at us —
  // and the first of those means money taken against nothing we can ship.
  //
  // This one deliberately includes PROCESSED events, which is what makes it
  // different from findStalledWebhooks. An unknown reference is a terminal
  // processing outcome: asking the gateway to resend an event cannot conjure
  // the missing payment, so the event is marked processed and would otherwise
  // leave no trace but a log line. Storing the reference on the event is only
  // useful if something reads it back, and this is that something.
  //
  // Raw SQL with NOT EXISTS because WebhookEvent.reference is deliberately a
  // bare nullable string with no foreign key to Payment: the entire point is
  // that it may name a row we do not have, and a FK would make such an event
  // unstorable. So there is no Prisma relation to filter on.
  async findUnmatchedWebhookReferences(limit = DETECTOR_LIMIT) {
    return this.prisma.$queryRaw<
      {
        id: string;
        provider: string;
        eventId: string;
        reference: string;
        createdAt: Date;
        processedAt: Date | null;
      }[]
    >(Prisma.sql`
      SELECT
        we.id                AS "id",
        we.provider::text    AS "provider",
        we."eventId"         AS "eventId",
        we.reference         AS "reference",
        we."createdAt"       AS "createdAt",
        we."processedAt"     AS "processedAt"
      FROM webhook_events we
      WHERE we.reference IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM payments p WHERE p.reference = we.reference
        )
      ORDER BY we."createdAt" ASC
      LIMIT ${limit}
    `);
  }

  // Our reference, not the gateway's, and unique per attempt. Prefixed with
  // the order number so a row in the Paystack dashboard is traceable to an
  // order without a database lookup.
  private newReference(orderNumber: string) {
    return `${orderNumber}-${randomUUID().slice(0, 8)}`;
  }
}