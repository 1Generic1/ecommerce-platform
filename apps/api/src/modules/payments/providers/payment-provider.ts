import { PaymentProvider } from '@prisma/client';

export interface InitiatePaymentArgs {
  // Our reference, not the gateway's. Unique per Payment row, and the key
  // the webhook uses to find its way back to the order.
  reference: string;
  amountMinor: number;
  currency: string;
  email: string;
  callbackUrl?: string;
  metadata?: Record<string, unknown>;
}

export interface InitiatePaymentResult {
  authorizationUrl: string;
  raw: unknown;
}

// What the gateway says about one attempt.
//
// The four statuses are not a taxonomy of gateway vocabulary — they are the
// four different things a caller must DO, which is why there are exactly
// four:
//
//   successful  money moved. Settle, after the amount checks.
//   failed      definitively dead. Terminalise the attempt; nothing will
//               change if asked again.
//   pending     the gateway has a record and has not decided. Ask again
//               later; never terminalise, because the money may yet arrive.
//   unknown     the gateway has NO record of this reference at all. Also
//               terminal, but for the opposite reason to 'failed': there is
//               no transaction, so no money can have moved. This is what an
//               `initiate` that died between our Payment row and the
//               gateway's acknowledgement leaves behind.
//
// 'unknown' exists because 'pending' and a thrown exception were previously
// the only two ways to say "not settled", and the reconciler cannot tell a
// dead reference from an unreachable gateway if both arrive as exceptions. It
// would then either retry a reference that can never resolve, forever, or
// terminalise attempts during an outage.
export interface VerifiedPayment {
  reference: string;
  status: 'successful' | 'failed' | 'pending' | 'unknown';
  // Null ONLY when status is 'unknown'. There is no transaction to report an
  // amount for, and returning 0 would be a claim that the gateway collected
  // nothing — which reads identically to a genuine zero and would show up as
  // an amount mismatch. Null is the honest value for "no record".
  amountMinor: number | null;
  currency: string | null;
  paidAt: Date | null;
  raw: unknown;
}

export interface ParsedWebhook {
  // Stable across retries of the same event — the dedupe key for
  // WebhookEvent(provider, eventId).
  eventId: string;
  type: string;
  // The reference of the PAYMENT this event concerns, whatever kind of event
  // it is: the charge reference for a charge event, the original transaction's
  // reference for a refund event. One meaning across every event type is what
  // keeps webhook_events.reference worth querying.
  reference: string | null;
  // OUR refund reference, on refund events only. Null when the gateway did
  // not echo it back, which Paystack documents as possible — and the reason
  // every refund we request carries a reference we chose.
  refundReference?: string | null;
}

// ---------- refunds ----------

export interface RefundArgs {
  // The original transaction's reference — what the gateway knows the charge
  // by.
  paymentReference: string;
  // Our reference for this refund, always supplied. It is the only reliable
  // way to match a refund webhook back to one Refund row: the payload carries
  // no id of its own and its refund_reference can be null.
  //
  // Gateway constraints, worth honouring when minting one: 8 to 64 characters,
  // letters, digits, underscores and hyphens only, unique within the
  // integration, and compared case-INSENSITIVELY.
  refundReference: string;
  // Omit for a full refund. Never more than the original charge.
  amountMinor?: number;
  currency: string;
  // Kept on the gateway's own record, for whoever reads it there later.
  reason?: string;
}

export interface RefundResult {
  // Never 'successful'. A refund is queued at the gateway and settles later
  // over a webhook, so the best an accepted request can report is 'pending'.
  // Treating a 2xx here as money returned is the same mistake as treating a
  // charge webhook's body as proof of payment.
  status: 'pending' | 'failed';
  // The gateway's own id, when it returns one. Informational only — matching
  // is done on refundReference, which we control.
  gatewayRefundId: string | null;
  raw: unknown;
}

export interface VerifiedRefund {
  refundReference: string | null;
  // Same four-way split as VerifiedPayment and for the same reasons.
  // 'unknown' means the gateway has no refund under that reference.
  status: 'successful' | 'failed' | 'pending' | 'unknown';
  amountMinor: number | null;
  currency: string | null;
  processedAt: Date | null;
  raw: unknown;
}

// One implementation per gateway. Everything gateway-specific lives behind
// this: amount units, signature algorithm, payload shape, status vocabulary.
// Adding Flutterwave is a new file, not a change to the payments service.
export interface PaymentProviderClient {
  readonly provider: PaymentProvider;

  initiate(args: InitiatePaymentArgs): Promise<InitiatePaymentResult>;

  // Called after a webhook arrives, and by the gateway reconciler for
  // attempts no webhook ever reported. The webhook body is a claim; this is
  // the confirmation. Never mark an order paid on the webhook body alone.
  //
  // Contract for implementations: a gateway that cannot be reached, or
  // answers in a way that says nothing about the transaction, must THROW.
  // Only return a VerifiedPayment when the gateway actually answered the
  // question — 'unknown' included, which is an answer ("no such reference"),
  // not a failure to get one. Blurring those two is how a reconciler
  // terminalises real payments during an outage.
  verify(reference: string): Promise<VerifiedPayment>;

  // Asks the gateway to return money. Accepted, not settled: implementations
  // return 'pending' on success and the refund resolves over a webhook, so a
  // caller must write its Refund row BEFORE calling this — same discipline as
  // initiate(), and for the same reason. A request that succeeds while the
  // response is lost still produces a webhook for a refund that has to
  // already exist locally.
  refund(args: RefundArgs): Promise<RefundResult>;

  // Called when a refund webhook arrives, and by the refund reconciler for
  // refunds no webhook ever resolved. Same contract as verify(): throw when
  // the gateway said nothing about it, return 'unknown' when the gateway says
  // it has no such refund.
  verifyRefund(refundReference: string): Promise<VerifiedRefund>;

  // Over the raw bytes, never a re-serialized object.
  verifySignature(rawBody: Buffer, signature: string | undefined): boolean;

  parseWebhook(payload: Record<string, unknown>): ParsedWebhook | null;
}

export const PAYMENT_PROVIDER = Symbol('PAYMENT_PROVIDER');