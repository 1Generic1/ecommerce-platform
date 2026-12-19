import { Injectable, Logger } from '@nestjs/common';
import { PaymentProvider } from '@prisma/client';
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  InitiatePaymentArgs,
  InitiatePaymentResult,
  ParsedWebhook,
  PaymentProviderClient,
  RefundArgs,
  RefundResult,
  VerifiedPayment,
  VerifiedRefund,
} from './payment-provider';

// The secret the stub signs and verifies with. Fixed, because a test that has
// to discover a secret in order to sign a payload is a test that will be
// skipped. Not read from config for the same reason.
const STUB_SECRET = 'stub-gateway-secret';

// A programmable gateway, for tests.
//
// Not a mock in the usual sense: it implements the real interface and runs the
// real signature algorithm (HMAC-SHA512 over raw bytes, constant-time
// compare), so the webhook path under test is the same code with the same
// cryptography. What it fakes is only the network.
//
// The point of it is the control surface. Every branch in
// applySuccessfulCharge turns on what verify() says, and against a live
// gateway most of those branches are unreachable — you cannot ask Paystack to
// report an amount different from the one it charged, or to be unavailable for
// one request. Here you can:
//
//   stub.willVerify(reference, { status: 'successful', amountMinor: 1 })
//   stub.willFailVerify(reference, new Error('gateway down'))
//
// It reports itself as PAYSTACK rather than a new enum value, deliberately: a
// STUB member would need a migration, and every row this writes would be
// shaped differently from the rows production writes, which is the opposite of
// what a test harness should do.
@Injectable()
export class StubPaymentProvider implements PaymentProviderClient {
  readonly provider = PaymentProvider.PAYSTACK;
  private readonly logger = new Logger(StubPaymentProvider.name);

  // reference -> what initiate was asked to charge.
  private readonly initiated = new Map<
    string,
    { amountMinor: number; currency: string; email: string }
  >();

  // reference -> what the next verify() should answer, or throw.
  private readonly verdicts = new Map<string, VerifiedPayment>();
  private readonly failures = new Map<string, Error>();

  // Set when initiate should blow up, to exercise the path where a Payment row
  // exists for a reference the gateway never saw.
  private initiateError: Error | null = null;

  // refundReference -> what refund() was asked to return.
  private readonly refunds = new Map<
    string,
    { paymentReference: string; amountMinor?: number; currency: string }
  >();

  private readonly refundVerdicts = new Map<string, VerifiedRefund>();
  private readonly refundFailures = new Map<string, Error>();
  private refundRequestError: Error | null = null;

  // ---------- control surface, for tests only ----------

  // Queue the answer verify() gives for a reference. Partial: anything not
  // specified is filled in from what initiate was told, so a test that only
  // cares about status says only that.
  willVerify(reference: string, verdict: Partial<VerifiedPayment>) {
    const asked = this.initiated.get(reference);

    this.verdicts.set(reference, {
      reference,
      status: verdict.status ?? 'successful',
      amountMinor:
        verdict.amountMinor !== undefined
          ? verdict.amountMinor
          : (asked?.amountMinor ?? 0),
      currency:
        verdict.currency !== undefined
          ? verdict.currency
          : (asked?.currency ?? 'NGN'),
      paidAt: verdict.paidAt ?? new Date(),
      raw: verdict.raw ?? { stub: true, reference },
    });

    this.failures.delete(reference);
  }

  // Make verify() throw for a reference — an outage, a timeout, a 500. The
  // reconciler must leave the attempt PENDING when this happens, and that is
  // not otherwise testable.
  willFailVerify(reference: string, error: Error) {
    this.failures.set(reference, error);
    this.verdicts.delete(reference);
  }

  willFailInitiate(error: Error | null) {
    this.initiateError = error;
  }

