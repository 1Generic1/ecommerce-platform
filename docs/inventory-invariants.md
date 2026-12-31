# Invariants, races and deferred work

Notes that outlive the conversation they came from. Each entry says what is
true now, and where something is still owed, what unparks it.

---

## Inventory: the check constraint

`inventory` carries:

    CHECK (available = quantity - reserved)
    CHECK (reserved >= 0 AND reserved <= quantity)

Postgres rejects any statement that changes `quantity` or `reserved` without
setting `available` to match, in the same statement. A violation is a bug in
our code, not bad input — it should surface as a 500 and be loud. The second
constraint is why `available` can never be negative, so clamping a displayed
value with `Math.max(..., 0)` would be concealment rather than protection,
and is not used anywhere.

The constraint is the backstop, not the mechanism. See below.

## Inventory: reservation is atomic — done

`InventoryService` owns every write to the table. `reserve`, `release` and
`commit` each put their guard in the WHERE clause:

    UPDATE inventory
    SET reserved  = reserved + :qty,
        available = quantity - (reserved + :qty)
    WHERE "variantId" = :id
      AND quantity - reserved >= :qty;

Zero rows affected means insufficient stock. NEVER replace this with a
SELECT followed by an UPDATE: a prior read leaves a window where two
concurrent requests both see enough stock and both proceed.

Nothing else should write `inventory` directly. Cart, orders, the
reservation-expiry job and refund settlement all call this service. `restock`
is the one method whose guard cannot work this way — see the next entry before
calling it.

## Inventory: restock is the unguarded write

Every other write here reports its own correctness through the row count.
`restock` cannot:

    UPDATE inventory
    SET quantity  = quantity + :qty,
        available = (quantity + :qty) - reserved
    WHERE "variantId" = :id

There is no numeric condition to add, and none is possible. Adding stock is
always arithmetically valid — there is no ceiling to violate — so the only
thing this statement can report is whether the variant exists. Zero rows means
an unknown `variantId`, never "that would have been wrong".

The CALLER is therefore the only protection, and there is exactly one: refund
settlement, which restocks only lines an admin authorised at request time,
checked against quantities actually on the order. Nothing else may call it.

`reconcileReserved` cannot clean up after a mistake here. It recomputes
`reserved` from PENDING orders and never touches `quantity`, so a `quantity`
inflated by a double restock is indistinguishable from stock somebody put on
the shelf. See "Invariant: inventory.reserved".

## Inventory: updateStock is atomic — done

For two months this read `reserved`, then wrote `available` computed from the
value it had read:

    t1  admin:  findUnique -> reserved = 5
    t2  order:  UPDATE reserved = 7
    t3  admin:  UPDATE quantity = 10, available = 10 - 5 = 5   <- should be 3

Dormant while nothing else wrote `reserved`, and a real race from the day
checkout started reserving stock. The CHECK constraint caught it, so it
surfaced as a 500 on the admin's save rather than a wrong number — a failed
save, which is still a bug.

Both decisions now live in the WHERE clause. The floor was a second
check-then-write hiding in plain sight, so it moved too:

    UPDATE inventory
    SET quantity  = $1,
        available = $1 - reserved
    WHERE "variantId" = $2
      AND reserved <= $1

Zero rows means the floor was breached, and only then is `reserved` read, to
say by how much. The pre-read that survives feeds the audit row's
before-values and nothing else — the comment above the method says so,
because the next person will otherwise assume it still decides something.

Note what this does NOT have: a test. Catalog has no integration coverage, and
a deterministic regression test for the race is not really writable — both
implementations pass single-threaded. The guarantee here is the shape of the
statement, not a red-green cycle.

## Reservation expiry — done

Checkout holds stock for 15 minutes via `Order.reservationExpiresAt`. A
repeatable job on the `maintenance` queue sweeps every 60s and calls
`OrdersService.expireStaleReservations`, which cancels each lapsed PENDING
order and releases its lines in one transaction per order.

