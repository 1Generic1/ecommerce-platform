import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../src/prisma/prisma.service';

// A one-off delivery address, the same shape that a real checkout sent
// successfully against the live gateway. checkout() is called directly here,
// so the ValidationPipe never runs and this is a plain object rather than a
// validated DTO.
export const TEST_ADDRESS = {
  fullName: 'Test Buyer',
  phone: '08012345678',
  line1: '1 Test Street',
  city: 'Lagos',
  state: 'Lagos',
  country: 'NG',
};

export interface Purchasable {
  userId: string;
  email: string;
  productId: string;
  variantId: string;
  cartId: string;
  cartItemId: string;
  priceMinor: number;
  quantity: number;
}

// Everything needed for one checkout: a category, an active product, an active
// variant with stock, a user, and a cart holding one line.
//
// Built through Prisma rather than through the services on purpose. The
// services under test are payments and orders; routing fixture setup through
// CartService would mean a failure in cart code shows up as a failure in a
// payment test, which is the kind of misattribution that makes a suite
// annoying to trust.
//
// Every unique column gets a random suffix so repeated calls inside one test
// do not collide on sku, slug or email.
export async function seedPurchasable(
  prisma: PrismaService,
  opts: { quantity?: number; priceMinor?: number; cartQuantity?: number } = {},
): Promise<Purchasable> {
  const quantity = opts.quantity ?? 10;
  const priceMinor = opts.priceMinor ?? 250_000;
  const cartQuantity = opts.cartQuantity ?? 1;
  const suffix = randomUUID().slice(0, 8);

  const product = await prisma.product.create({
    data: {
      name: `Test Product ${suffix}`,
      slug: `test-product-${suffix}`,
      isActive: true,
      category: {
        create: {
          name: `Test Category ${suffix}`,
          slug: `test-category-${suffix}`,
        },
      },
      variants: {
        create: {
          sku: `TEST-${suffix}`,
          name: 'Default',
          priceMinor,
          isActive: true,
          inventory: {
            create: {
              quantity,
              reserved: 0,
              // Set explicitly, and it must be. The column defaults to 0, but
              // the database carries CHECK (available = quantity - reserved),
              // so letting it default with quantity > 0 is rejected outright.
              // Prisma does not derive it — the application is responsible for
              // keeping the three in step, and the constraint is what makes
              // failing to do so impossible rather than merely discouraged.
              available: quantity,
            },
          },
        },
      },
    },
    include: { variants: true },
  });

  const variant = product.variants[0];

  const user = await prisma.user.create({
    data: {
      email: `test-${suffix}@example.invalid`,
      // Never hashed or compared — no test authenticates. A value that is
      // obviously not a bcrypt hash is better than one that looks real.
      passwordHash: `not-a-hash-${suffix}`,
    },
  });

  const cart = await prisma.cart.create({
    data: {
      userId: user.id,
      items: {
        create: {
          variantId: variant.id,
          quantity: cartQuantity,
        },
      },
    },
    include: { items: true },
  });

  return {
    userId: user.id,
    email: user.email,
    productId: product.id,
    variantId: variant.id,
    cartId: cart.id,
    cartItemId: cart.items[0].id,
    priceMinor,
    quantity,
  };
}

// Adds a SECOND purchasable line to an existing cart: its own category,
// product, variant and inventory row, so the resulting order has two lines
// that can go in different parcels.
//
// Separate from seedPurchasable rather than an option on it, because every
// existing spec depends on that fixture producing exactly one line and a
// `lines` option would quietly change what they are testing.
export async function addCartLine(
  prisma: PrismaService,
  cartId: string,
  opts: { quantity?: number; priceMinor?: number; cartQuantity?: number } = {},
): Promise<{ productId: string; variantId: string; cartItemId: string; quantity: number; priceMinor: number }> {
  const quantity = opts.quantity ?? 10;
  const priceMinor = opts.priceMinor ?? 150_000;
  const cartQuantity = opts.cartQuantity ?? 1;
  const suffix = randomUUID().slice(0, 8);

  const product = await prisma.product.create({
    data: {
      name: `Second Product ${suffix}`,
      slug: `second-product-${suffix}`,
      isActive: true,
      category: {
        create: {
          name: `Second Category ${suffix}`,
          slug: `second-category-${suffix}`,
        },
      },
      variants: {
        create: {
          sku: `SECOND-${suffix}`,
          name: 'Default',
          priceMinor,
          isActive: true,
          inventory: {
            create: { quantity, reserved: 0, available: quantity },
          },
        },
      },
    },
    include: { variants: true },
  });

  const variant = product.variants[0];

  const item = await prisma.cartItem.create({
    data: { cartId, variantId: variant.id, quantity: cartQuantity },
  });

  return {
    productId: product.id,
    variantId: variant.id,
    cartItemId: item.id,
    quantity,
    priceMinor,
  };
}

// Moves a parcel's shippedAt into the past, for findStalledShipments'
// threshold (STALLED_SHIPMENT_DAYS, 14). Same reasoning as agePayment: an
// age-based selection cannot be tested by waiting, and this one would mean
// waiting a fortnight.
export async function ageShipment(
  prisma: PrismaService,
  shipmentId: string,
  days = 20,
): Promise<void> {
  await prisma.shipment.updateMany({
    where: { id: shipmentId },
    data: { shippedAt: new Date(Date.now() - days * 86_400_000) },
  });
}

// Moves a payment's createdAt into the past so the gateway reconciler's
// age cutoff (RECONCILE_AFTER_MINUTES) considers it.
//
// Rewriting a timestamp is the only way to test an age-based selection without
// a fake clock or a sleep. A sleep of ten minutes is not a test anyone runs
// twice.
export async function agePayment(
  prisma: PrismaService,
  reference: string,
  minutes = 20,
): Promise<void> {
  await prisma.payment.updateMany({
    where: { reference },
    data: { createdAt: new Date(Date.now() - minutes * 60_000) },
  });
}

// Moves a refund's createdAt into the past, for the refund reconciler's age
// cutoff (RECONCILE_AFTER_MINUTES, 15) and for findStuckRefunds' own threshold
// (STUCK_REFUND_HOURS, 24). Same reasoning as agePayment: an age-based
// selection cannot be tested by waiting.
//
// Keyed by reference rather than id because that is what the caller has — the
// refund row is created inside requestRefund and its reference is the handle
// everything else uses.
export async function ageRefund(
  prisma: PrismaService,
  reference: string,
  minutes = 20,
): Promise<void> {
  await prisma.refund.updateMany({
    where: { reference },
    data: { createdAt: new Date(Date.now() - minutes * 60_000) },
  });
}

// Makes an order's stock hold look lapsed, so expireStaleReservations() will
// act on it without waiting out RESERVATION_MINUTES.
export async function expireHold(
  prisma: PrismaService,
  orderId: string,
): Promise<void> {
  await prisma.order.update({
    where: { id: orderId },
    data: { reservationExpiresAt: new Date(Date.now() - 60_000) },
  });
}