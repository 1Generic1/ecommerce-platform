import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PaystackProvider } from './paystack.provider';

// Unit tests for response parsing, with fetch stubbed. No database, no Nest
// module, milliseconds to run.
//
// Every case here is a malformed or surprising gateway response that was
// argued about in review and never executed. The integration suite cannot
// reach any of them: the stub provider returns well-formed objects by
// construction, which is correct for testing payment logic and useless for
// testing what happens when Paystack answers badly.
//
// Two of these would have been real incidents. The missing-amount case used to
// default to 0, which drove applySuccessfulCharge into its mismatch branch and
// refused a genuine payment. The malformed-date case used to produce an
// Invalid Date, which Prisma rejects on write — making a good payment
// permanently unsettleable, identically on every retry.

function respond(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

// A body Paystack would return for a reference it has never seen. Observed
// live on 24 November 2026: a 400, not a 404.
const NOT_FOUND = {
  status: false,
  message: 'Transaction reference not found.',
  code: 'transaction_not_found',
};

const REF = 'EC-2026-00099-abcdef12';

describe('PaystackProvider', () => {
  let provider: PaystackProvider;
  let fetchMock: jest.Mock;

  beforeAll(() => {
    // The provider logs at error on most failure paths, which is correct in
    // production and noise here.
    Logger.overrideLogger(false);
  });

  beforeEach(() => {
    provider = new PaystackProvider({
      getOrThrow: () => 'sk_test_not_a_real_key',
    } as unknown as ConfigService);

    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  const ok = (data: unknown) =>
    fetchMock.mockResolvedValue(respond(200, { status: true, data }));

  // ---------- verify ----------

  describe('verify', () => {
    const good = {
      reference: REF,
      status: 'success',
      amount: 250_000,
      currency: 'NGN',
      paid_at: '2026-11-24T10:00:00.000Z',
    };

    it('reads a well-formed success', async () => {
      ok(good);

      const verified = await provider.verify(REF);

      expect(verified.status).toBe('successful');
      expect(verified.amountMinor).toBe(250_000);
      expect(verified.currency).toBe('NGN');
      expect(verified.paidAt?.toISOString()).toBe('2026-11-24T10:00:00.000Z');
    });

    it('refuses a success with no amount', async () => {
      ok({ ...good, amount: undefined });

      // Used to return amountMinor 0, which reads as a genuine collection of
      // nothing and refuses the payment as an amount mismatch.
      await expect(provider.verify(REF)).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('refuses a success with no currency', async () => {
      ok({ ...good, currency: undefined });

      await expect(provider.verify(REF)).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it.each([250_000.5, -250_000, 0, Number.MAX_VALUE])(
      'refuses a success whose amount is not money: %p',
      async (amount) => {
        ok({ ...good, amount });

        await expect(provider.verify(REF)).rejects.toThrow(
          ServiceUnavailableException,
        );
      },
    );

    it('refuses a success whose currency is whitespace', async () => {
      ok({ ...good, currency: '   ' });

      await expect(provider.verify(REF)).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it.each([undefined, '', '   '])(
      'refuses a response whose status is %p',
      async (status) => {
        ok({ ...good, status });

        await expect(provider.verify(REF)).rejects.toThrow(
          ServiceUnavailableException,
        );
      },
    );

    it('allows a failed verification to omit the amount', async () => {
      ok({ reference: REF, status: 'abandoned' });

      const verified = await provider.verify(REF);

      // Nothing reads these on a non-successful status, so null is honest
      // rather than fatal. Only the success path needs them.
      expect(verified.status).toBe('failed');
      expect(verified.amountMinor).toBeNull();
      expect(verified.currency).toBeNull();
    });

    it('maps an unfamiliar status to pending', async () => {
      ok({ reference: REF, status: 'ongoing' });

      expect((await provider.verify(REF)).status).toBe('pending');
    });

    it('returns null rather than an Invalid Date for a malformed paid_at', async () => {
      ok({ ...good, paid_at: 'not-a-date' });

      // new Date('not-a-date') does not throw. It yields an Invalid Date,
      // which survives `?? new Date()` in the service and is then rejected by
      // Prisma on write — on every retry.
      expect((await provider.verify(REF)).paidAt).toBeNull();
    });

    it('accepts an echoed reference differing only in case', async () => {
      ok({ ...good, reference: REF.toUpperCase() });

      await expect(provider.verify(REF)).resolves.toMatchObject({
        status: 'successful',
      });
    });

    it('refuses an answer about a different transaction', async () => {
      ok({ ...good, reference: 'EC-2026-00001-ffffffff' });

      await expect(provider.verify(REF)).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('refuses an empty echoed reference', async () => {
      ok({ ...good, reference: '' });

      // '' is falsy, so it skipped the mismatch check and was then returned
      // as the reference.
      await expect(provider.verify(REF)).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('tolerates an absent echoed reference', async () => {
      ok({ ...good, reference: undefined });

      await expect(provider.verify(REF)).resolves.toMatchObject({
        reference: REF,
        status: 'successful',
      });
    });

    it('reports a reference the gateway has never seen as unknown', async () => {
      fetchMock.mockResolvedValue(respond(400, NOT_FOUND));

      const verified = await provider.verify(REF);

      expect(verified.status).toBe('unknown');
      expect(verified.amountMinor).toBeNull();
      expect(verified.currency).toBeNull();
    });

    it('does NOT treat a bare 404 as unknown', async () => {
      fetchMock.mockResolvedValue(respond(404, null));

      // A status code cannot tell "this reference does not exist" from "this
      // endpoint does not exist". If the verify path is ever renamed, a
      // bare-404 rule would read every payment as unknown and let the
      // reconciler mark the whole PENDING population FAILED in one sweep.
      await expect(provider.verify(REF)).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('treats a 404 that carries not-found evidence as unknown', async () => {
      fetchMock.mockResolvedValue(respond(404, NOT_FOUND));

      // The body is what classifies it, so the status is free to be anything.
      expect((await provider.verify(REF)).status).toBe('unknown');
    });

    it.each([
      'Transaction reference not found.',
      'Transaction not found.',
    ])('classifies not-found from the message %p', async (message) => {
      fetchMock.mockResolvedValue(
        respond(400, { status: false, message, code: 'renamed_since' }),
      );

      // The prose fallback, which is what caught the real case before the code
      // name was known. Both phrasings have to work: requiring 'reference' as
      // well would reject the second, in exactly the scenario this exists for.
      expect((await provider.verify(REF)).status).toBe('unknown');
    });

    it('does NOT treat a 401 with an unreadable body as unknown', async () => {
      fetchMock.mockResolvedValue(respond(401, null));

      // The single most dangerous misclassification available: a rotated key
      // reading as "every pending payment is dead".
      await expect(provider.verify(REF)).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it.each([
      'Customer not found.',
      'Customer reference not found.',
      'Transactional record not found.',
    ])(
      'does not classify %p as this transaction',
      async (message) => {
        fetchMock.mockResolvedValue(
          respond(400, { status: false, message, code: 'customer_not_found' }),
        );

        // The second is why 'reference' alone is not enough to classify.
        await expect(provider.verify(REF)).rejects.toThrow(
          ServiceUnavailableException,
        );
      },
    );

    it('treats a 200 with an unreadable body as retryable', async () => {
      fetchMock.mockResolvedValue(respond(200, null));

      // json.status on null throws a TypeError, which no caller classifies.
      await expect(provider.verify(REF)).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('treats a network failure as retryable', async () => {
      fetchMock.mockRejectedValue(new Error('ECONNRESET'));

      await expect(provider.verify(REF)).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('does not report a missing secret key as a network failure', async () => {
      const broken = new PaystackProvider({
        getOrThrow: () => {
          throw new Error('PAYSTACK_SECRET_KEY is not defined');
        },
      } as unknown as ConfigService);

      // The key is read before the try, so a configuration error escapes as
      // itself. Inside the try it was caught by the network handler and
      // reported as "could not reach the payment provider" for a request that
      // was never sent — a misconfigured instance looking like an outage, and
      // counted as one by the reconciler.
      await expect(broken.verify(REF)).rejects.toThrow(
        'PAYSTACK_SECRET_KEY is not defined',
      );

      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  // ---------- initiate ----------

  describe('initiate', () => {
    const args = {
      reference: REF,
      amountMinor: 250_000,
      currency: 'NGN',
      email: 'buyer@example.invalid',
    };

    it('returns the checkout URL', async () => {
      ok({ authorization_url: 'https://checkout.paystack.com/abc123' });

      await expect(provider.initiate(args)).resolves.toMatchObject({
        authorizationUrl: 'https://checkout.paystack.com/abc123',
      });
    });

    it.each([undefined, '', '   '])(
      'refuses an authorization_url of %p',
      async (authorization_url) => {
        ok({ authorization_url });

        // An empty string used to pass the typeof check and be handed back as
        // the checkout URL: the browser navigates nowhere, the order sits
        // PENDING, and a reference is burned for a payment nobody can make.
        await expect(provider.initiate(args)).rejects.toThrow(
          ServiceUnavailableException,
        );
      },
    );

    it.each(['http://checkout.paystack.com/abc', 'not-a-url', '/relative'])(
      'refuses a checkout URL that is not absolute https: %p',
      async (authorization_url) => {
        ok({ authorization_url });

        await expect(provider.initiate(args)).rejects.toThrow(
          ServiceUnavailableException,
        );
      },
    );
  });

  // ---------- verifyRefund ----------

  describe('verifyRefund', () => {
    const RF = 'RF-EC-2026-00099-abcdef12';

    const processed = {
      reference: RF,
      status: 'processed',
      amount: 250_000,
      currency: 'NGN',
      updatedAt: '2026-11-24T11:00:00.000Z',
    };

    it('reads a processed refund from the list shape', async () => {
      ok([processed]);

      const verified = await provider.verifyRefund(RF);

      expect(verified.status).toBe('successful');
      expect(verified.amountMinor).toBe(250_000);
      expect(verified.processedAt?.toISOString()).toBe(
        '2026-11-24T11:00:00.000Z',
      );
    });

    it('refuses a non-array data value', async () => {
      ok(processed);

      // The lookup is a documented filtered list. A single object is a
      // contract change, not a shape to quietly accommodate.
      await expect(provider.verifyRefund(RF)).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('reports an empty list as unknown', async () => {
      ok([]);

      // The only shape that means "no such refund".
      expect((await provider.verifyRefund(RF)).status).toBe('unknown');
    });

    it('never classifies an error as a missing refund', async () => {
      fetchMock.mockResolvedValue(respond(400, NOT_FOUND));

      // Asymmetric with verify() on purpose. The definitive "no such refund"
      // is an empty list, so no error code is needed — and guessing at one
      // would let the reconciler mark a Refund row FAILED on an unconfirmed
      // contract, which invites paying the same money out twice.
      await expect(provider.verifyRefund(RF)).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('picks our refund out of a list of several', async () => {
      ok([
        { reference: 'RF-SOMEONE-ELSE', status: 'failed', amount: 1 },
        processed,
      ]);

      expect((await provider.verifyRefund(RF)).status).toBe('successful');
    });

    it('matches case-insensitively', async () => {
      ok([{ ...processed, reference: RF.toUpperCase() }]);

      // Paystack compares refund references case-insensitively, so a strict
      // === would read a real refund as nonexistent — and for a refund that
      // means marking it FAILED while the customer has the money.
      expect((await provider.verifyRefund(RF)).status).toBe('successful');
    });

    it('still trusts an exact match alongside a malformed neighbour', async () => {
      ok(['total garbage', processed]);

      // Refund references are unique, so an exact match IS our refund. A
      // mangled neighbour cannot also be it, and throwing away conclusive
      // evidence would leave the refund stuck forever.
      expect((await provider.verifyRefund(RF)).status).toBe('successful');
    });

    it('refuses the no-reference fallback when an entry was discarded', async () => {
      ok(['total garbage', { status: 'processed', amount: 250_000, currency: 'NGN' }]);

      // Here the discarded entry could have been ours, so the surviving row
      // cannot be assumed to be.
      await expect(provider.verifyRefund(RF)).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('accepts a lone record with no reference from a clean list', async () => {
      ok([{ status: 'processed', amount: 250_000, currency: 'NGN' }]);

      expect((await provider.verifyRefund(RF)).status).toBe('successful');
    });

    it.each([null, undefined])(
      'accepts a lone record whose reference is %p',
      async (reference) => {
        ok([{ reference, status: 'processed', amount: 250_000, currency: 'NGN' }]);

        expect((await provider.verifyRefund(RF)).status).toBe('successful');
      },
    );

    it('refuses a list that answers about other refunds only', async () => {
      ok([{ reference: 'RF-OTHER', status: 'processed', amount: 1, currency: 'NGN' }]);

      // NOT unknown: the gateway answered about something else, which is no
      // evidence either way. 'unknown' would terminalise this refund as
      // FAILED and invite paying the same money out twice.
      await expect(provider.verifyRefund(RF)).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it.each([undefined, '   '])(
      'refuses a record whose status is %p',
      async (status) => {
        ok([{ ...processed, status }]);

        await expect(provider.verifyRefund(RF)).rejects.toThrow(
          ServiceUnavailableException,
        );
      },
    );

    it('refuses a processed refund with no amount', async () => {
      ok([{ ...processed, amount: undefined }]);

      // Without the amount there is no way to notice the gateway returning a
      // different sum than we asked for.
      await expect(provider.verifyRefund(RF)).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('allows a pending refund to omit the amount', async () => {
      ok([{ reference: RF, status: 'pending' }]);

      const verified = await provider.verifyRefund(RF);

      expect(verified.status).toBe('pending');
      expect(verified.amountMinor).toBeNull();
      expect(verified.processedAt).toBeNull();
    });

    it('returns no processedAt for a malformed updatedAt', async () => {
      ok([{ ...processed, updatedAt: 'nonsense' }]);

      expect((await provider.verifyRefund(RF)).processedAt).toBeNull();
    });
  });

  // ---------- refund ----------

  describe('refund', () => {
    const args = {
      paymentReference: REF,
      refundReference: 'RF-EC-2026-00099-abcdef12',
      currency: 'NGN',
    };

    it('reports an accepted refund as pending, never successful', async () => {
      ok({ id: 55, reference: args.refundReference, status: 'pending' });

      const result = await provider.refund(args);

      // Paystack queues refunds. A 2xx means accepted, and treating it as
      // money returned is the same error as trusting a charge webhook's body.
      expect(result.status).toBe('pending');
      expect(result.gatewayRefundId).toBe('55');
    });

    it.each(['unexpected response', 42, null, ['a']])(
      'refuses a data field of %p',
      async (data) => {
        fetchMock.mockResolvedValue(respond(200, { status: true, data }));

        // Used to read as a pending refund, leaving the row for the
        // reconciler to tidy up after a malformed response nobody saw.
        await expect(provider.refund(args)).rejects.toThrow(
          ServiceUnavailableException,
        );
      },
    );
  });

  // ---------- parseWebhook ----------

  describe('parseWebhook', () => {
    it('keys a charge event on the transaction id', () => {
      const parsed = provider.parseWebhook({
        event: 'charge.success',
        data: { id: 6788907226, reference: REF },
      });

      expect(parsed).toEqual({
        eventId: '6788907226',
        type: 'charge.success',
        reference: REF,
      });
    });

    it('keys a refund event on our own refund reference', () => {
      const parsed = provider.parseWebhook({
        event: 'refund.processed',
        data: {
          transaction_reference: REF,
          refund_reference: 'RF-1',
          status: 'processed',
        },
      });

      // reference stays the PAYMENT's reference across every event type, so
      // webhook_events.reference keeps one meaning.
      expect(parsed).toEqual({
        eventId: 'refund.processed:RF-1',
        type: 'refund.processed',
        reference: REF,
        refundReference: 'RF-1',
      });
    });

    it('keeps the lifecycle stages of one refund distinct', () => {
      const of = (event: string) =>
        provider.parseWebhook({
          event,
          data: { transaction_reference: REF, refund_reference: 'RF-1' },
        })?.eventId;

      // Without the type in the key these collide, and the settlement gets
      // deduped away as a duplicate of the acknowledgement.
      expect(of('refund.pending')).not.toBe(of('refund.processed'));
    });

    it('prefers our refund reference over an undocumented id', () => {
      const parsed = provider.parseWebhook({
        event: 'refund.processed',
        data: {
          id: 12345,
          transaction_reference: REF,
          refund_reference: 'RF-1',
        },
      });

      // data.id is undocumented for refunds and is the TRANSACTION id in
      // charge payloads. Preferring it would make two partial refunds on one
      // payment share a key even when their references differ.
      expect(parsed?.eventId).toBe('refund.processed:RF-1');
    });

    it('treats a blank refund reference as absent', () => {
      const parsed = provider.parseWebhook({
        event: 'refund.processed',
        data: {
          id: 777,
          transaction_reference: REF,
          refund_reference: '   ',
        },
      });

      // A ?? chain does not skip '' or '   '. Left unnormalised, the blank is
      // chosen as the key and then rejected by the falsy guard, dropping the
      // event — and a blank written to webhook_events.reference is not NULL,
      // so the unmatched-reference detector would flag it for ever.
      expect(parsed?.eventId).toBe('refund.processed:777');
      expect(parsed?.refundReference).toBeNull();
    });

    it('falls back to the id, then the transaction reference', () => {
      expect(
        provider.parseWebhook({
          event: 'refund.failed',
          data: { id: 999, transaction_reference: REF, refund_reference: null },
        })?.eventId,
      ).toBe('refund.failed:999');

      expect(
        provider.parseWebhook({
          event: 'refund.failed',
          data: { transaction_reference: REF, refund_reference: null },
        })?.eventId,
      ).toBe(`refund.failed:${REF}`);
    });

    it('rejects payloads it cannot identify', () => {
      // No id on a charge event.
      expect(
        provider.parseWebhook({ event: 'charge.success', data: {} }),
      ).toBeNull();

      // Neither reference on a refund event.
      expect(
        provider.parseWebhook({ event: 'refund.processed', data: {} }),
      ).toBeNull();

      // No event name.
      expect(provider.parseWebhook({ data: { id: 1 } })).toBeNull();
    });

    it.each([['a string'], [['an', 'array']], [null], [42]])(
      'rejects a data field that is not an object: %p',
      (data) => {
        expect(
          provider.parseWebhook({ event: 'charge.success', data }),
        ).toBeNull();
      },
    );

    it.each([[{}], [[]], [true], [Number.NaN], [''], [1.5], [-1], [2 ** 60]])(
      'rejects an id that is not a usable identifier: %p',
      (id) => {
        // String({}) is "[object Object]" — a perfectly good non-empty string.
        // Accepted as a key, every charge event with an object id collapses
        // onto one row: the first settlement processed and every later one
        // discarded as its duplicate.
        expect(
          provider.parseWebhook({
            event: 'charge.success',
            data: { id, reference: REF },
          }),
        ).toBeNull();
      },
    );

    it('rejects an unusable id on a refund event too', () => {
      const parsed = provider.parseWebhook({
        event: 'refund.processed',
        data: {
          id: {},
          transaction_reference: REF,
          refund_reference: null,
        },
      });

      // Falls through to the transaction reference rather than keying on
      // "[object Object]".
      expect(parsed?.eventId).toBe(`refund.processed:${REF}`);
    });
  });

  // ---------- verifySignature ----------

  describe('verifySignature', () => {
    it('accepts a correct signature and rejects everything else', () => {
      const body = Buffer.from('{"event":"charge.success"}', 'utf8');

      const signature = require('node:crypto')
        .createHmac('sha512', 'sk_test_not_a_real_key')
        .update(body)
        .digest('hex');

      expect(provider.verifySignature(body, signature)).toBe(true);
      expect(provider.verifySignature(body, undefined)).toBe(false);
      expect(provider.verifySignature(body, 'short')).toBe(false);
      expect(
        provider.verifySignature(
          Buffer.from('{"event":"charge.failed"}', 'utf8'),
          signature,
        ),
      ).toBe(false);
    });
  });
});