Verified end to end: `reserved` went 1 → 4 → 1, the order flipped to
CANCELLED with `reservationExpiresAt` nulled, and an `order.expire` audit row
recorded the release. The first tick also cleared a four-day-old PENDING
order without being asked.

Queried by `(status, reservationExpiresAt)` — the index is used.

See "Jobs and reservation expiry" below for the guarantees and the failure
modes, and "Invariant: inventory.reserved" for the drift this cannot catch.

## Idempotency — done, retention open

`IdempotencyInterceptor` acts on routes marked `@Idempotent()`. The key row
is inserted BEFORE the handler runs, so two simultaneous requests collide on
the primary key instead of racing.

Correctness does not depend on a cleanup job: a later request takes over an
in-progress key abandoned for more than 60s, and the takeover is guarded in
the WHERE clause so only one caller wins. But nothing purges the table.

Add to the BullMQ work, hourly:

    DELETE FROM idempotency_keys
    WHERE "createdAt" < NOW() - INTERVAL '24 hours';

`@@index([createdAt])` is already there for it. 24 hours is well past any
client's retry window; deleting a completed key only means a much later
retry would redo the work rather than replay it.

`STALE_AFTER_MS` (60s) is the one number here that causes double work if set
too low. It must comfortably exceed the slowest handler on any `@Idempotent()`
route. A genuinely slow route needs its own threshold, not this one.

## Order numbers

`EC-2026-00147` — one global sequence, `order_number_seq`, with the year
stamped on from the order's own date. The counter does not reset each year.

`nextval` is deliberately outside transaction control, which is what makes
it safe under concurrency: two simultaneous checkouts can never get the same
number. A rolled-back checkout burns a number and leaves a gap. Gaps are
invisible to customers; duplicates would break support and the unique index.

This is an order number, NOT an invoice number. If formal invoices ever need
gapless numbering, give them their own series with a locked counter table —
and check what the relevant tax rules actually require first.

## Variant visibility — one definition

"Publicly listed" means the variant, its product and its category are all
active. Stock is not part of it, which is why a wishlist can hold a sold-out
item.

That rule lives in `CatalogService.isVariantListed`. Cart and wishlist both
call it. If it ever diverges from `buildProductWhere`, a customer can hold an
item the storefront no longer shows.

## minPriceMinor — maintained, reconciler scheduled

`Product.minPriceMinor` is denormalized for price sorting, recomputed inside
every variant write by `recomputeMinPrice`, which also owns the invariant
"an active product has at least one active variant".

`reconcileMinPrices` self-heals drift from writes that bypass the service
(bulk SQL, seeds, manual fixes). It runs nightly at 03:50 UTC on the
maintenance queue and remains available as a manual admin endpoint for when
you already know something has drifted.

Three places compute the same minimum — the Prisma aggregate in
`recomputeMinPrice`, the SELECT and the UPDATE in the reconciler, and
`prisma/seed.ts`. They must agree. A `fixed` count that never settles toward
zero means they have diverged.

## OPEN — audit log gaps

- `ipAddress` and `userAgent` columns exist but are never filled. Needs an
  interceptor with request access; threading `req` through every service
  method is the wrong shape.
- `before` is read outside the transaction in `updateVariant`, so under
  concurrent edits the recorded before-value can be stale. Fixing it means
  SELECT ... FOR UPDATE on every variant update — not worth the lock
  contention for a rare case with a cosmetic consequence.
- No retention policy. Decide before the table is large: partition by month,
  archive, or purge.
- `AuditService.record` logs at error level on failure but nothing watches
  that stream. Before production, alert on "Failed to write audit entry" — a
  gap in the trail is worth knowing about within minutes.

## OPEN — session revocation

`JwtStrategy.validate` hits the database on every authenticated request. If
that is ever cached (60s Redis, keyed by user id), three things must
invalidate it, and two live in the users module:

  - `changePassword` — a password change should end other sessions
  - role change — a demoted admin would keep admin rights for the TTL
  - deactivation — a banned user would keep shopping for the TTL

