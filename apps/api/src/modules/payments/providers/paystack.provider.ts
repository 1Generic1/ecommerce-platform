import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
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

const BASE_URL = 'https://api.paystack.co';

// A gateway that hangs must not hang checkout. Paystack's own timeout is
// longer than anything a customer will wait for.
const TIMEOUT_MS = 15_000;

// Paystack answered, and said no. Carries the HTTP status so a caller can
// tell the answers apart, which the old code could not: every non-OK response
// became one ServiceUnavailableException, identical to a network timeout.
//
// File-local on purpose. Nothing outside this provider should branch on
// Paystack's HTTP codes — that is exactly the gateway-specific knowledge this
// file exists to absorb. It is translated into the interface's vocabulary
// before it leaves.
class PaystackHttpError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly body: Record<string, unknown>,
  ) {
    super(`Paystack responded ${httpStatus}`);
    this.name = 'PaystackHttpError';
  }
}

@Injectable()
export class PaystackProvider implements PaymentProviderClient {
  readonly provider = PaymentProvider.PAYSTACK;
  private readonly logger = new Logger(PaystackProvider.name);

  constructor(private readonly config: ConfigService) {}

  // Read per call rather than cached in the constructor, so a dev instance
  // boots without a key and only fails when a payment is actually attempted.
  private get secretKey(): string {
    return this.config.getOrThrow<string>('PAYSTACK_SECRET_KEY');
  }

  async initiate(args: InitiatePaymentArgs): Promise<InitiatePaymentResult> {
    let json: Record<string, unknown>;

    try {
      // Paystack takes NGN in kobo, which is exactly our minor unit, so there
      // is no conversion here. A gateway whose minor unit differed would do
      // the conversion in its own provider and nowhere else.
      json = await this.request('POST', '/transaction/initialize', {
        email: args.email,
        amount: args.amountMinor,
        currency: args.currency,
        reference: args.reference,
        callback_url: args.callbackUrl,
        metadata: args.metadata,
      });
    } catch (error) {
      // Every rejection is the same thing to a caller starting a payment:
      // we could not get a checkout URL. The distinction verify() needs does
      // not exist here.
      if (error instanceof PaystackHttpError) {
        throw new ServiceUnavailableException(
          'The payment provider rejected the request.',
        );
      }
      throw error;
    }

    const data = this.asRecord(json.data);
    const url = this.asText(data?.authorization_url);

    // Non-empty, parseable, and https. An empty string passed the old typeof
    // check and was handed back as the checkout URL: the browser would
    // navigate nowhere, the order would sit PENDING, and a reference would
    // have been burned for a payment nobody could make.
    //
    // https specifically, not merely a valid URL. This is the page where a
    // customer types card details, and a plaintext one is not somewhere we
    // send anyone, whatever the gateway says.
    if (!url || !this.isHttpsUrl(url)) {
      this.logger.error(
        `Paystack returned no usable authorization_url for ${args.reference}: ${
          url ?? '(absent)'
        }`,
      );
      throw new ServiceUnavailableException(
        'Could not start the payment. Please try again.',
      );
    }

    return { authorizationUrl: url, raw: json };
  }