  // Queue the answer verifyRefund() gives. Partial, like willVerify.
  willProcessRefund(
    refundReference: string,
    verdict: Partial<VerifiedRefund> = {},
  ) {
    const asked = this.refunds.get(refundReference);

    this.refundVerdicts.set(refundReference, {
      refundReference,
      status: verdict.status ?? 'successful',
      amountMinor:
        verdict.amountMinor !== undefined
          ? verdict.amountMinor
          : (asked?.amountMinor ?? null),
      currency:
        verdict.currency !== undefined
          ? verdict.currency
          : (asked?.currency ?? 'NGN'),
      processedAt: verdict.processedAt ?? new Date(),
      raw: verdict.raw ?? { stub: true, refundReference },
    });

    this.refundFailures.delete(refundReference);
  }

  willFailVerifyRefund(refundReference: string, error: Error) {
    this.refundFailures.set(refundReference, error);
    this.refundVerdicts.delete(refundReference);
  }

  // Makes the refund REQUEST fail, which is the path where a Refund row exists
  // for a refund the gateway never accepted.
  willRejectRefundRequest(error: Error | null) {
    this.refundRequestError = error;
  }

  // A refund lifecycle event, shaped the way Paystack shapes them: no `id`,
  // `transaction_reference` and `refund_reference` instead of `reference`.
  // Deliberately omitting the id exercises the composed dedupe key, which is
  // the part of the real parsing most likely to be wrong.
  refundEvent(
    type:
      | 'refund.pending'
      | 'refund.processing'
      | 'refund.processed'
      | 'refund.failed'
      | 'refund.needs-attention',
    args: {
      transactionReference: string;
      refundReference?: string | null;
      amountMinor?: number;
    },
  ) {
    const asked = args.refundReference
      ? this.refunds.get(args.refundReference)
      : undefined;

    const body = JSON.stringify({
      event: type,
      data: {
        status: type.replace('refund.', ''),
        transaction_reference: args.transactionReference,
        refund_reference: args.refundReference ?? null,
        amount: args.amountMinor ?? asked?.amountMinor ?? 0,
        currency: asked?.currency ?? 'NGN',
      },
    });

    return { body, signature: this.sign(body) };
  }

  // The signature a real gateway would send for this body. Tests post the
  // exact bytes they sign, because signing a re-serialized object is the bug
  // the raw-body handling exists to prevent.
  sign(rawBody: Buffer | string): string {
    return createHmac('sha512', STUB_SECRET).update(rawBody).digest('hex');
  }

  // A charge.success body for a reference, plus its signature. eventId must
  // vary between deliveries that are meant to be distinct, and repeat between
  // deliveries that are meant to be duplicates — that is the dedupe key.
  chargeSuccess(reference: string, eventId: string) {
    const asked = this.initiated.get(reference);

    const body = JSON.stringify({
      event: 'charge.success',
      data: {
        id: eventId,
        reference,
        amount: asked?.amountMinor ?? 0,
        currency: asked?.currency ?? 'NGN',
        status: 'success',
        paid_at: new Date().toISOString(),
      },
    });

    return { body, signature: this.sign(body) };
  }

  reset() {
    this.initiated.clear();
    this.verdicts.clear();
    this.failures.clear();
    this.initiateError = null;
    this.refunds.clear();
    this.refundVerdicts.clear();
    this.refundFailures.clear();
    this.refundRequestError = null;
  }

  // ---------- PaymentProviderClient ----------

  async initiate(args: InitiatePaymentArgs): Promise<InitiatePaymentResult> {
    if (this.initiateError) {
      throw this.initiateError;
    }

    this.initiated.set(args.reference, {
      amountMinor: args.amountMinor,
      currency: args.currency,
      email: args.email,
    });

    return {
      authorizationUrl: `https://stub.invalid/checkout/${args.reference}`,
      raw: { stub: true, reference: args.reference },
    };
  }

