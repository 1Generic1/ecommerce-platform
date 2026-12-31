import { OrderStatus, Role, ShipmentStatus } from '@prisma/client';
import request from 'supertest';
import { truncateAll } from '../integration/harness';
import { seedPurchasable, TEST_ADDRESS } from '../integration/fixtures';
import { createE2EHarness, E2EHarness, TestUser } from './e2e-harness';

// The HTTP boundary for getting things out of the building.
//
// AdminFulfilmentController inverts the rule the payments controller follows,
// and that inversion is the reason this file exists. There the class default
// is ADMIN-and-STAFF and the money routes narrow to ADMIN; here the class
// default is the same but STAFF is meant to be able to pack and dispatch,
// while exactly one route — cancel — narrows to ADMIN.
//
// Two different mistakes would be invisible to all 40 integration tests. If
// the method-level @Roles(Role.ADMIN) on cancel failed open, every STAFF
// account could revert a shipped order and raise incidents. If the class-level
// decorator were wrong in the other direction, nobody in the warehouse could
// dispatch anything, and the first anyone would hear of it is a phone call.
describe('admin fulfilment routes', () => {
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

  // Set up through the services. Checkout, initiate and the charge webhook all
  // have their own coverage; routing them through supertest here would make a
  // failure in any of them look like a failure of a fulfilment route.
  async function paidOrder() {
    const fx = await seedPurchasable(h.prisma, { cartQuantity: 2 });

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

    const paid = await h.prisma.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(paid.status).toBe(OrderStatus.PAID);

    const items = await h.prisma.orderItem.findMany({
      where: { orderId: order.id },
    });

    return { fx, order, item: items[0] };
  }

  async function authed(role: Role) {
    const user: TestUser = await h.makeUser(role);
    const token = await h.tokenFor(user);

    return { user, token };
  }

  const api = () => request(h.app.getHttpServer());

  const packBody = (orderItemId: string, quantity = 1) => ({
    lines: [{ orderItemId, quantity }],
  });

  // ---------- who may pack and dispatch ----------

  it('rejects an unauthenticated request', async () => {
    const { order, item } = await paidOrder();

    await api()
      .post(`/api/admin/orders/${order.id}/shipments`)
      .send(packBody(item.id))
      .expect(401);

    expect(await h.prisma.shipment.count()).toBe(0);
  });

  it('rejects a customer', async () => {
    const { order, item } = await paidOrder();
    const { token } = await authed(Role.CUSTOMER);

    await api()
      .post(`/api/admin/orders/${order.id}/shipments`)
      .set('Authorization', `Bearer ${token}`)
      .send(packBody(item.id))
      .expect(403);

    expect(await h.prisma.shipment.count()).toBe(0);
  });

  it('lets STAFF pack a parcel and hand it to a carrier', async () => {
    const { order, item } = await paidOrder();
    const { token } = await authed(Role.STAFF);
    const auth = `Bearer ${token}`;

    const packed = await api()
      .post(`/api/admin/orders/${order.id}/shipments`)
      .set('Authorization', auth)
      .send({ ...packBody(item.id, 2), carrier: 'GIG Logistics' })
      .expect(201);

    expect(packed.body.status).toBe(ShipmentStatus.PENDING);
    expect(packed.body.shipmentNumber).toMatch(/^SH-\d{4}-\d{5}$/);

    // Packed is not shipped. A 201 here must not tell a customer their order
    // is on its way.
    expect(
      (await h.prisma.order.findUniqueOrThrow({ where: { id: order.id } }))
        .status,
    ).toBe(OrderStatus.PAID);

    await api()
      .post(`/api/admin/shipments/${packed.body.id}/ship`)
      .set('Authorization', auth)
      .send({ trackingNumber: 'GIG-123456' })
      .expect(201);

    expect(
      (await h.prisma.order.findUniqueOrThrow({ where: { id: order.id } }))
        .status,
    ).toBe(OrderStatus.SHIPPED);

    // Reading the queue and the remaining lines is staff work too.
    await api()
      .get(`/api/admin/orders/${order.id}/shipments`)
      .set('Authorization', auth)
      .expect(200);

    const remaining = await api()
      .get(`/api/admin/orders/${order.id}/unshipped`)
      .set('Authorization', auth)
      .expect(200);

    expect(remaining.body[0].remaining).toBe(0);
  });

  // ---------- the one route that narrows ----------

  it('rejects STAFF on cancel, who may dispatch but not unwind', async () => {
    const { order, item } = await paidOrder();
    const { token: staff } = await authed(Role.STAFF);
    const { token: admin } = await authed(Role.ADMIN);

    const packed = await api()
      .post(`/api/admin/orders/${order.id}/shipments`)
      .set('Authorization', `Bearer ${staff}`)
      .send(packBody(item.id, 2))
      .expect(201);

    await api()
      .post(`/api/admin/shipments/${packed.body.id}/ship`)
      .set('Authorization', `Bearer ${staff}`)
      .send({})
      .expect(201);

    // The assertion this file exists for. Cancelling a parcel in transit
    // releases its lines, drops the order back to PAID and raises an incident
    // — a decision about an order that has gone wrong, not a dispatch action.
    await api()
      .post(`/api/admin/shipments/${packed.body.id}/cancel`)
      .set('Authorization', `Bearer ${staff}`)
      .send({ reason: 'Lost by the courier' })
      .expect(403);

    // Nothing moved: the refusal happened in the guard, before the service.
    const untouched = await h.prisma.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(untouched.status).toBe(OrderStatus.SHIPPED);
    expect(untouched.needsReview).toBe(false);

    // And the same route with an ADMIN token goes through, which is what makes
    // the 403 above mean "wrong role" rather than "broken route".
    await api()
      .post(`/api/admin/shipments/${packed.body.id}/cancel`)
      .set('Authorization', `Bearer ${admin}`)
      .send({ reason: 'Lost by the courier' })
      .expect(201);

    const reverted = await h.prisma.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(reverted.status).toBe(OrderStatus.PAID);
    expect(reverted.reviewReason).toBe('shipment_cancelled');
  });

  // ---------- what the pipe refuses ----------

  it('refuses a parcel with no lines', async () => {
    const { order } = await paidOrder();
    const { token } = await authed(Role.STAFF);

    await api()
      .post(`/api/admin/orders/${order.id}/shipments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ lines: [] })
      .expect(400);

    expect(await h.prisma.shipment.count()).toBe(0);
  });

  it('refuses a line whose orderItemId is not a uuid', async () => {
    const { order } = await paidOrder();
    const { token } = await authed(Role.STAFF);

    await api()
      .post(`/api/admin/orders/${order.id}/shipments`)
      .set('Authorization', `Bearer ${token}`)
      .send(packBody('the-blue-one'))
      .expect(400);
  });

  it('refuses an unknown key inside a line', async () => {
    const { order, item } = await paidOrder();
    const { token } = await authed(Role.STAFF);

    await api()
      .post(`/api/admin/orders/${order.id}/shipments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ lines: [{ orderItemId: item.id, quantity: 1, gift: true }] })
      .expect(400);

    expect(await h.prisma.shipment.count()).toBe(0);
  });

  it('refuses an http tracking url', async () => {
    const { order, item } = await paidOrder();
    const { token } = await authed(Role.STAFF);

    // It ends up in an email and on a customer-facing page, so an http link
    // would be a downgrade somebody else chose for us.
    await api()
      .post(`/api/admin/orders/${order.id}/shipments`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        ...packBody(item.id),
        trackingUrl: 'http://track.example.com/abc',
      })
      .expect(400);
  });

  it('refuses a cancel with no reason', async () => {
    const { order, item } = await paidOrder();
    const { token } = await authed(Role.ADMIN);
    const auth = `Bearer ${token}`;

    const packed = await api()
      .post(`/api/admin/orders/${order.id}/shipments`)
      .set('Authorization', auth)
      .send(packBody(item.id, 2))
      .expect(201);

    // Required, unlike most notes fields: whoever opens the resulting incident
    // needs to know whether this was the courier or the picker.
    await api()
      .post(`/api/admin/shipments/${packed.body.id}/cancel`)
      .set('Authorization', auth)
      .send({})
      .expect(400);

    expect(
      (await h.prisma.shipment.findUniqueOrThrow({
        where: { id: packed.body.id },
      })).status,
    ).toBe(ShipmentStatus.PENDING);
  });

  it('refuses an order id that is not a uuid, after authorising the caller', async () => {
    const { token } = await authed(Role.STAFF);

    // 400, not 404: ParseUUIDPipe rejects it before the service is reached.
    await api()
      .post('/api/admin/orders/the-first-one/shipments')
      .set('Authorization', `Bearer ${token}`)
      .send({ lines: [] })
      .expect(400);

    // And 401 without a token, because guards run before pipes — an anonymous
    // caller never learns whether the id was even well formed.
    await api()
      .post('/api/admin/orders/the-first-one/shipments')
      .send({ lines: [] })
      .expect(401);
  });

  // ---------- the state machine over HTTP ----------

  it('refuses to pack an order nobody has paid for', async () => {
    const fx = await seedPurchasable(h.prisma);

    const order = await h.orders.checkout(
      { userId: fx.userId },
      { shippingAddress: TEST_ADDRESS as never },
    );

    const items = await h.prisma.orderItem.findMany({
      where: { orderId: order.id },
    });

    const { token } = await authed(Role.STAFF);

    await api()
      .post(`/api/admin/orders/${order.id}/shipments`)
      .set('Authorization', `Bearer ${token}`)
      .send(packBody(items[0].id))
      .expect(409);
  });

  it('moves a paid order to processing', async () => {
    const { order } = await paidOrder();
    const { token } = await authed(Role.STAFF);
    const auth = `Bearer ${token}`;

    const first = await api()
      .patch(`/api/admin/orders/${order.id}/processing`)
      .set('Authorization', auth)
      .expect(200);

    expect(first.body.status).toBe(OrderStatus.PROCESSING);

    // Guarded on PAID, so a second click is a 409 rather than a second
    // transition — and packing still works from PROCESSING.
    await api()
      .patch(`/api/admin/orders/${order.id}/processing`)
      .set('Authorization', auth)
      .expect(409);
  });
});