  async verify(reference: string): Promise<VerifiedPayment> {
    let json: Record<string, unknown>;

    try {
      json = await this.request(
        'GET',
        `/transaction/verify/${encodeURIComponent(reference)}`,
      );
    } catch (error) {
      if (error instanceof PaystackHttpError && this.isNoSuchRef(error)) {
        // An answer, not a failure. Paystack has no transaction under this
        // reference, which means initiate never completed — our Payment row
        // is written before the gateway call, deliberately, so this is the
        // residue of an initiate that died in flight.
        //
        // Returned rather than thrown so the reconciler can terminalise it.
        // Thrown, it is indistinguishable from an outage and becomes work
        // that repeats forever.
        //
        // Not logged here. request() has already recorded it at debug, and
        // the caller says something far more useful — it knows whether this
        // was a webhook or the reconciler, which decides both the wording and
        // whether anyone should care.
        return {
          reference,
          status: 'unknown',
          amountMinor: null,
          currency: null,
          paidAt: null,
          raw: error.body,
        };
      }

      // Anything else — an outage, a timeout, a bad key, a 500 — says nothing
      // about the transaction. Throwing is what keeps the reconciler from
      // terminalising live payments while Paystack is unwell. A 401 from a
      // rotated key must never read as "this payment is dead".
      throw error instanceof PaystackHttpError
        ? new ServiceUnavailableException(
            'The payment provider rejected the request.',
          )
        : error;
    }

    const data = this.asRecord(json.data);

    if (!data) {
      throw this.incomplete(
        `verify ${reference} returned no readable data object`,
      );
    }

    // Trimmed and length-checked, not merely typeof. '   ' is a truthy string
    // and would slip past the check below to be mapped as 'pending', which is
    // the one reading a missing status must never get.
    const rawStatus =
      typeof data.status === 'string' && data.status.trim().length > 0
        ? data.status.trim()
        : null;

    if (!rawStatus) {
      // A verification with no status is NOT a pending verification. Reading
      // it as 'pending' would park a settled payment indefinitely: the
      // webhook path returns 'retry', the reconciler keeps re-asking, and the
      // order's hold lapses underneath a customer who has already paid.
      throw this.incomplete(`verify ${reference} returned no status`);
    }

    // Paystack's vocabulary is wider than ours; anything not definitively
    // settled or dead is pending, so an ambiguous state never marks an order
    // paid.
    const status: VerifiedPayment['status'] =
      rawStatus === 'success'
        ? 'successful'
        : rawStatus === 'failed' ||
            rawStatus === 'abandoned' ||
            rawStatus === 'reversed'
          ? 'failed'
          : 'pending';

    // Belt and braces. This is a path parameter, not a filter, so there is no
    // list to pick wrongly from and nothing in the service reads this field
    // today — the payment is looked up by the reference we passed in. The
    // check exists so that an unvalidated field does not invite a future
    // caller to trust it. Case-insensitive, as elsewhere.
    const echoed = typeof data.reference === 'string' ? data.reference : null;

    // An ABSENT reference is fine — see above, nothing reads this field and the
    // endpoint took the reference as a path parameter. A present-but-empty one
    // is not the same fact: '' is falsy, so it would skip the mismatch check
    // below and then survive `echoed ?? reference` to be returned as the
    // reference itself.
    if (echoed !== null && echoed.trim().length === 0) {
      throw this.incomplete(`verify ${reference} returned an empty reference`);
    }

    if (echoed !== null && echoed.toLowerCase() !== reference.toLowerCase()) {
      this.logger.error(
        `Asked Paystack to verify ${reference} and it answered about ${echoed}`,
      );

      throw new ServiceUnavailableException(
        'The payment provider answered about a different transaction.',
      );
    }

    // Null rather than 0 and 'NGN' when absent. A missing amount is not proof
    // that nothing was collected, and a missing currency is not proof of
    // naira. Manufacturing either is worse than admitting we do not know:
    // amountMinor 0 against a 250000 charge takes applySuccessfulCharge
    // straight into its mismatch branch, which refuses a real payment, writes
    // verifiedAmountMinor 0 and raises an incident that reads like a gateway
    // discrepancy rather than our own parsing.
    const amountMinor = this.asMoney(data.amount);
    const currency = this.asText(data.currency);

    // On a successful charge those two fields ARE the decision, so an
    // incomplete answer must not reach it. On a failed or pending one nothing
    // reads them and null is the honest value.
    if (status === 'successful' && (amountMinor === null || currency === null)) {
      throw this.incomplete(
        `verify ${reference} reported success without an amount and currency`,
      );
    }

    return {
      reference: echoed ?? reference,
      status,
      amountMinor,
      currency,
      paidAt: this.asDate(data.paid_at),
      raw: json,
    };
  }

