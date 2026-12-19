import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

type Tx = Prisma.TransactionClient;

// How many inventory rows the reconciler lists per page. Each variant is then
// reconciled in its own short transaction, so this bounds memory rather than
// lock duration.
const RECONCILE_PAGE = 200;

// The single owner of the inventory invariants. Nothing else should write
// the inventory table directly.
//
// The table carries DB check constraints — available = quantity - reserved,
// quantity >= 0, and reserved between 0 and quantity — so any statement
// changing quantity or reserved must set available in the same statement or
// Postgres rejects it. Keeping that knowledge here means cart, orders and the
// expiry job cannot each get it subtly wrong.
//
// See docs/inventory-invariants.md
@Injectable()
export class InventoryService {
  private readonly logger = new Logger(InventoryService.name);

  constructor(private readonly prisma: PrismaService) {}

  // Buyable units per variant. Returns a map so a cart with many lines
  // costs one query rather than one per line.
  async getAvailable(
    variantIds: string[],
    tx?: Tx,
  ): Promise<Map<string, number>> {
    if (variantIds.length === 0) {
      return new Map();
    }

    const client = tx ?? this.prisma;

    const rows = await client.inventory.findMany({
      where: { variantId: { in: variantIds } },
      select: { variantId: true, available: true },
    });

    return new Map(rows.map((r) => [r.variantId, r.available]));
  }

  // Claims qty units. Returns false when there is not enough stock.
  //
  // The guard lives in the WHERE clause on purpose. A prior SELECT to
  // "check stock" leaves a window where two concurrent requests both see
  // enough and both proceed; here the check and the claim are one
  // statement, so the loser simply affects zero rows.
  //
  // NEVER replace this with a read followed by a write.
  async reserve(variantId: string, qty: number, tx?: Tx): Promise<boolean> {
    this.assertValidQty(qty);

    const client = tx ?? this.prisma;

    const affected = await client.$executeRaw(Prisma.sql`
      UPDATE inventory
      SET reserved  = reserved + ${qty},
          available = quantity - (reserved + ${qty})
      WHERE "variantId" = ${variantId}
        AND quantity - reserved >= ${qty}
    `);

    // No logging here: false is an ordinary business outcome — the item is
    // out of stock — not a fault. The other three methods are different,
    // because false there means the books disagree with themselves.
    return affected === 1;
  }

  // Returns qty units to the pool — an abandoned checkout, a cancelled
  // order, an expired reservation.
  //
  // Returns false when the release could not be applied, which means the
  // units were already released. That is a bug worth seeing rather than
  // swallowing: releasing twice would inflate available stock.
  async release(variantId: string, qty: number, tx?: Tx): Promise<boolean> {
    this.assertValidQty(qty);

    const client = tx ?? this.prisma;

    const affected = await client.$executeRaw(Prisma.sql`
      UPDATE inventory
      SET reserved  = reserved - ${qty},
          available = quantity - (reserved - ${qty})
      WHERE "variantId" = ${variantId}
        AND reserved >= ${qty}
    `);

    if (affected !== 1) {
      await this.logWriteFailure(
        'release',
        variantId,
        qty,
        'reserved is lower than the amount being released',
        client,
      );
      return false;
    }

    return true;
  }

  // Converts a reservation into a sale: the units leave both quantity and
  // reserved, so available is unchanged. Called when an order is paid.
  async commit(variantId: string, qty: number, tx?: Tx): Promise<boolean> {
    this.assertValidQty(qty);

    const client = tx ?? this.prisma;

    const affected = await client.$executeRaw(Prisma.sql`
      UPDATE inventory
      SET quantity  = quantity - ${qty},
          reserved  = reserved - ${qty},
          available = (quantity - ${qty}) - (reserved - ${qty})
      WHERE "variantId" = ${variantId}
        AND reserved >= ${qty}
        AND quantity >= ${qty}
    `);

    if (affected !== 1) {
      await this.logWriteFailure(
        'commit',
        variantId,
        qty,
        'insufficient quantity or reserved',
        client,
      );
      return false;
    }

    return true;
  }

