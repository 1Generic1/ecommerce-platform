import { PaymentStatus, Role } from '@prisma/client';
import request from 'supertest';
import { truncateAll } from '../integration/harness';
import { seedPurchasable, TEST_ADDRESS } from '../integration/fixtures';
import { createE2EHarness, E2EHarness, TestUser } from './e2e-harness';

// The HTTP boundary for issuing money back.
//
// Everything below this line was already covered by refunds.int-spec.ts. What
// was not covered by anything, anywhere, is the twenty characters that decide
// who may call it:
//
//   @Post('payments/:id/refund')
//   @Roles(Role.ADMIN)
//
// The class carries @Roles(ADMIN, STAFF). That method narrows it to ADMIN
// alone, and the narrowing depends on RolesGuard asking the handler before the
// class via getAllAndOverride. If that lookup were the wrong way round — or if
// the decorator were simply missing — every STAFF account could return money
// to customers, and all 25 integration tests would still be green, because not
// one of them goes through a guard.
describe('POST /api/admin/payments/:id/refund', () => {
  let h: E2EHarness;

  beforeAll(async () => {
    h = await createE2EHarness();
  });

  afterAll(async () => {
    await h?.close();
  });

  beforeEach(async () => {
    await truncateAll(h.prisma);
    h.gateway.reset();
  });

  // Set up through the services rather than over HTTP. Checkout, initiate and
  // the charge webhook each have their own integration coverage; routing them
  // through supertest here would make a failure in any of them look like a
  // failure of the refund route.
  async function paidPayment() {
    const fx = await seedPurchasable(h.prisma);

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

    const payment = await h.prisma.payment.findUniqueOrThrow({
      where: { reference: attempt.reference },
    });

    expect(payment.status).toBe(PaymentStatus.SUCCESSFUL);

    return { fx, order, payment };
  }

  const post = (paymentId: string) =>
    request(h.app.getHttpServer()).post(
      `/api/admin/payments/${paymentId}/refund`,
    );

  async function authed(role: Role) {
    const user: TestUser = await h.makeUser(role);
    const token = await h.tokenFor(user);

    return { user, token };
  }

  // ---------- who may call it ----------

  it('rejects an unauthenticated request', async () => {
    const { payment } = await paidPayment();

    await post(payment.id).send({}).expect(401);

    expect(await h.prisma.refund.count()).toBe(0);
  });

  it('rejects a customer', async () => {
    const { payment } = await paidPayment();
    const { token } = await authed(Role.CUSTOMER);

    await post(payment.id)
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(403);

    expect(await h.prisma.refund.count()).toBe(0);
  });

  // The one this file exists for.
  it('rejects STAFF, who may read the queue but not move money', async () => {
    const { payment } = await paidPayment();
    const { token } = await authed(Role.STAFF);

    await post(payment.id)
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(403);

    expect(await h.prisma.refund.count()).toBe(0);

    // And the same token on the same controller succeeds, which is what makes
    // the 403 above meaningful. Without this, a broken token, a missing
    // strategy or a guard that denies everything would produce an identical
    // result and look like proof.
    await request(h.app.getHttpServer())
      .get('/api/admin/orders/needs-review')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
  });

  it('accepts ADMIN and records who authorised it', async () => {
    const { payment } = await paidPayment();
    const { user, token } = await authed(Role.ADMIN);

    const response = await post(payment.id)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Customer changed their mind' })
      .expect(201);

    // 201 means accepted, never returned. The gateway queues refunds and
    // confirms them later, so anything reading this response must not tell a
    // customer their money is back.
    expect(response.body.status).toBe(PaymentStatus.PENDING);
    expect(response.body.reference).toMatch(/^RF-/);
    expect(response.body.amountMinor).toBe(payment.amountMinor);

    const stored = await h.prisma.refund.findUniqueOrThrow({
      where: { id: response.body.id },
    });

    // The reason this needed an HTTP test rather than a unit one: createdBy
    // comes from @CurrentUser(), which is whatever JwtStrategy.validate()
    // returned. It reloads the row and returns the user, so this is a real id
    // — but if it ever returned the raw payload instead, createdBy would be
    // undefined and the audit trail would lose who authorised returning the
    // money, with nothing below this layer to notice.
    expect(stored.createdBy).toBe(user.id);
    expect(stored.reason).toBe('Customer changed their mind');
    expect(stored.restockLines).toBeNull();
  });

  // ---------- what the pipe refuses ----------

  it('refuses an unknown key inside a restock line', async () => {
    const { fx, payment } = await paidPayment();
    const { token } = await authed(Role.ADMIN);

    await post(payment.id)
      .set('Authorization', `Bearer ${token}`)
      .send({
        restock: [{ variantId: fx.variantId, quantity: 1, approved: true }],
      })
      .expect(400);

    expect(await h.prisma.refund.count()).toBe(0);
  });

  it('refuses a restock line whose variantId is not a uuid', async () => {
    const { payment } = await paidPayment();
    const { token } = await authed(Role.ADMIN);

    await post(payment.id)
      .set('Authorization', `Bearer ${token}`)
      .send({ restock: [{ variantId: 'the-blue-one', quantity: 1 }] })
      .expect(400);

    expect(await h.prisma.refund.count()).toBe(0);
  });

  it('refuses a fractional refund amount', async () => {
    const { payment } = await paidPayment();
    const { token } = await authed(Role.ADMIN);

    // Money is integer kobo everywhere in this codebase. @IsInt is what keeps
    // a fraction from reaching RefundsService, whose own Number.isSafeInteger
    // check is the second line of defence rather than the first.
    await post(payment.id)
      .set('Authorization', `Bearer ${token}`)
      .send({ amountMinor: 1500.5 })
      .expect(400);

    expect(await h.prisma.refund.count()).toBe(0);
  });

  it('refuses a payment id that is not a uuid, after authorising the caller', async () => {
    const { token } = await authed(Role.ADMIN);

    // 400, not 404: ParseUUIDPipe rejects it before the service is reached.
    await post('the-first-one')
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(400);

    // And the same malformed path without a token is 401, not 400 — guards run
    // before pipes, so an anonymous caller never learns whether the id was
    // even well formed.
    await post('the-first-one').send({}).expect(401);
  });
});