  // ---------- refunds ----------

  async refund(args: RefundArgs): Promise<RefundResult> {
    let json: Record<string, unknown>;

    try {
      json = await this.request('POST', '/refund', {
        // Paystack's `transaction` accepts either its own id or our
        // reference.
        transaction: args.paymentReference,
        // Dropped from the JSON when undefined, which is how Paystack is told
        // "refund it all".
        amount: args.amountMinor,
        reference: args.refundReference,
        // merchant_note, not customer_note: this is an internal reason and
        // nothing here has been written for a customer to read.
        merchant_note: args.reason,
      });
    } catch (error) {
      if (error instanceof PaystackHttpError) {
        throw new ServiceUnavailableException(
          'The payment provider rejected the refund request.',
        );
      }
      throw error;
    }

    const data = this.asRecord(json.data);

    if (!data) {
      // Conservative about money either way — nothing here could mark a refund
      // successful — but silence is the wrong kind of conservative. Without
      // this, `data: "something odd"` reads as a pending refund, the Refund
      // row sits PENDING, and the reconciler quietly cleans up after a
      // malformed response nobody was told about.
      throw this.incomplete(
        `refund request for ${args.refundReference} returned no readable data object`,
      );
    }

    const status = this.asText(data.status) ?? 'pending';

    return {
      // Paystack answers "Refund has been queued for processing" with
      // data.status 'pending'. A 2xx here means accepted, never returned, and
      // the caller must not treat it as settled.
      status: status === 'failed' ? 'failed' : 'pending',
      gatewayRefundId: this.asId(data.id),
      raw: json,
    };
  }

