import { PaymentProvider } from '@prisma/client';
import { createHarness, Harness, truncateAll } from './harness';
import { StubPaymentProvider } from '../../src/modules/payments/providers/stub.provider';

// Stage one: does the harness work at all?
//
// Nothing here tests the payment logic. It tests the things that would
// otherwise make six real tests fail for reasons that look like bugs in the
// code under test: a module graph that will not compile, a stub that is not
// actually bound, a database that is unreachable or unmigrated, and a
// truncation that does not truncate.
//
// Worth keeping afterwards. When a module gains a dependency and the graph
// stops compiling, this fails on its own with a DI error naming the missing
// provider, instead of every spec in the suite failing at once.
describe('integration harness', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });

  afterAll(async () => {
    await h?.close();
  });

  it('points at a database whose name ends in _test', () => {
    const url = new URL(process.env.DATABASE_URL!);

    expect(url.pathname.replace(/^\//, '')).toMatch(/_test$/);
  });

  it('reaches the database and finds the schema applied', async () => {
    const rows = await h.prisma.$queryRaw<{ count: bigint }[]>`
      SELECT count(*) AS count
      FROM pg_tables
      WHERE schemaname = 'public' AND tablename = 'payments'
    `;

    expect(Number(rows[0].count)).toBe(1);
  });

  it('binds the stub gateway in place of Paystack', () => {
    expect(h.gateway).toBeInstanceOf(StubPaymentProvider);
    // Reports itself as PAYSTACK on purpose, so the rows it writes are shaped
    // exactly like production rows.
    expect(h.gateway.provider).toBe(PaymentProvider.PAYSTACK);
  });

  it('signs and verifies its own payloads with the real algorithm', () => {
    const body = Buffer.from('{"event":"charge.success"}', 'utf8');
    const signature = h.gateway.sign(body);

    expect(h.gateway.verifySignature(body, signature)).toBe(true);
    expect(h.gateway.verifySignature(body, 'not-the-signature')).toBe(false);
    expect(h.gateway.verifySignature(body, undefined)).toBe(false);

    // A signature over different bytes must not validate — this is the
    // property the raw-body handling exists to preserve.
    const tampered = Buffer.from('{"event":"charge.failed"}', 'utf8');
    expect(h.gateway.verifySignature(tampered, signature)).toBe(false);
  });

  it('reports an unknown reference the way the real gateway does', async () => {
    const verified = await h.gateway.verify('EC-NEVER-INITIATED');

    expect(verified.status).toBe('unknown');
    // Null, not zero. Zero would read as a genuine collection of nothing and
    // would surface as an amount mismatch.
    expect(verified.amountMinor).toBeNull();
    expect(verified.currency).toBeNull();
  });

  it('truncates every table it finds', async () => {
    await h.prisma.$executeRawUnsafe(
      `INSERT INTO webhook_events (id, provider, "eventId", payload, "createdAt")
       VALUES ($1, 'PAYSTACK', $2, '{}'::jsonb, now())`,
      '00000000-0000-4000-8000-000000000001',
      'harness-smoke-event',
    );

    const before = await h.prisma.webhookEvent.count();
    expect(before).toBeGreaterThan(0);

    await truncateAll(h.prisma);

    expect(await h.prisma.webhookEvent.count()).toBe(0);
  });
});