The TODO in `changePassword` about revoking sessions is the same piece of
work. Measure before caching: move off the per-request lookup when it
exceeds ~5% of p95, or when the connection pool saturates.

## Cart: deliberate non-guarantees

- Adding to cart does NOT reserve stock. Only checkout does.
- `addItem` reads the line quantity then writes it, so two concurrent adds to
  one cart could exceed the per-line cap of 99. A cart has one owner, so this
  is rare, and the consequence is a slightly large line rather than an
  oversell.
- Guest cart session ids are server-minted UUIDs from `crypto.randomUUID`.
  A client-supplied id is only ever used to LOOK UP a cart; one that matches
  nothing gets a fresh server-generated cart, which is what stops someone
  guessing into another guest's cart.
- Merge on login adopts the guest cart outright when the user has none,
  flipping `userId` and `sessionId` in one statement because
  `carts_owner_check` forbids a cart owned by both.

## Orders module notes (added with the orders module)

- `@Idempotent()` is required on any route that needs replay protection. The
  interceptor is registered globally as APP_INTERCEPTOR but reads that
  metadata and passes straight through without it. The failure is silent:
  no dedupe, no error, duplicate stock claims. Do not also add
  `@UseInterceptors(IdempotencyInterceptor)` — two instances collide on the
  primary key and the second reports a conflict with the first.
- `OrderItem` snapshots `productName`, `variantName`, `sku`, `imageUrl` and
  `unitPriceMinor`. Nothing reading an order should resolve any of these
  from the live product.
- `OrderItem.variantId` is nullable: deleting a variant nulls the link but
  keeps the snapshot. Any code walking order items to touch inventory must
  skip null links.
- `Order.shippingAddress` is a Json column, so the database cannot check its
  shape. `CreateAddressDto` is the only validation it gets.
- `assertNoPendingOrder` keys on userId and ignores lapsed holds, so an
  abandoned checkout cannot lock an account out. The units stay reserved
  until the expiry job releases them.
- Checkout does not clear the cart. Purchased lines are cleared on payment
  success. A line sitting in a pending order still reads as available to
  its own owner, which is wrong and needs fixing with the payments module.
- The "listed" rule (variant active AND product active AND category active)
  is written out in two places: `catalog.isVariantListed` and
  `cart.present`. Orders reads `purchasable` from the cart rather than
  making it three.

## Refunds: money back is not goods back

`restockLines` is null by default, and null means no stock movement. That is
the correct default, not a missing feature: the customer may be keeping the
item, it may not have come back yet, or it may have come back unsellable. Only
the person issuing the refund knows which, so they state it in the request and
their id goes on the audit row beside the lines they authorised.

**`restockLines` is an authorisation, not an instruction.** It is written at
request time, validated against the order's own lines, and applied only when
the gateway CONFIRMS the refund. A refund can be accepted and then fail;
restocking on acceptance would invent units that never came back, and
`reconcileReserved` cannot detect that because it never touches `quantity`.

Request-time validation sums `restockLines` across every non-FAILED refund on
the same ORDER and refuses a request whose lines would exceed what was ordered.
Without that scan, two refunds each authorising both units of a two-unit order
would both be accepted and return four units to a shelf that only ever lost
two. FAILED refunds release their claim, so a replacement refund may authorise
the same units again.

**Money is scoped to the payment; stock is scoped to the order.** The
refundable balance is computed per payment, because a refund goes against the
transaction that collected the money and one order can carry more than one
successful payment. The restock allowance is computed per order, because the
units exist once however many transactions paid for them.

**An order becomes REFUNDED only when every successful payment on it is fully
refunded.** On a double-paid order, returning one payment in full leaves the
order PAID — the customer has still paid for the goods once. Getting this
wrong silently closes the exact incident `findDoublePaidOrders` exists to
surface.

