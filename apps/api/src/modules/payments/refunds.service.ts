import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { OrderStatus, PaymentStatus, Prisma, Role } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { InventoryService } from '../inventory/inventory.service';
import { OrdersService } from '../orders/orders.service';
import { PAYMENT_PROVIDER } from './providers/payment-provider';
import type {
  ParsedWebhook,
  PaymentProviderClient,
  VerifiedRefund,
} from './providers/payment-provider';

// How old a PENDING refund must be before the reconciler asks about it.
const RECONCILE_AFTER_MINUTES = 15;

// Operational settings for the refund reconciler.
const RECONCILE_BATCH = 25;
const RECONCILE_BUDGET_MS = 60_000;
const GATEWAY_WORST_CASE_MS = 15_000;
const RECONCILE_SAFETY_MS = 2_000;

// How long a PENDING refund may sit before the admin queue calls it stuck.
const STUCK_REFUND_HOURS = 24;

const DETECTOR_LIMIT = 100;

// Paystack's constraint on a refund reference.
const REFERENCE_MAX = 64;

type RestockLine = { variantId: string; quantity: number };

export interface RequestRefundArgs {
  // Omit to refund everything still refundable on the payment.
  amountMinor?: number;
  reason?: string;
  // Which units are coming back into stock, if any. Omit for none.
  restock?: RestockLine[];
}

type RefundOutcome =
  | { kind: 'done'; detail: string; settled: boolean; changed: boolean }
  | { kind: 'retry'; detail: string };

// settled: this call moved the refund to SUCCESSFUL.
// changed: this call moved the refund's status to SUCCESSFUL or FAILED.
// settled implies changed.
type LocatedRefund = {
  id: string;
  reference: string | null;
  status: PaymentStatus;
  amountMinor: number;
  orderId: string;
  paymentId: string;
  restockLines: Prisma.JsonValue | null;
  order: { orderNumber: string; totalMinor: number };
  payment: { amountMinor: number; currency: string };
};

@Injectable()
export class RefundsService {
  private readonly logger = new Logger(RefundsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    private readonly inventory: InventoryService,
    private readonly audit: AuditService,
    @Inject(PAYMENT_PROVIDER)
    private readonly gateway: PaymentProviderClient,
  ) {}

  // ---------- requesting ----------