  async verifyRefund(refundReference: string): Promise<VerifiedRefund> {
    const unknown = (raw: unknown): VerifiedRefund => ({
      refundReference,
      status: 'unknown',
      amountMinor: null,
      currency: null,
      processedAt: null,
      raw,
    });

    let json: Record<string, unknown>;

    try {
      json = await this.request(
        'GET',
        `/refund?reference=${encodeURIComponent(refundReference)}`,
      );
    } catch (error) {
      // No not-found classification here, deliberately, and this is the one
      // asymmetry with verify() worth understanding.
      //
      // The documented refund lookup is a FILTERED LIST, so the definitive
      // "no such refund" is an empty data array — handled below, on the
      // success path. No error code is needed for it.
      //
      // Which means there is nothing to gain by guessing at a refund-specific
      // not-found code and a great deal to lose: 'unknown' lets the refund
      // reconciler mark a Refund row FAILED, and a refund wrongly marked
      // failed invites paying the same money out twice. An unconfirmed code is
      // not grounds for that. Any error here is retryable, and a refund that
      // keeps erroring surfaces as stuck for a human — the right default for a
      // contract we have never observed.
      throw error instanceof PaystackHttpError
        ? new ServiceUnavailableException(
            'The payment provider rejected the request.',
          )
        : error;
    }

    // GET /refund is the LIST endpoint with a filter, so `data` must be an
    // array. POST /refund returns an object; this does not. An undocumented
    // alternative shape is not accommodated — if Paystack changes the
    // contract, the response surfaces as incomplete rather than being quietly
    // interpreted.
    const payload = json.data;

    // An ARRAY is required. This endpoint is a filtered list and is documented
    // to answer with one, so a single object is not a shape to accommodate —
    // it is a contract change, and absorbing it quietly is the same error as
    // the 404 rule that used to live in isNoSuchRefBody: being generous about
    // an unconfirmed contract in the direction that accepts things. Strict, a
    // change surfaces as a stuck refund for a human.
    if (!Array.isArray(payload)) {
      throw this.incomplete(
        `refund lookup for ${refundReference} returned a non-array data value`,
      );
    }

    // An EMPTY array is the only shape that means "no such refund", and it is
    // the only definitive no this method has. Everything else that yields no
    // usable record is a response we could not read, which is a different
    // fact — and the distinction decides money, because 'unknown' lets the
    // reconciler mark the Refund row FAILED.
    if (payload.length === 0) {
      return unknown(json);
    }

    const asArray = payload;

    const records = asArray
      .map((item) => this.asRecord(item))
      .filter((item): item is Record<string, unknown> => item !== null);

    // Whether anything in the list was unreadable. A junk entry alongside a
    // record that matches our reference is harmless — refund references are
    // unique, so an exact match IS our refund and a mangled neighbour cannot
    // also be it. It stops being harmless only for the no-reference fallback
    // below, where a discarded entry could have been the one we asked about.
    const dropped = records.length !== asArray.length;

    if (records.length === 0) {
      throw this.incomplete(
        `refund lookup for ${refundReference} returned no readable records`,
      );
    }

    // Pick the record that IS the refund we asked about, rather than whichever
    // the list happened to return first. A filter that is looser than
    // expected, or silently ignored, would otherwise hand us a different
    // refund's outcome and we would apply it to this one.
    //
    // Compared case-INSENSITIVELY, because that is how Paystack compares
    // refund references. The reference it echoes can differ in case from the
    // one we sent, and a strict === would then read a real refund as
    // nonexistent — which for a refund means marking it FAILED when the
    // customer already has the money.
    const wanted = refundReference.toLowerCase();

    const record =
      records.find(
        (item) =>
          typeof item.reference === 'string' &&
          item.reference.toLowerCase() === wanted,
      ) ??
      // One record carrying no reference at all: the filtered query returned a
      // single row and did not echo the key back. Accepted, because there is
      // nothing else it could be about — but only from a CLEAN list. If an
      // entry was unreadable, the row we kept is not necessarily the one we
      // asked for, and that is the one case where a mangled neighbour matters.
      //
      // null as well as undefined: Paystack returning reference: null is the
      // same fact as omitting it, and the comment above should not describe a
      // narrower check than the code performs.
      (!dropped &&
      records.length === 1 &&
      (records[0].reference === undefined || records[0].reference === null)
        ? records[0]
        : undefined);

    if (!record) {
      // Records came back and none of them is ours.
      //
      // NOT 'unknown'. The gateway answered about something else, which is no
      // evidence either way about our refund, and for a refund 'unknown' is
      // not a safe default: it terminalises the Refund row as FAILED, and a
      // refund wrongly marked failed invites paying the same money out twice.
      // A payment is the opposite — 'unknown' there means no money moved.
      //
      // Throwing retries instead, and a persistent oddity surfaces as a stuck
      // refund for a human rather than as a silent wrong answer. Never
      // terminalise on an ambiguous answer, same rule as the payment
      // reconciler.
      this.logger.error(
        `Paystack returned ${records.length} refund record(s) for reference ${refundReference}, none matching it`,
      );

      throw new ServiceUnavailableException(
        'The payment provider returned no record for this refund reference.',
      );
    }

    const raw =
      typeof record.status === 'string' && record.status.trim().length > 0
        ? record.status.trim()
        : null;

    if (!raw) {
      // A refund record with no status is not a pending refund. Same argument
      // as verify(): reading silence as 'pending' leaves the reconciler
      // asking forever about a refund that may well have completed.
      throw this.incomplete(
        `refund lookup for ${refundReference} returned a record with no status`,
      );
    }

    const status: VerifiedRefund['status'] =
      raw === 'processed'
        ? 'successful'
        : raw === 'failed'
          ? 'failed'
          : 'pending';

    const amountMinor = this.asMoney(record.amount);
    const currency = this.asText(record.currency);

    // A refund reported as completed without an amount cannot be reconciled
    // against what we asked to refund, which is the only way to notice the
    // gateway returning a different sum than requested.
    if (status === 'successful' && (amountMinor === null || currency === null)) {
      throw this.incomplete(
        `refund ${refundReference} reported as processed without an amount and currency`,
      );
    }

    return {
      // Safe to take the gateway's spelling now: it was matched against ours
      // above, so this differs at most in case.
      refundReference:
        typeof record.reference === 'string'
          ? record.reference
          : refundReference,
      status,
      amountMinor,
      currency,
      // Paystack exposes no dedicated processed timestamp on a refund — the
      // record carries createdAt, updatedAt and expected_at. On a settled
      // refund updatedAt is the closest thing to when it completed, so it is
      // used as an approximation and only when the refund actually settled.
      // Our own Refund.processedAt records when WE applied it, which is the
      // timestamp anything internal should rely on.
      processedAt: status === 'successful' ? this.asDate(record.updatedAt) : null,
      raw: json,
    };
  }