  // Records a sale whose reservation was already lost. commit() fails when
  // `reserved` is lower than the hold this order placed — drift that predates
  // the sale — but the unit has genuinely left the building, so quantity must
  // still come down. Only quantity moves here; reserved is left alone,
  // because there is no hold left to consume.
  //
  // This is remediation, not a normal path. Every call means the books were
  // already wrong before the sale, so it warns even on success.
  //
  // Returns false when even quantity cannot cover it, or when the result
  // would put available below zero — at that point the drift is larger than
  // this can repair and someone has to count the shelf.
  async sellWithoutReservation(
    variantId: string,
    qty: number,
    tx?: Tx,
  ): Promise<boolean> {
    this.assertValidQty(qty);

    const client = tx ?? this.prisma;

    const affected = await client.$executeRaw(Prisma.sql`
      UPDATE inventory
      SET quantity  = quantity - ${qty},
          available = (quantity - ${qty}) - reserved
      WHERE "variantId" = ${variantId}
        AND quantity >= ${qty}
        AND quantity - ${qty} >= reserved
    `);

    if (affected !== 1) {
      await this.logWriteFailure(
        'sellWithoutReservation',
        variantId,
        qty,
        'quantity or reserved is too far out of line — physical stock needs checking',
        client,
      );
      return false;
    }

    this.logger.warn(
      `Recorded a sale of ${qty} units of variant ${variantId} without a reservation — its hold had already been lost`,
    );
    return true;
  }

  // Puts units back into stock: quantity rises, reserved is untouched, so
  // available rises with it. Returned goods, or an order cancelled before it
  // shipped.
  //
  // READ THIS BEFORE CALLING IT. Every other write in this file has a numeric
  // guard the database can refuse — reserve needs available stock, release
  // needs an existing hold, commit needs both. This one has none and cannot
  // have one: adding to quantity can never violate quantity >= 0, and it only
  // loosens reserved <= quantity. Every check constraint on the table still
  // holds for a completely fictional restock, so Postgres will accept one
  // without complaint.
  //
  // That makes the CALLER the only protection. assertValidQty stops the
  // obvious abuse, but nothing here can tell whether these units exist. A
  // caller must validate the quantity against something real — the order's own
  // order_items rows — before calling, and a refund must never restock by
  // default, because a refund says money went back and says nothing about
  // whether goods did. See docs/inventory-invariants.md.
  //
  // Returns false only when there is no inventory row for the variant, which
  // means the variant was deleted after the sale. The units have nowhere to go
  // and someone has to decide what that means.
  async restock(variantId: string, qty: number, tx?: Tx): Promise<boolean> {
    this.assertValidQty(qty);

    const client = tx ?? this.prisma;

    const affected = await client.$executeRaw(Prisma.sql`
      UPDATE inventory
      SET quantity  = quantity + ${qty},
          available = (quantity + ${qty}) - reserved
      WHERE "variantId" = ${variantId}
    `);

    if (affected !== 1) {
      await this.logWriteFailure(
        'restock',
        variantId,
        qty,
        'no inventory row exists for this variant',
        client,
      );
      return false;
    }

    // Logged at info on success, unlike reserve and commit. A restock is
    // always a human decision about physical goods, and a record of who put
    // what back is worth having even when nothing went wrong.
    this.logger.log(
      `Restocked ${qty} units of variant ${variantId}`,
    );
    return true;
  }

  // ---------- reconciliation ----------