  async requestRefund(
    paymentId: string,
    args: RequestRefundArgs,
    actor: { id: string; email: string; role: Role },
  ) {
    const refund = await this.prisma.$transaction(async (tx) => {
      const payment = await tx.payment.findUnique({
        where: { id: paymentId },
        select: { orderId: true },
      });

      if (!payment) {
        throw new NotFoundException('Payment not found');
      }

      // Lock order first, then payment. This is the shared lock order used
      // by the other payment and refund settlement paths.
      await tx.$queryRaw(Prisma.sql`
        SELECT id FROM orders WHERE id = ${payment.orderId} FOR UPDATE
      `);

      await tx.$queryRaw(Prisma.sql`
        SELECT id FROM payments WHERE id = ${paymentId} FOR UPDATE
      `);

      // Re-read under the locks.
      const locked = await tx.payment.findUniqueOrThrow({
        where: { id: paymentId },
        select: {
          id: true,
          reference: true,
          status: true,
          amountMinor: true,
          currency: true,
          orderId: true,
          order: {
            select: {
              orderNumber: true,
              items: { select: { variantId: true, quantity: true } },
            },
          },
        },
      });

      if (locked.status !== PaymentStatus.SUCCESSFUL) {
        throw new ConflictException(
          `Payment ${locked.reference} is ${locked.status.toLowerCase()} — only a successful payment can be refunded`,
        );
      }

      // Pending refunds reserve their requested amount because they may
      // still complete. Successful refunds count the amount the gateway
      // actually confirmed.
      const existingRefunds = await tx.refund.findMany({
        where: {
          paymentId,
          status: { not: PaymentStatus.FAILED },
        },
        select: {
          status: true,
          amountMinor: true,
          verifiedAmountMinor: true,
          verifiedCurrency: true,
        },
      });

      let already = 0;

      for (const existing of existingRefunds) {
        // A confirmed refund in another currency cannot safely be counted
        // against this payment's refundable balance.
        if (
          existing.status === PaymentStatus.SUCCESSFUL &&
          existing.verifiedCurrency !== null &&
          existing.verifiedCurrency !== locked.currency
        ) {
          // Deliberately a dead end. Nothing in the system can clear this:
          // resolveReview() clears the ORDER's flag and never touches a refund
          // row, so the message must not imply the queue can fix it.
          throw new ConflictException(
            `Payment ${locked.reference} already has a refund that settled in ${existing.verifiedCurrency} against a payment in ${locked.currency}. No further refund can be requested until that refund row is corrected by hand — the review queue cannot clear it.`,
          );
        }

        already +=
          existing.status === PaymentStatus.SUCCESSFUL
            ? existing.verifiedAmountMinor ?? existing.amountMinor
            : existing.amountMinor;
      }

      const remaining = locked.amountMinor - already;

      if (remaining <= 0) {
        throw new ConflictException(
          `Payment ${locked.reference} is already fully refunded`,
        );
      }

      const amountMinor = args.amountMinor ?? remaining;

      if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
        throw new BadRequestException(
          'Refund amount must be a positive whole number of minor units',
        );
      }

      if (amountMinor > remaining) {
        throw new ConflictException(
          `Cannot refund ${amountMinor}: only ${remaining} of ${locked.amountMinor} ${locked.currency} remains refundable`,
        );
      }

      // Restock already authorised against THIS ORDER by other refunds.
      // PENDING and SUCCESSFUL refunds count; FAILED refunds do not.
      const siblings = await tx.refund.findMany({
        where: {
          orderId: locked.orderId,
          status: { not: PaymentStatus.FAILED },
        },
        select: { restockLines: true },
      });

      const authorised = new Map<string, number>();

      for (const sibling of siblings) {
        for (const line of this.readRestockLines(sibling.restockLines)) {
          authorised.set(
            line.variantId,
            (authorised.get(line.variantId) ?? 0) + line.quantity,
          );
        }
      }

      const restockLines = this.validateRestock(
        args.restock,
        locked.order.items,
        authorised,
      );

      // Persist locally before calling the external gateway.
      return tx.refund.create({
        data: {
          paymentId,
          orderId: locked.orderId,
          amountMinor,
          reason: args.reason ?? null,
          reference: this.newRefundReference(locked.order.orderNumber),
          createdBy: actor.id,
          restockLines: restockLines
            ? (restockLines as unknown as Prisma.InputJsonValue)
            : undefined,
        },
      });
    });

    await this.audit.record({
      action: 'refund.request',
      entityType: 'Order',
      entityId: refund.orderId,
      actorId: actor.id,
      actorEmail: actor.email,
      actorRole: actor.role,
      after: {
        refundId: refund.id,
        refundReference: refund.reference,
        amountMinor: refund.amountMinor,
        reason: refund.reason,
        restockLines: refund.restockLines,
      },
    });