  // Is this rejection "no transaction under that reference", as opposed to
  // any other kind of no?
  //
  // Observed shape, GET /transaction/verify, 24 November 2026 — note the 400,
  // NOT a 404:
  //
  //   {"status":false,
  //    "message":"Transaction reference not found.",
  //    "meta":{"nextStep":"Ensure that you're passing the reference of a
  //            transaction that exists on this integration"},
  //    "type":"validation_error",
  //    "code":"transaction_not_found"}
  //
  // So `code` is the primary check: machine-readable, and far more stable
  // than matching English prose. The prose fallback covers a body that
  // carries no code, or a code since renamed — it is no longer what the
  // correctness of this rests on, though it was briefly, and that was luck:
  // the first real not-found was a 400 whose code we did not yet know and
  // only the message caught it.
  //
  // HTTP STATUS IS NOT EVIDENCE HERE, and there is deliberately no 404
  // branch. A 404 can mean the endpoint does not exist rather than the
  // transaction, so a status-based rule would read every payment as missing
  // the moment a path changed. Never widen this to a status class at all: a
  // 401 from a rotated key would terminalise every pending payment at once.
  private isNoSuchRef(error: PaystackHttpError): boolean {
    return this.isNoSuchRefBody(error.body, error.httpStatus);
  }

  // httpStatus is accepted and deliberately NOT used. It stays in the
  // signature so a reader reaches this comment instead of adding the status
  // check back.
  private isNoSuchRefBody(
    body: Record<string, unknown>,
    httpStatus: number,
  ): boolean {
    void httpStatus;

    // EVIDENCE FROM THE BODY ONLY. There is deliberately no 404 branch here,
    // and removing it was a correction: a status code cannot distinguish
    // "this reference does not exist" from "this ENDPOINT does not exist". If
    // the verify path is ever renamed, or a proxy mangles it, every call 404s
    // — and a bare-404 rule would then read every payment as 'unknown' and let
    // the reconciler mark the whole PENDING population FAILED in one sweep.
    // That is the same catastrophe as reading a 401 from a rotated key as
    // not-found, which this file already refuses to do.
    //
    // Nothing is lost by dropping it. The confirmed not-found is a 400 with
    // code transaction_not_found, observed live on 24 November, so the body
    // carries the evidence whenever the resource really is missing — 404 or
    // not.
    //
    // An explicit code list, not a *_not_found suffix match, for the same
    // reason: this predicate decides whether to terminalise money, so it
    // recognises only the resources we ask about.
    //
    // TRANSACTIONS ONLY, and only the confirmed code. A refund-specific code
    // used to sit beside this one and it has been removed: it was a guess at a
    // name, and a guess is not grounds for letting a reconciler mark a Refund
    // row FAILED. verifyRefund needs no code anyway — its definitive answer is
    // an empty list.
    if (body.code === 'transaction_not_found') {
      return true;
    }

    // The prose fallback, kept because it is the thing that actually worked:
    // the first real not-found was a 400 whose code we did not yet know, and
    // only the message caught it.
    //
    // Scoped by naming the resource, not by "not found" alone.
    //
    // 'transaction' specifically, and neither of the obvious alternatives.
    // Accepting a mention of 'reference' as well would classify a "Customer
    // reference not found" — a message about another resource entirely.
    // Requiring BOTH words would reject a plain "Transaction not found.",
    // which is an entirely plausible phrasing, and this fallback exists for
    // exactly the case where the code was renamed and the prose is all we
    // have. Requiring 'transaction' alone accepts both of Paystack's likely
    // wordings and nothing about another resource.
    const message = body.message;

    if (body.status !== false || typeof message !== 'string') {
      return false;
    }

    // Whole words. A substring test accepts "Transactional record not found",
    // and this predicate can terminalise a payment, so near-misses are not
    // close enough. \s+ because "not  found" is the same message.
    return /\bnot\s+found\b/i.test(message) && /\btransaction\b/i.test(message);
  }