A settled refund records what the gateway actually returned, not what was
requested, and the refundable balance counts the confirmed figure. A gateway
that returns 4,900 against a 5,000 request otherwise leaves 100 permanently
unrefundable.

## Refunds: lock order

`orders → inventory → payments`, with `refunds` claimed after the order. Every
path that settles or terminalises a refund takes the ORDER row first:

    SELECT id FROM orders WHERE id = :orderId FOR UPDATE

`requestRefund` claims the order and then the payment, in that order, and it is
the one place in this codebase that genuinely needs a row lock. Everywhere else
the rule is to put the guard in the WHERE clause of the write itself, because
every decision collapses into a compare-and-set on one row. The rule here is
"the sum of this payment's refunds must not exceed what it collected", and a
sum across many rows cannot be expressed as a condition on the row being
inserted — two admins refunding at once would both read the same total and both
insert. The order row is claimed even though nothing writes it there: inserting
a Refund takes a FOR KEY SHARE lock on both parents anyway, so claiming them in
the house order removes any chance of meeting settlement head-on.

Settlement uses a guarded write on top of the lock:

    UPDATE refunds SET status = 'SUCCESSFUL', ...
    WHERE id = :id AND status = 'PENDING'

Zero rows means another delivery got there first. The lock serialises one
order's refund activity; the guard is what makes a duplicate webhook harmless.
Both are needed and neither replaces the other.

Review flags raised by settlement are written INSIDE that transaction, like the
FAILED transition's flag. `flagForReview` swallows its own errors either way, so
this is not about a throw — it closes the window where the process dies after
the refund commits and before the flag is written, leaving a settled refund
with no incident on the queue and nobody looking for one.

## Refunds: check constraints

`refunds` carries:

    CHECK ((verifiedAmountMinor IS NULL) = (verifiedCurrency IS NULL)
           AND (verifiedAmountMinor IS NULL OR verifiedAmountMinor > 0))
    CHECK (status <> 'SUCCESSFUL' OR verifiedAmountMinor IS NOT NULL)

A SUCCESSFUL refund always carries what the gateway actually returned, and the
pair is never half-filled. Nothing in the code can violate either: `settle` is
the only writer of SUCCESSFUL and writes both fields in the same statement. The
constraints exist for the one thing that can — a manual correction, which is
the only exit from the currency-mismatch refusal in `requestRefund`, and which
therefore must not be able to leave the refundable balance unanswerable.

That refusal is a deliberate dead end. Once a refund settles in a currency
other than its payment's, no further refund can be requested against that
payment until the row is corrected by hand. The review queue cannot clear it,
and the error message says so rather than implying otherwise.

## Refunds: terminal vs retryable, and two outcomes that are easy to misfile

Same webhook contract as a charge. A `refund.processed` whose verification
still reports pending is NOT processed: no `processedAt`, no 2xx, and the
gateway's own retry finishes it. Stamping an unfinished event processed is how
a refund gets lost — the redelivery arrives, `claimEvent` sees a processed row,
and discards it.

Refund events are dispatched by prefix (`refund.`) rather than by listing the
five names Paystack currently sends, so an event type the gateway adds later is
acknowledged instead of falling through to the charge path. That fall-through
is not hypothetical: the dispatch was missing for a fortnight, and every refund
event in that period was stored, stamped processed and dropped in silence while
the refund stayed PENDING. The integration suite is what found it.

Two outcomes that look like something they are not:

- **Unusable, not unreachable.** A verification reporting success with no usable
  amount or currency is a data problem, not a network one. The reconciler counts
  it separately (`malformed`) and logs at error. Counted as `unreachable` it
  reads as a blip at the quietest level that still prints, which is how "the
  gateway says it returned money it will not quantify" goes unnoticed.
- **Fully refunded but the order could not close.** `markRefunded` accepts every
  status but PENDING and REFUNDED. Already REFUNDED is ordinary — the second
  payment of a double-paid order settling after the first closed it. Anything
  else means money has gone back on an order no refund can close, and it goes on
  the review queue rather than being an omitted clause in a log line.