    const payment = await this.prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: { reference: true, currency: true },
    });

    // Do not mark FAILED when this call throws. The gateway may have accepted
    // the refund even though the response was lost.
    const result = await this.gateway.refund({
      paymentReference: payment.reference,
      refundReference: refund.reference!,
      amountMinor: refund.amountMinor,
      currency: payment.currency,
      reason: refund.reason ?? undefined,
    });

    // A gateway that rejects the request outright still leaves the refund
    // PENDING, deliberately: RefundResult is never 'successful' because this
    // response is not trusted to settle anything, and the same reasoning says
    // it is not trusted to terminalise either. The reconciler asks the gateway
    // directly and resolves it within fifteen minutes.
    //
    // But it must not read like a healthy request. The caller gets a PENDING
    // row back and the controller's contract calls that "accepted", which this
    // one was not.
    if (result.status === 'failed') {
      this.logger.error(
        `Gateway REJECTED refund ${refund.reference} of ${refund.amountMinor} ${payment.currency} against ${payment.reference}. Left PENDING for the reconciler to terminalise — nothing has been returned to the customer.`,
      );
    } else {
      this.logger.log(
        `Requested refund ${refund.reference} of ${refund.amountMinor} ${payment.currency} against ${payment.reference} (gateway status ${result.status})`,
      );
    }

    return refund;
  }

  // ---------- restock validation ----------

  private validateRestock(
    lines: RestockLine[] | undefined,
    items: { variantId: string | null; quantity: number }[],
    authorised: Map<string, number>,
  ): RestockLine[] | null {
    if (!lines || lines.length === 0) {
      return null;
    }

    const ordered = new Map<string, number>();

    for (const item of items) {
      if (!item.variantId) continue;

      ordered.set(
        item.variantId,
        (ordered.get(item.variantId) ?? 0) + item.quantity,
      );
    }

    const seen = new Set<string>();

    for (const line of lines) {
      if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0) {
        throw new BadRequestException(
          `Restock quantity for ${line.variantId} must be a positive whole number`,
        );
      }

      if (seen.has(line.variantId)) {
        throw new BadRequestException(
          `Variant ${line.variantId} appears twice in the restock list`,
        );
      }

      seen.add(line.variantId);

      const max = ordered.get(line.variantId);

      if (max === undefined) {
        throw new BadRequestException(
          `Variant ${line.variantId} is not on this order`,
        );
      }

      const spoken = authorised.get(line.variantId) ?? 0;
      const allowance = max - spoken;

      if (line.quantity > allowance) {
        throw new BadRequestException(
          spoken > 0
            ? `Cannot restock ${line.quantity} of ${line.variantId}: ${max} were ordered and ${spoken} ${
                spoken === 1 ? 'is' : 'are'
              } already authorised by another refund on this order, leaving ${allowance}`
            : `Cannot restock ${line.quantity} of ${line.variantId}: only ${max} were ordered`,
        );
      }
    }

    return lines;
  }

  // ---------- references ----------

  private newRefundReference(orderNumber: string): string {
    const safeOrder = orderNumber
      .replace(/[^A-Za-z0-9_-]/g, '')
      .slice(0, 40);

    const suffix = randomUUID().replace(/-/g, '').slice(0, 12);

    return `RF-${safeOrder}-${suffix}`.slice(0, REFERENCE_MAX);
  }

  // ---------- webhook ----------

  async applyRefundEvent(parsed: ParsedWebhook): Promise<RefundOutcome> {
    const refund = await this.locate(parsed);

    if (!refund) {
      this.logger.error(
        `Refund event ${parsed.type} could not be matched to a refund (transaction ${parsed.reference ?? 'unknown'}, refund ${parsed.refundReference ?? 'unknown'})`,
      );

      return {
        kind: 'done',
        detail: 'unmatched refund event',
        settled: false,
        changed: false,
      };
    }

    if (parsed.type === 'refund.needs-attention') {
      // Lock the order first, then recheck the refund status. A late event
      // must not flag an order for a refund already resolved by another path.
      const flagged = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw(Prisma.sql`
          SELECT id FROM orders WHERE id = ${refund.orderId} FOR UPDATE
        `);

        const current = await tx.refund.findUnique({
          where: { id: refund.id },
          select: { status: true },
        });

        if (!current || current.status !== PaymentStatus.PENDING) {
          return false;
        }

        await this.orders.flagForReview(
          refund.orderId,
          'refund_needs_attention',
          tx,
        );

        return true;
      });

      if (!flagged) {
        this.logger.log(
          `Ignoring stale refund.needs-attention event for ${refund.reference}: refund is already resolved`,
        );

        return {
          kind: 'done',
          detail: 'refund already resolved',
          settled: false,
          changed: false,
        };
      }

      this.logger.error(
        `REFUND NEEDS ATTENTION: ${refund.reference} on order ${refund.order.orderNumber}. The gateway cannot complete it without intervention at its end.`,
      );

      return {
        kind: 'done',
        detail: 'flagged for attention',
        settled: false,
        changed: false,
      };
    }

    if (!refund.reference) {
      this.logger.error(
        `Refund ${refund.id} has no reference and cannot be verified`,
      );

      return {
        kind: 'done',
        detail: 'refund has no reference',
        settled: false,
        changed: false,
      };
    }

    const verified = await this.gateway.verifyRefund(refund.reference);

    if (verified.status === 'successful') {
      return this.settle(refund, verified);
    }

    if (verified.status === 'failed' || verified.status === 'unknown') {
      return this.terminalise(refund, verified);
    }

    if (parsed.type === 'refund.processed') {
      return {
        kind: 'retry',
        detail: `refund.processed for ${refund.reference} but verification still reports pending`,
      };
    }

    return {
      kind: 'done',
      detail: `acknowledged ${parsed.type}`,
      settled: false,
      changed: false,
    };
  }

  // ---------- locating ----------

  private async locate(parsed: ParsedWebhook): Promise<LocatedRefund | null> {
    const select = {
      id: true,
      reference: true,
      status: true,
      amountMinor: true,
      orderId: true,
      paymentId: true,
      restockLines: true,
      order: { select: { orderNumber: true, totalMinor: true } },
      payment: { select: { amountMinor: true, currency: true } },
    } as const;

    if (parsed.refundReference) {
      const direct = await this.prisma.refund.findUnique({
        where: { reference: parsed.refundReference },
        select,
      });

      if (direct) {
        return direct;
      }

      // Falls through rather than returning null. Paystack compares refund
      // references case-insensitively — verifyRefund() lowercases before
      // matching for exactly that reason — while this is a case-sensitive
      // equality in Postgres. A case-folded echo would otherwise be a silent
      // drop, left to the reconciler, which then shouts that the webhook path
      // failed when delivery was fine. The transaction reference below
      // identifies the payment however our reference came back.
      this.logger.warn(
        `No refund row matches reference ${parsed.refundReference}; falling back to transaction ${parsed.reference ?? 'unknown'}`,
      );
    }

    if (!parsed.reference) {
      return null;
    }

    const payment = await this.prisma.payment.findUnique({
      where: { reference: parsed.reference },
      select: { id: true },
    });

    if (!payment) {
      return null;
    }

    const candidates = await this.prisma.refund.findMany({
      where: {
        paymentId: payment.id,
        status: PaymentStatus.PENDING,
      },
      select,
      take: 2,
    });

    if (candidates.length === 1) {
      return candidates[0];
    }

    if (candidates.length > 1) {
      this.logger.error(
        `Refund event for transaction ${parsed.reference} carried no refund reference and ${candidates.length} refunds are pending — cannot tell which it settles`,
      );
    }

    return null;
  }

  // ---------- settling ----------

  private async settle(
    refund: LocatedRefund,
    verified: VerifiedRefund,
  ): Promise<RefundOutcome> {
    const processedAt = verified.processedAt ?? new Date();

    // Successful verification must contain the actual amount and currency.
    // Without both, we cannot safely calculate the refunded balance.
    if (
      verified.amountMinor === null ||
      !Number.isSafeInteger(verified.amountMinor) ||
      verified.amountMinor <= 0 ||
      !verified.currency
    ) {
      throw new Error(
        `Successful verification for refund ${refund.reference} is missing a valid amount or currency`,
      );
    }

    const divergent =
      verified.amountMinor !== refund.amountMinor ||
      verified.currency !== refund.payment.currency;

    const result = await this.prisma.$transaction(async (tx) => {
      // Serialise all settlement activity for this order.
      await tx.$queryRaw(Prisma.sql`
        SELECT id FROM orders WHERE id = ${refund.orderId} FOR UPDATE
      `);

      // Only one webhook/reconciler can move this refund out of PENDING.
      // Save the gateway-confirmed amount and currency in the same write.
      const taken = await tx.refund.updateMany({
        where: {
          id: refund.id,
          status: PaymentStatus.PENDING,
        },
        data: {
          status: PaymentStatus.SUCCESSFUL,
          processedAt,
          verifiedAmountMinor: verified.amountMinor,
          verifiedCurrency: verified.currency,
        },
      });

      if (taken.count !== 1) {
        return null;
      }

      // Get every successful payment belonging to this order.
      const successfulPayments = await tx.payment.findMany({
        where: {
          orderId: refund.orderId,
          status: PaymentStatus.SUCCESSFUL,
        },
        select: {
          id: true,
          amountMinor: true,
          currency: true,
        },
      });

      // Get every successful refund belonging to this order, including
      // the refund we just changed to SUCCESSFUL.
      const successfulRefunds = await tx.refund.findMany({
        where: {
          orderId: refund.orderId,
          status: PaymentStatus.SUCCESSFUL,
        },
        select: {
          paymentId: true,
          amountMinor: true,
          verifiedAmountMinor: true,
          verifiedCurrency: true,
          payment: {
            select: { currency: true },
          },
        },
      });

      // Track confirmed refunded amounts separately for each payment.
      // Never add amounts belonging to different currencies.
      const refundedByPayment = new Map<string, number>();

      for (const successfulRefund of successfulRefunds) {
        // Unreachable while refunds_successful_is_verified holds: settle() is
        // the only writer of SUCCESSFUL and it always writes both fields.
        // There are no older rows to cover either — the columns landed before
        // this table ever settled a refund. Kept so that dropping the
        // constraint degrades to the old behaviour instead of to arithmetic
        // on a null.
        const confirmedAmount =
          successfulRefund.verifiedAmountMinor ??
          successfulRefund.amountMinor;

        const confirmedCurrency =
          successfulRefund.verifiedCurrency ??
          successfulRefund.payment.currency;

        // A currency mismatch cannot safely count as a refund against the
        // original payment's currency.
        if (confirmedCurrency !== successfulRefund.payment.currency) {
          continue;
        }

        refundedByPayment.set(
          successfulRefund.paymentId,
          (refundedByPayment.get(successfulRefund.paymentId) ?? 0) +
            confirmedAmount,
        );
      }

      // The ORDER is fully refunded only when every successful payment
      // belonging to it has been fully refunded.
      const fullyRefunded =
        successfulPayments.length > 0 &&
        successfulPayments.every(
          (payment) =>
            (refundedByPayment.get(payment.id) ?? 0) >=
            payment.amountMinor,
        );

      // This is the total refunded against the current payment, not the
      // total across the entire order.
      const refundedTotal =
        refundedByPayment.get(refund.paymentId) ?? 0;

      // Only a full refund of all successful payments moves the order to
      // REFUNDED. Partial refunds leave its status alone.
      const order = fullyRefunded
        ? await this.orders.markRefunded(refund.orderId, processedAt, tx)
        : null;

      const lines = this.readRestockLines(refund.restockLines);
      let restocked = 0;
      const restockFailures: RestockLine[] = [];

      for (const line of lines) {
        const ok = await this.inventory.restock(
          line.variantId,
          line.quantity,
          tx,
        );

        if (ok) {
          restocked += line.quantity;
        } else {
          restockFailures.push(line);
        }
      }

      // Why the order did not move, when it should have. Already REFUNDED is
      // ordinary — the second payment of a double-paid order settling after
      // the first one closed it. Anything else means money has gone back on
      // an order no refund can close, PENDING being the live case: a
      // successful payment on an unsettled order, refunded before the order
      // was fixed.
      let unmovedStatus: OrderStatus | null = null;

      if (fullyRefunded && !order) {
        const current = await tx.order.findUnique({
          where: { id: refund.orderId },
          select: { status: true },
        });

        unmovedStatus = current?.status ?? null;
      }

      const stranded =
        unmovedStatus !== null && unmovedStatus !== OrderStatus.REFUNDED;

      // Flagged inside the transaction, like terminalise()'s flag.
      // flagForReview swallows its own errors either way, so this is not
      // about a throw: it closes the window where the process dies after the
      // refund commits and before the flag is written, which leaves a settled
      // refund with no incident on the queue and nobody looking for one.
      //
      // Last reason wins, so these run least serious first.
      if (divergent) {
        await this.orders.flagForReview(
          refund.orderId,
          'payment_amount_mismatch',
          tx,
        );
      }

      if (restockFailures.length > 0) {
        await this.orders.flagForReview(
          refund.orderId,
          'stock_commit_failed',
          tx,
        );
      }

      // Reuses refund_needs_attention, whose own comment says the gateway
      // raised it. Here it is our end, not theirs. The queue entry is right
      // and the label is loose — a dedicated reason is one line in
      // ReviewReason when orders.service.ts is next open.
      if (stranded) {
        await this.orders.flagForReview(
          refund.orderId,
          'refund_needs_attention',
          tx,
        );
      }

      return {
        refundedTotal,
        fullyRefunded,
        successfulPaymentCount: successfulPayments.length,
        orderMoved: order !== null,
        restocked,
        restockFailures,
        unmovedStatus,
        stranded,
      };
    });

    if (!result) {
      this.logger.log(
        `Refund ${refund.reference} was already resolved — duplicate delivery`,
      );

      return {
        kind: 'done',
        detail: 'already resolved',
        settled: false,
        changed: false,
      };
    }

    // Logged after the commit, flagged inside it. An error line describing a
    // transaction that then rolled back is worse than no error line.
    if (result.restockFailures.length > 0) {
      this.logger.error(
        `Refund ${refund.reference} settled but ${result.restockFailures.length} line(s) could not be restocked: ${result.restockFailures
          .map((line) => `${line.variantId} x${line.quantity}`)
          .join(', ')}. Physical stock needs checking.`,
      );
    }

    if (divergent) {
      this.logger.error(
        `Refund ${refund.reference} returned ${verified.amountMinor} ${verified.currency} but ${refund.amountMinor} ${refund.payment.currency} was requested`,
      );
    }

    if (result.stranded) {
      this.logger.error(
        `Refund ${refund.reference} returned the full amount of every successful payment on order ${refund.order.orderNumber}, but the order is ${result.unmovedStatus} and no refund can close that status. The money has gone back and the order still reads as unfinished.`,
      );
    }

    await this.audit.record({
      action: 'refund.settle',
      entityType: 'Order',
      entityId: refund.orderId,
      after: {
        refundId: refund.id,
        refundReference: refund.reference,
        requestedAmountMinor: refund.amountMinor,
        verifiedAmountMinor: verified.amountMinor,
        verifiedCurrency: verified.currency,
        refundedTotalMinor: result.refundedTotal,
        paymentAmountMinor: refund.payment.amountMinor,
        fullyRefunded: result.fullyRefunded,
        successfulPaymentCount: result.successfulPaymentCount,
        orderFullyRefunded: result.fullyRefunded,
        orderMovedToRefunded: result.orderMoved,
        orderStatusWhenUnmoved: result.unmovedStatus,
        unitsRestocked: result.restocked,
        restockFailures: result.restockFailures,
      },
    });

    this.logger.log(
      `Refund ${refund.reference} settled: ${verified.amountMinor} ${verified.currency} returned, ${result.refundedTotal} refunded against payment ${refund.paymentId}${
        result.orderMoved
          ? `, order ${refund.order.orderNumber} is now REFUNDED`
          : ''
      }${
        result.restocked > 0
          ? `, ${result.restocked} unit(s) restocked`
          : ''
      }`,
    );

    return {
      kind: 'done',
      detail: 'settled',
      settled: true,
      changed: true,
    };
  }

  // ---------- terminalising ----------

  private async terminalise(
    refund: LocatedRefund,
    verified: VerifiedRefund,
  ): Promise<RefundOutcome> {
    const applied = await this.prisma.$transaction(async (tx) => {
      // Keep the same lock order as settle(): order first, refund second.
      await tx.$queryRaw(Prisma.sql`
        SELECT id FROM orders WHERE id = ${refund.orderId} FOR UPDATE
      `);

      const { count } = await tx.refund.updateMany({
        where: {
          id: refund.id,
          status: PaymentStatus.PENDING,
        },
        data: {
          status: PaymentStatus.FAILED,
          processedAt: new Date(),
        },
      });

      if (count !== 1) {
        return false;
      }

      // The FAILED transition and its review flag must commit together.
      await this.orders.flagForReview(
        refund.orderId,
        'refund_failed',
        tx,
      );

      return true;
    });

    if (!applied) {
      this.logger.log(
        `Refund ${refund.reference} was already resolved — nothing to mark failed`,
      );

      return {
        kind: 'done',
        detail: 'already resolved',
        settled: false,
        changed: false,
      };
    }

    await this.audit.record({
      action: 'refund.fail',
      entityType: 'Order',
      entityId: refund.orderId,
      after: {
        refundId: refund.id,
        refundReference: refund.reference,
        amountMinor: refund.amountMinor,
        gatewayStatus: verified.status,
      },
    });

    this.logger.error(
      `REFUND ${verified.status.toUpperCase()}: ${refund.reference} for ${refund.amountMinor} on order ${refund.order.orderNumber}. The customer is still owed this money and nothing will retry it.`,
    );

    return {
      kind: 'done',
      detail: `refund ${verified.status}`,
      settled: false,
      changed: true,
    };
  }

  // ---------- reconciler ----------

  async reconcilePendingRefunds(
    olderThanMinutes = RECONCILE_AFTER_MINUTES,
    limit = RECONCILE_BATCH,
  ) {
    const startedAt = Date.now();
    const cutoff = new Date(startedAt - olderThanMinutes * 60_000);
    const deadline = startedAt + RECONCILE_BUDGET_MS;

    const candidates = await this.prisma.refund.findMany({
      where: {
        status: PaymentStatus.PENDING,
        reference: { not: null },
        createdAt: { lt: cutoff },
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: {
        id: true,
        reference: true,
        createdAt: true,
      },
    });

    if (candidates.length === 0) {
      return {
        scanned: 0,
        checked: 0,
        settled: 0,
        resolved: 0,
        pending: 0,
        unreachable: 0,
        malformed: 0,
        skipped: 0,
      };
    }

    let checked = 0;
    let settled = 0;
    let resolved = 0;
    let pending = 0;
    let unreachable = 0;
    let malformed = 0;
    let skipped = 0;

    for (const candidate of candidates) {
      if (
        Date.now() + GATEWAY_WORST_CASE_MS + RECONCILE_SAFETY_MS >
        deadline
      ) {
        this.logger.warn(
          `Refund reconcile stopped at its ${
            RECONCILE_BUDGET_MS / 1000
          }s budget after ${checked} of ${candidates.length}`,
        );
        break;
      }

      checked += 1;

      try {
        const refund = await this.prisma.refund.findUnique({
          where: { id: candidate.id },
          select: {
            id: true,
            reference: true,
            status: true,
            amountMinor: true,
            orderId: true,
            paymentId: true,
            restockLines: true,
            order: {
              select: {
                orderNumber: true,
                totalMinor: true,
              },
            },
            payment: {
              select: {
                amountMinor: true,
                currency: true,
              },
            },
          },
        });

        // The candidate list is only a snapshot. A webhook may have
        // resolved the refund since that list was read.
        if (
          !refund ||
          refund.status !== PaymentStatus.PENDING ||
          !refund.reference
        ) {
          skipped += 1;
          continue;
        }

        const verified = await this.gateway.verifyRefund(refund.reference);

        if (verified.status === 'successful') {
          const outcome = await this.settle(refund, verified);

          if (outcome.kind === 'done' && outcome.changed) {
            resolved += 1;

            if (outcome.settled) {
              settled += 1;

              this.logger.error(
                `RECONCILER SETTLED REFUND ${refund.reference}, requested ${candidate.createdAt.toISOString()} — the webhook path did not settle it. Check webhook delivery and processing for this provider.`,
              );
            }
          }

          continue;
        }

        if (
          verified.status === 'failed' ||
          verified.status === 'unknown'
        ) {
          const outcome = await this.terminalise(refund, verified);

          if (outcome.kind === 'done' && outcome.changed) {
            resolved += 1;
          }

          continue;
        }

        // Still working at the gateway. Leave it PENDING.
        pending += 1;
      } catch (error) {
        // ServiceUnavailableException is the gateway saying it could not tell
        // us anything — a network failure, or a response we could not read.
        // That is the only error here that means "ask again later", and warn
        // is the right level for it.
        //
        // Everything else is a data problem. settle() throws when a
        // SUCCESSFUL verification carries no usable amount or currency, which
        // is the gateway claiming it returned money it will not quantify.
        // Counting that as unreachable files it as a blip and hides it at the
        // quietest level that still prints.
        if (error instanceof ServiceUnavailableException) {
          unreachable += 1;

          this.logger.warn(
            `Could not reach the gateway about refund ${candidate.reference}: ${error.message}`,
          );
        } else {
          malformed += 1;

          this.logger.error(
            `Refund ${candidate.reference} could not be reconciled and is still PENDING: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }

    // A run that resolved nothing and could reach everything is the healthy
    // case and says nothing, same as every other sweep. skipped lives on the
    // returned object for the job result rather than in this line.
    if (resolved > 0 || unreachable > 0 || malformed > 0) {
      this.logger.log(
        `Refund reconcile: ${checked} checked, ${settled} settled, ${
          resolved - settled
        } terminalised, ${pending} still pending, ${unreachable} unreachable, ${malformed} unusable, ${skipped} already resolved elsewhere`,
      );
    }

    return {
      scanned: candidates.length,
      checked,
      settled,
      resolved,
      pending,
      unreachable,
      malformed,
      skipped,
    };
  }

  // ---------- detector ----------

  async findStuckRefunds(
    olderThanHours = STUCK_REFUND_HOURS,
    limit = DETECTOR_LIMIT,
  ) {
    const cutoff = new Date(Date.now() - olderThanHours * 3_600_000);

    return this.prisma.refund.findMany({
      where: {
        status: PaymentStatus.PENDING,
        createdAt: { lt: cutoff },
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: {
        id: true,
        reference: true,
        amountMinor: true,
        createdAt: true,
        createdBy: true,
        order: {
          select: {
            id: true,
            orderNumber: true,
            status: true,
          },
        },
      },
    });
  }

  // ---------- defensive JSON reader ----------

  private readRestockLines(
    value: Prisma.JsonValue | null,
  ): RestockLine[] {
    if (!Array.isArray(value)) {
      return [];
    }

    const lines: RestockLine[] = [];

    for (const entry of value) {
      if (
        !entry ||
        typeof entry !== 'object' ||
        Array.isArray(entry)
      ) {
        continue;
      }

      const record = entry as Record<string, unknown>;
      const variantId = record.variantId;
      const quantity = record.quantity;

      if (
        typeof variantId === 'string' &&
        variantId.length > 0 &&
        typeof quantity === 'number' &&
        Number.isSafeInteger(quantity) &&
        quantity > 0
      ) {
        lines.push({ variantId, quantity });
      }
    }

    if (lines.length !== value.length) {
      this.logger.error(
        `Refund restockLines contained ${
          value.length - lines.length
        } unreadable entr(ies), which were skipped`,
      );
    }

    return lines;
  }
}