  async verify(reference: string): Promise<VerifiedPayment> {
    const failure = this.failures.get(reference);

    if (failure) {
      throw failure;
    }

    const queued = this.verdicts.get(reference);

    if (queued) {
      return queued;
    }

    // Nothing queued and nothing initiated: the gateway has no record. Same
    // answer the real provider gives for transaction_not_found, so the
    // reconciler's cleanup path is reachable without a dead reference lying
    // around in Paystack.
    if (!this.initiated.has(reference)) {
      return {
        reference,
        status: 'unknown',
        amountMinor: null,
        currency: null,
        paidAt: null,
        raw: { stub: true, code: 'transaction_not_found' },
      };
    }

    // Initiated but no verdict queued: nobody has paid yet.
    const asked = this.initiated.get(reference)!;

    return {
      reference,
      status: 'pending',
      amountMinor: asked.amountMinor,
      currency: asked.currency,
      paidAt: null,
      raw: { stub: true, status: 'pending' },
    };
  }

  async refund(args: RefundArgs): Promise<RefundResult> {
    if (this.refundRequestError) {
      throw this.refundRequestError;
    }

    this.refunds.set(args.refundReference, {
      paymentReference: args.paymentReference,
      amountMinor: args.amountMinor,
      currency: args.currency,
    });

    // Queued, never settled — the same thing the real gateway says, so a
    // caller that mistakes acceptance for completion fails here too.
    return {
      status: 'pending',
      gatewayRefundId: `stub-refund-${args.refundReference}`,
      raw: { stub: true, refundReference: args.refundReference },
    };
  }

  async verifyRefund(refundReference: string): Promise<VerifiedRefund> {
    const failure = this.refundFailures.get(refundReference);

    if (failure) {
      throw failure;
    }

    const queued = this.refundVerdicts.get(refundReference);

    if (queued) {
      return queued;
    }

    if (!this.refunds.has(refundReference)) {
      return {
        refundReference,
        status: 'unknown',
        amountMinor: null,
        currency: null,
        processedAt: null,
        raw: { stub: true, reason: 'no such refund' },
      };
    }

    const asked = this.refunds.get(refundReference)!;

    return {
      refundReference,
      status: 'pending',
      amountMinor: asked.amountMinor ?? null,
      currency: asked.currency,
      processedAt: null,
      raw: { stub: true, status: 'pending' },
    };
  }

  verifySignature(rawBody: Buffer, signature: string | undefined): boolean {
    if (!signature) return false;

    const expected = createHmac('sha512', STUB_SECRET)
      .update(rawBody)
      .digest('hex');

    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(signature, 'utf8');

    return a.length === b.length && timingSafeEqual(a, b);
  }

  // Mirrors PaystackProvider.parseWebhook, including the composed refund key.
  // A stub that parsed more forgivingly than the real provider would hide
  // exactly the bugs these tests exist to find.
  parseWebhook(payload: Record<string, unknown>): ParsedWebhook | null {
    const type = typeof payload.event === 'string' ? payload.event : null;
    const data = payload.data as Record<string, unknown> | undefined;

    if (!type || !data) {
      return null;
    }

    if (type.startsWith('refund.')) {
      const refundReference =
        typeof data.refund_reference === 'string'
          ? data.refund_reference
          : null;

      const transactionReference =
        typeof data.transaction_reference === 'string'
          ? data.transaction_reference
          : null;

      const id =
        data.id !== undefined && data.id !== null ? String(data.id) : null;

      // refund_reference FIRST, matching PaystackProvider exactly. data.id is
      // undocumented on refund payloads and in charge payloads it is the
      // TRANSACTION's id, so preferring it would give two different partial
      // refunds on one payment the same dedupe key. The order was inverted
      // here, which went unnoticed only because refundEvent() never sets an
      // id — so the stub agreed with production by accident, and the first
      // test to send one would have passed against a key production does not
      // compute.
      const key = refundReference ?? id ?? transactionReference;

      if (!key) {
        return null;
      }

      return {
        eventId: `${type}:${key}`,
        type,
        reference: transactionReference,
        refundReference,
      };
    }

    const id = data.id;

    if (id === undefined || id === null) {
      return null;
    }

    return {
      eventId: String(id),
      type,
      reference: typeof data.reference === 'string' ? data.reference : null,
    };
  }
}