Two things in the refund path are deliberately untested, and both are recorded
at the top of `refunds.int-spec.ts`: the reconciler's `skipped` counter needs
two concurrent writers to reach, and the currency-mismatch refusal needs a
hand-corrected row that the constraints above make unwritable through the code.

## Fulfilment: parcels and what the order says

An order ships in one or more parcels. `Shipment` rows hold the carrier and
tracking; `ShipmentItem` rows say which order lines, and how many of each, are
in a given parcel.

**There is no FULFILLED status and there should not be one.** `OrderStatus`
already has SHIPPED and DELIVERED, `markRefunded` already accepts both, and a
third name for the same thing would mean teaching the refund path about it for
no gain. The two roll up from the parcels:

- every line fully allocated, and no live parcel still PENDING → **SHIPPED**
- all of that, and every live parcel DELIVERED → **DELIVERED**

Those are two different facts and both are worth having. The first says the
warehouse is finished; the second says the customer has everything and the
return window has started. One flag would lose the first, which is the question
the packing bench actually asks.

CANCELLED parcels are excluded from every rollup: they carry nothing and their
quantities have gone back to the pool.

**Shipping touches no inventory at all.** Stock came down when the money
arrived, so a parcel going out moves nothing. The only counter fulfilment
maintains is `OrderItem.shippedQuantity`.

**A cancelled parcel that was in transit reverts the order to PAID** and raises
`shipment_cancelled`. Leaving it SHIPPED would hide a lost parcel behind a
green status. Cancelling a parcel on a DELIVERED order is refused outright:
that is a return, which means money and possibly stock coming back, and none
of it is built.

## Fulfilment: the one place a lock beats a guarded write

Everywhere else in this codebase the rule is to put the guard in the WHERE
clause of the write, because every decision collapses into a compare-and-set
on one row. The allocation obeys that rule:

    UPDATE order_items
    SET "shippedQuantity" = "shippedQuantity" + $3
    WHERE id = $1 AND "orderId" = $2
      AND "shippedQuantity" + $3 <= quantity

`orderId` is in there as well as the id: without it a parcel could carry
another order's line, and `order_items_shipped_within_ordered` would be
perfectly happy about it, because the arithmetic on that line is still valid.

The ROLLUP cannot obey it. It reads every line and every live parcel before
deciding, and two parcels handed over at the same moment each read a snapshot
in which the other is still PENDING — because neither has committed. Both
conclude "not everything is out", neither moves the order, and an order whose
every parcel has shipped sits at PAID for good.

Pushing the aggregate into the WHERE clause does not fix it:

    UPDATE orders SET status = 'SHIPPED'
    WHERE id = $1 AND status IN ('PAID','PROCESSING')
      AND NOT EXISTS (SELECT 1 FROM order_items WHERE "orderId" = $1 AND "shippedQuantity" < quantity)
      AND NOT EXISTS (SELECT 1 FROM shipments  WHERE "orderId" = $1 AND status = 'PENDING')

The competing transactions write `shipments` and `order_items`, not `orders`,
so neither blocks on a row the other holds, and each subquery reads a snapshot
that cannot see the other's uncommitted parcel. Guard-in-the-WHERE works when
the decision is about the row being written; it cannot see work another
transaction is still holding.

So every path that creates, ships, delivers or cancels a parcel claims the
ORDER row first:

    SELECT id FROM orders WHERE id = :orderId FOR UPDATE

Lock order is `orders → order_items → shipments`, which nests inside the house
rule that `orders` comes first. Refund settlement claims the same row, so the
two serialise rather than interleave. Taking the lock late would mean holding
`order_items` locks while waiting for `orders` — the inversion that deadlocks.

The rollup then asks for the end state it believes in and lets the guards
decide whether anything moves: `markShipped`, then `markDelivered`, then
`revertFulfilment`, each guarded on the status it may come from. A refund that
settled a moment earlier leaves the order REFUNDED, every guard matches zero
rows, and nothing overwrites it. markShipped runs before markDelivered even
when both apply, which is what guarantees no order carries a delivery date
without a dispatch date.