  // HMAC-SHA512 of the raw body with the secret key, compared in constant
  // time so a mismatch cannot be found by timing the comparison.
  verifySignature(rawBody: Buffer, signature: string | undefined): boolean {
    if (!signature) return false;

    const expected = createHmac('sha512', this.secretKey)
      .update(rawBody)
      .digest('hex');

    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(signature, 'utf8');

    // timingSafeEqual throws on length mismatch, so the lengths are checked
    // first — that comparison leaks nothing a wrong signature does not.
    return a.length === b.length && timingSafeEqual(a, b);
  }

  parseWebhook(payload: Record<string, unknown>): ParsedWebhook | null {
    const type = typeof payload.event === 'string' ? payload.event : null;
    // Checked, not asserted. A string or an array passes a truthiness test
    // and would then be read as though it had fields. It degrades safely
    // today — every field access comes back undefined and the method returns
    // null — but a cast that is not true is a trap for the next field added.
    const data = this.asRecord(payload.data);

    if (!type || !data) {
      return null;
    }

    // Refund payloads are shaped differently enough to need their own
    // parsing: no `reference`, no documented `id`, and two reference fields
    // instead of one.
    if (type.startsWith('refund.')) {
      return this.parseRefundWebhook(type, data);
    }

    const id = this.asId(data.id);

    if (!id) {
      return null;
    }

    return {
      // Paystack's transaction id is stable across retries of the same
      // event, which is what makes it usable as the dedupe key.
      eventId: id,
      type,
      reference: this.asText(data.reference),
    };
  }

  // Refund events: refund.pending, refund.processing, refund.processed,
  // refund.failed, refund.needs-attention.
  //
  // The dedupe key has to be composed. A refund payload carries
  // transaction_reference and refund_reference, and no id of its own that
  // Paystack documents — so there is no single field that is both present and
  // unique per event. The type is always part of the key, because the
  // lifecycle stages for ONE refund would otherwise collide: refund.pending
  // and refund.processed share every identifying field, and deduping them
  // together would throw away the settlement.
  //
  // Prefers our own refund_reference. transaction_reference is the fallback
  // and is ambiguous on its own — one payment can carry several partial
  // refunds — which the caller has to resolve rather than guess at.
  //
  // KNOWN COLLISION, and why it is tolerable. With neither an id nor a
  // refund_reference, two different refunds against the same payment produce
  // the same composed key for the same event type, so the second one is
  // deduped away as a duplicate and its webhook never gets processed.
  //
  // That costs a delay, not the refund. Nothing about refund settlement
  // depends on webhooks arriving: we minted the refund reference ourselves and
  // it is on the Refund row, so the refund reconciler can ask the gateway
  // about it directly. The deduped refund simply sits PENDING until the
  // reconciler resolves it, exactly as it would if the webhook had never been
  // sent — which is the case the reconciler was built for.
  //
  // It should also be rare: every refund we request carries a reference, so a
  // null refund_reference is the gateway's documented exception rather than
  // the norm.
  private parseRefundWebhook(
    type: string,
    data: Record<string, unknown>,
  ): ParsedWebhook | null {
    // Blank-safe. '' here would be chosen over the fallbacks by the ?? chain
    // and then rejected by the falsy guard, dropping the event entirely.
    const refundReference = this.asText(data.refund_reference);
    const transactionReference = this.asText(data.transaction_reference);

    // A fallback, NOT the preferred key.
    //
    // data.id is undocumented on refund payloads, so what it identifies is
    // unknown — and in charge payloads data.id is the TRANSACTION's id. If it
    // means the same here, preferring it would make two different partial
    // refunds on one payment share a key even when their refund_references
    // differ, which is worse than the collision it was meant to avoid.
    //
    // So our own refund_reference goes first. It is the one identifier whose
    // meaning we are certain of, because we minted it.
    const id = this.asId(data.id);

    const key = refundReference ?? id ?? transactionReference;

    if (!key) {
      // Nothing to identify it by. Signed, so genuinely from the gateway, but
      // unusable — the caller logs and acknowledges rather than retrying.
      return null;
    }

    return {
      eventId: `${type}:${key}`,
      type,
      reference: transactionReference,
      refundReference,
    };
  }