  // Recomputes `reserved` from the PENDING orders that justify it, one variant
  // at a time, and returns only the rows it changed.
  //
  // Correctness rests entirely on the ordering inside reconcileOne: the
  // inventory row is locked BEFORE the orders are read. An earlier version did
  // this as a single UPDATE ... FROM (CTE) statement, which is not safe. Under
  // READ COMMITTED, when that statement meets a row another transaction has
  // locked it waits, then re-evaluates its WHERE against the new row version —
  // but it does not recompute the CTE. So a payment committing in that window
  // left the reconciler writing a value computed from a snapshot in which the
  // order was still pending.
  //
  // Returning the changed rows matters as much as changing them: a reconciler
  // that repairs silently hides whatever wrote the wrong number.
  //
  // Scale note: this does one locked transaction per inventory row. At a few
  // thousand variants that is a nightly job taking seconds. If the catalogue
  // ever reaches tens of thousands, batch by variant range rather than
  // abandoning the lock — the lock is the correctness argument.
  //
  // Note what it does NOT repair: quantity. Only `reserved` is derivable from
  // order state. A wrong `quantity` — a bogus restock, a commit that failed —
  // is invisible to this and to every other job, and is only fixable by
  // counting a shelf.
  async reconcileReserved(): Promise<
    { variantId: string; before: number; after: number }[]
  > {
    const repaired: { variantId: string; before: number; after: number }[] = [];

    // Keyset paginated, and deliberately outside any transaction: this is only
    // a worklist. A variant created mid-run may be missed, which the next run
    // picks up.
    let cursor: string | undefined;

    for (;;) {
      const page = await this.prisma.inventory.findMany({
        where: cursor ? { variantId: { gt: cursor } } : undefined,
        orderBy: { variantId: 'asc' },
        take: RECONCILE_PAGE,
        select: { variantId: true },
      });

      if (page.length === 0) break;
      cursor = page[page.length - 1].variantId;

      for (const { variantId } of page) {
        try {
          const change = await this.reconcileOne(variantId);
          if (change) repaired.push(change);
        } catch (error) {
          // One row that cannot be repaired must not abort the sweep. The
          // likeliest cause is a computed value that violates a check
          // constraint — PENDING orders claiming more than exists — which is
          // a bigger problem than this job can fix.
          this.logger.error(
            `Could not reconcile variant ${variantId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }

    return repaired;
  }

  // The lock first, the orders read second. Both interleavings then come out
  // right:
  //
  //   Payment holds the row  -> we block, it commits, we then read orders and
  //                             see the order PAID, computing the correct value.
  //   We hold the row        -> the payment blocks on inventory while we read
  //                             orders and see it still PENDING. We write that
  //                             value and commit; the payment then applies its
  //                             own decrement on top, landing correctly.
  //
  // The stale read can no longer outlive the lock, which is the whole point.
  private async reconcileOne(variantId: string) {
    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ reserved: number }[]>(Prisma.sql`
        SELECT reserved
        FROM inventory
        WHERE "variantId" = ${variantId}
        FOR UPDATE
      `);

      // Deleted between the page read and here. Nothing to do.
      if (locked.length === 0) return null;

      const before = locked[0].reserved;

      const rows = await tx.$queryRaw<{ expected: number }[]>(Prisma.sql`
        SELECT COALESCE(SUM(oi.quantity), 0)::int AS expected
        FROM order_items oi
        JOIN orders o ON o.id = oi."orderId"
        WHERE oi."variantId" = ${variantId}
          AND o.status = 'PENDING'
      `);

      const after = rows[0].expected;

      if (after === before) return null;

      await tx.$executeRaw(Prisma.sql`
        UPDATE inventory
        SET reserved  = ${after},
            available = quantity - ${after}
        WHERE "variantId" = ${variantId}
      `);

      return { variantId, before, after };
    });
  }

  // ---------- guards ----------

  // A contract violation, not a client error: every caller passes either a
  // validated DTO quantity or an integer read back from order_items. Thrown
  // as Error rather than BadRequestException so it surfaces as a 500 with a
  // stack pointing at the caller, instead of a 400 that blames the customer
  // for a bug they cannot fix.
  //
  // The database constraints do not make this redundant. A negative quantity
  // only trips them near a boundary: reserve(-5) on a row with reserved 8
  // lowers reserved to 3 and raises available by 5, and every constraint
  // still holds because the arithmetic stays internally consistent. That is
  // stock invented out of nothing, committed silently. This is the only place
  // that catches it.
  //
  // restock() depends on this more than any other caller, because it is the
  // one write with no numeric guard of its own.
  private assertValidQty(qty: number): void {
    if (!Number.isSafeInteger(qty) || qty <= 0) {
      throw new Error(
        `Invalid inventory quantity: ${qty}. Must be a positive safe integer.`,
      );
    }
  }

  // Zero rows affected means either no inventory row exists or the row's
  // numbers cannot absorb the change — different operational problems with
  // the same boolean. The extra query runs only on the failure path, where
  // something is already wrong, so callers keep the simple return value and
  // the log still says which it was.
  private async logWriteFailure(
    operation: string,
    variantId: string,
    qty: number,
    reason: string,
    client: PrismaService | Tx,
  ): Promise<void> {
    let exists: number;

    try {
      exists = await client.inventory.count({ where: { variantId } });
    } catch {
      // Diagnostics must never make the original failure worse.
      exists = -1;
    }

    this.logger.error(
      exists === 0
        ? `Cannot ${operation} ${qty} units of variant ${variantId}: no inventory row exists`
        : `Failed to ${operation} ${qty} units of variant ${variantId}: ${reason}`,
    );
  }
}