Covered by `shipments.int-spec.ts`, including two concurrent hand-overs.

## Jobs and reservation expiry

Six schedules, all on the `maintenance` queue:

| job | cadence | what it repairs |
| --- | --- | --- |
| `reservation-expiry` | every 60s | stock held by checkouts that lapsed |
| `gateway-reconcile` | every 5 min | charges no webhook ever reported |
| `refund-reconcile` | every 10 min | refunds the gateway never resolved |
| `inventory-reconcile` | 03:20 UTC | `inventory.reserved` drift |
| `shipment-reconcile` | 03:35 UTC | `OrderItem.shippedQuantity` drift |
| `min-price-reconcile` | 03:50 UTC | `Product.minPriceMinor` drift |

A scheduled job needs three things to agree — a constant in
`jobs.constants.ts`, an entry in `SCHEDULES`, and a `case` in
`MaintenanceProcessor` — and any two of them without the third produce
silence rather than an error. `maintenance.processor.spec.ts` asserts all
three in both directions, because `refund-reconcile` was written, tested and
left unscheduled for a fortnight, and nothing noticed.

- The reservation-expiry job runs every 60s on the `maintenance` queue and
  calls `OrdersService.expireStaleReservations`, batched at 100 orders.
- The cancel is guarded in the WHERE clause (`status = PENDING AND
  reservationExpiresAt < now`), so a payment landing between the read and the
  write means zero rows match and the order — and its stock — are left alone.
  Checking first and writing after would cancel a paid order.
- The cancel nulls `reservationExpiresAt`, which is what stops the sweep
  picking the same order up every minute forever.
- A failure to schedule the job does NOT fail boot: checkout, cart and catalog
  do not need the queue. It retries every 30s and logs at error level, because
  while it is failing no stock is ever released and products silently read as
  out of stock.
- BullMQ 6 removed `repeat` from job options; `upsertJobScheduler` replaces it
  and is idempotent by scheduler id. BullMQ 6 also made `ioredis` an optional
  peer — it must be installed explicitly — and no longer exposes the redis
  client on `Queue`.
- The maintenance worker processes one job at a time, so two schedules firing
  in the same second queue rather than collide — and a slow job therefore
  delays every other one. That is why anything talking to the gateway bounds
  its own wall-clock run time rather than trusting the queue to sort it out.
  It is NOT a concurrency guarantee for payment state: the race that matters
  is a webhook settling a reference while a reconciler verifies the same one,
  which happens inside a single instance and is prevented by the guarded
  writes, not by worker concurrency.

## Health endpoint

- `GET /api/health`, unauthenticated, deliberately thin. Probes the database
  and the queue with a 2s timeout each, caches the result for 2s, and reports
  the reservation sweep as stale after 180s (three job intervals).
- It returns 200 even when `status` is `degraded`. Alert on the body, not the
  status code: a 503 would make a load balancer pull a node out of rotation
  because a background job is late.
- `lastReservationSweep` is per-process. With more than one API instance each
  reports its own view and only one of them runs the job; this moves to a
  Redis key or a row when the API scales out.
- Degradation is only detected when polled, so a short outage between two
  polls is invisible. Transitions are also written to the log as a backup
  signal.

## Invariant: inventory.reserved

`inventory.reserved` must equal the sum of `order_items.quantity` across
orders whose status is PENDING. `reconcileReserved` verifies and repairs it
nightly at 03:20 UTC, and logs a warning naming every variant it corrected —
a repair is news, because something caused the drift.

Manual stock surgery is what drifts it: releasing by hand only covers orders
that were PENDING at that moment, leaving units reserved against orders that
have since been cancelled. Until the next sweep those units are unsellable.

The queries below are for investigating a specific variant now, rather than
waiting for 03:20 — and for understanding what the job does:

```sql
SELECT i."variantId", i.reserved AS stored,
       COALESCE((SELECT SUM(oi.quantity) FROM order_items oi
                 JOIN orders o ON o.id = oi."orderId"
                 WHERE oi."variantId" = i."variantId" AND o.status = 'PENDING'), 0) AS actual
FROM inventory i
WHERE i.reserved <> COALESCE((SELECT SUM(oi.quantity) FROM order_items oi
                 JOIN orders o ON o.id = oi."orderId"
                 WHERE oi."variantId" = i."variantId" AND o.status = 'PENDING'), 0);
```

Repair:

```sql
UPDATE inventory i
SET reserved = sub.qty, available = i.quantity - sub.qty
FROM (SELECT i2."variantId" AS vid,
             COALESCE((SELECT SUM(oi.quantity) FROM order_items oi
                       JOIN orders o ON o.id = oi."orderId"
                       WHERE oi."variantId" = i2."variantId" AND o.status = 'PENDING'), 0) AS qty
      FROM inventory i2) sub
WHERE i."variantId" = sub.vid AND i.reserved <> sub.qty;
```

This is the counterpart to `reconcileMinPrices`: every denormalized counter
needs something that can recompute it from first principles, on a schedule,
rather than an endpoint somebody has to remember.

Note what it cannot do: it recomputes `reserved` and never `quantity`. A
`quantity` wrong because `restock` was called twice looks exactly like stock
somebody counted onto the shelf, and no reconciler can tell the difference. See
"Inventory: restock is the unguarded write".

## Invariant: order_items.shippedQuantity

The second denormalised counter in the system, and the rule above applies to it
too: it must equal the sum of `ShipmentItem.quantity` across the line's
non-CANCELLED parcels, and `reconcileShippedQuantity` recomputes exactly that
nightly at 03:35.

Drift has one reachable cause. When a cancelled parcel cannot release a line —
because the counter was already below what that parcel claimed — the cancel
stands, the order is flagged `shipment_release_failed`, and the counter is left
wrong. Rolling the cancel back instead would leave a lost parcel marked in
transit forever, which is worse. Until the reconciler runs, those units are
allocated to a parcel that no longer exists and `unshippedLines` under-reports
what is left to pack.

Find drift:

```sql
SELECT oi.id, oi."shippedQuantity" AS stored,
       COALESCE(s.allocated, 0)::int AS expected
FROM order_items oi
LEFT JOIN (
  SELECT si."orderItemId", SUM(si.quantity) AS allocated
  FROM shipment_items si
  JOIN shipments sh ON sh.id = si."shipmentId"
  WHERE sh.status <> 'CANCELLED'
  GROUP BY si."orderItemId"
) s ON s."orderItemId" = oi.id
WHERE oi."shippedQuantity" IS DISTINCT FROM COALESCE(s.allocated, 0)::int;
```

The reconciler refuses one case: a line whose live parcels claim MORE than was
ordered. That is not drift, it is corruption the allocation guard cannot
produce, the correct value is not knowable from a reconciler, and writing it
would violate `order_items_shipped_within_ordered` and take the whole batch
with it. Those rows are counted as `impossible` and logged at error for a
person.

## Deployment checklist additions

- Scrape `GET /api/health` and alert on `status: "degraded"`.
- Drain logs and alert on error level from `AuditService` (a gap in the audit
  trail), `OrdersService` (an order that could not be expired),
  `JobSchedulerService` (no stock is being released at all), `PaymentsService`
  (money received against an order that did not settle, an amount mismatch, a
  double payment, or a reconciler that had to settle a real payment) and
  `RefundsService` (a refund the gateway declined, one it cannot complete
  without intervention at its end, one it confirmed without saying how much,
  and a full refund that could not close its order), and `ShipmentsService`
  (a parcel cancelled in transit, a line that could not be released, and an
  allocation above what was ordered).
- Every one of those error lines means a specific person is owed money or
  goods. None of them is a metric; each is a thing to go and look at.