  // A response we could not read. Deliberately the same exception a network
  // failure raises, because the consequence is identical: the caller learns
  // nothing about the transaction, so nothing may be terminalised and the
  // work should be retried. An unreadable answer is not an answer.
  private incomplete(detail: string): ServiceUnavailableException {
    this.logger.error(`Incomplete response from Paystack: ${detail}`);

    return new ServiceUnavailableException(
      'The payment provider returned an incomplete response.',
    );
  }

  // A real Date, or null. new Date('garbage') does not throw — it yields an
  // Invalid Date, which is not null and therefore survives every `?? fallback`
  // in the service. It then reaches markPaid, Prisma rejects it, the
  // settlement transaction throws, and it throws identically on every retry:
  // one malformed timestamp would make a good payment permanently
  // unsettleable.
  private asDate(value: unknown): Date | null {
    if (typeof value !== 'string') {
      return null;
    }

    const date = new Date(value);

    return Number.isNaN(date.getTime()) ? null : date;
  }

  // A usable minor-unit amount, or null. Present is not the same as valid:
  // 250000.5 and -250000 are both numbers, and neither is an amount of money
  // in kobo. These values drive the settle-or-refuse decision, so a value that
  // cannot be money must read as absent rather than as itself.
  private asMoney(value: unknown): number | null {
    return typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value > 0
      ? value
      : null;
  }

  // A non-empty trimmed string, or null.
  //
  // Blank-safe reading matters more than it looks. A ?? chain does not skip an
  // empty string — only null and undefined do — so a blank refund_reference
  // would be chosen as the dedupe key ahead of the fallbacks after it, then
  // rejected by the falsy guard below it, dropping the whole event. And a
  // blank stored in webhook_events.reference is not NULL, so
  // findUnmatchedWebhookReferences would report it as an unmatched reference
  // for ever.
  //
  // Trimming matters for a currency too: a padded code would fail the
  // comparison against our own stored currency and raise an amount-mismatch
  // incident over whitespace.
  private asText(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0
      ? value.trim()
      : null;
  }

  // A usable identifier, or null. Only a string or a finite number counts.
  //
  // String(value) on anything else is the problem: an object becomes
  // "[object Object]", a perfectly good non-empty string, which would then
  // become a webhook dedupe key. For a charge event the key IS the id, so
  // every event carrying an object id would collapse onto one row — the first
  // settlement processed and every later one discarded as its duplicate.
  private asId(value: unknown): string | null {
    if (typeof value === 'number') {
      // Safe integer and non-negative. A fractional id is not an id, and an
      // unsafe one has already lost precision — two distinct events could
      // round to the same key.
      return Number.isSafeInteger(value) && value >= 0
        ? String(value)
        : null;
    }

    return this.asText(value);
  }

  // An absolute https URL, or not.
  private isHttpsUrl(value: string): boolean {
    try {
      return new URL(value).protocol === 'https:';
    } catch {
      return false;
    }
  }

  // A plain object, or null. Arrays and strings are not records, however
  // truthy they are.
  private asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  }

  // Throws one of exactly two things: ServiceUnavailableException when the
  // request never got an answer, or PaystackHttpError when Paystack answered
  // with a no. Callers translate the second into their own vocabulary —
  // that separation is the whole point, and collapsing both into one
  // exception is what made a dead reference look like an outage.
  private async request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> {
    // Read BEFORE the try, and that placement is the point. secretKey is a
    // getter over config.getOrThrow, so a missing PAYSTACK_SECRET_KEY throws
    // here — and inside the try it would be caught by the network handler
    // below and reported as "could not reach the payment provider", for a
    // request that was never sent. A misconfigured instance would look like a
    // gateway outage, and in the reconciler it would be counted as one. This
    // project has already lost an afternoon to a key problem presenting as
    // something else.
    const secretKey = this.secretKey;

    let response: Response;

    try {
      response = await fetch(`${BASE_URL}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${secretKey}`,
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      // Network failure or timeout. 503 rather than 500: the request was
      // fine, the dependency was not, and a retry may well work.
      this.logger.error(
        `Paystack ${method} ${path} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw new ServiceUnavailableException(
        'Could not reach the payment provider. Please try again.',
      );
    }

    // Validated, not asserted. A body of literal `null` parses fine and then
    // `json.status` throws a TypeError — which no caller classifies, so it
    // escapes as a raw crash rather than as this provider's retryable
    // failure.
    const parsed: unknown = await response.json().catch(() => null);
    const json = this.asRecord(parsed);

    if (!json) {
      // A non-ok response keeps its PaystackHttpError so the status survives
      // for the log and for any caller that needs it; only a 2xx with an
      // unreadable body is reported as incomplete.
      //
      // Note what this does NOT do. An empty body carries no evidence that a
      // reference is missing, so isNoSuchRefBody will not classify it and the
      // caller rethrows it as retryable. On purpose: a 404 with no body is as
      // likely to be a dead route as a dead reference.
      if (!response.ok) {
        this.logger.error(
          `Paystack ${method} ${path} returned ${response.status} with an unreadable body`,
        );

        throw new PaystackHttpError(response.status, {});
      }

      throw this.incomplete(
        `${method} ${path} answered ${response.status} with an unreadable body`,
      );
    }

    if (!response.ok || json.status === false) {
      // Path-scoped, because isNoSuchRefBody now answers about TRANSACTIONS
      // only. Without this, a refund lookup that happened to carry a
      // transaction-shaped message would be filed at debug as routine
      // cleanup. Log level only — both remain retryable.
      if (
        method === 'GET' &&
        path.startsWith('/transaction/verify/') &&
        this.isNoSuchRefBody(json, response.status)
      ) {
        // Expected, not a fault: the gateway reconciler exists to ask about
        // references that may never have reached the gateway at all. An ERROR
        // line on routine cleanup is how people are trained to skim ERROR
        // lines, so this one stays at debug and the caller reports it.
        // "reference" rather than "transaction" in the text: what the reader
        // needs from this line is that it is an EXPECTED missing reference,
        // not an outage and not a fault in our code.
        //
        // Reached only for the transaction verify path — see the condition
        // above — because isNoSuchRefBody classifies transactions only. A
        // refund lookup failure is retryable and gets the error line.
        this.logger.debug(
          `Paystack ${method} ${path}: reference not found`,
        );
      } else {
        this.logger.error(
          `Paystack ${method} ${path} returned ${response.status}: ${JSON.stringify(
            json,
          )}`,
        );
      }

      throw new PaystackHttpError(response.status, json);
    }

    return json;
  }
}