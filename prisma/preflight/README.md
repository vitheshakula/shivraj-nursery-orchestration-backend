# Exact money migration: deployment notes (SRN-IMP-05)

Migration `20261212000400_exact_money_and_issue_price_snapshots` converts every monetary column from
`double precision` to `numeric(12,2)` and starts recording an immutable vendor-price snapshot on every issue.
It is **not** to be run against production until the steps below are done by the owner.

## 1. Read-only preflight (before deploying)

Run `exact_money_preflight.sql` (one SELECT, no writes) against the database with `psql` or any SQL console.
`prisma db execute` returns no rows, so it is unsuitable here.

| Row starts with | Meaning |
| --- | --- |
| `BLOCKER` | The migration will abort. Nothing is changed. Resolve with the owner first. |
| `INFO` | Needs an owner decision; does not block the migration. |

What counts as a blocker (the migration guard applies exactly the same test):

* NaN or +/-Infinity
* absolute value >= 10^10 (does not fit `numeric(12,2)`)
* a genuine sub-cent value, i.e. `x::numeric <> round(x::numeric, 2)` after PostgreSQL's 15-significant-digit
  float-to-numeric cast. Ordinary float residue such as `0.30000000000000004` is *not* sub-cent and is cleaned up
  (verified on PostgreSQL 17.12 in `test/money-migration.db.test.js`). No rounding is ever applied to a real
  sub-cent value; the migration refuses instead.

Informational rows (reported, never modified): plant prices above the 99,999.99 operational limit, negative
prices, non-positive payments, SESSION_DUE below zero, PAYMENT_RECEIVED above zero, negative balances, vendor
balance vs ledger sum, payment vs ledger pairing, CLOSED sessions without a charge, sessions with more than one
charge, and ACTIVE sessions that hold issued items.

## 2. Active sessions with issued items (decision D11)

Issue prices were never recorded before this migration. Their rows keep `unitPrice = NULL`; the system will not
invent them, and will not use today's catalogue price as a historical fact.

* An ACTIVE session with unpriced sold units shows `totalBill: null` and **cannot be closed**
  (`ISSUE_PRICE_UNKNOWN`, HTTP 409, body names the plants).
* Returned units consume the oldest lots first, so a legacy session whose unpriced units are all returned can
  still close from its priced lots.
* **Before deploying, list the sessions from the preflight row "ACTIVE sessions that hold issued items" and
  resolve each one with the vendor.** Do not close sessions blindly: settle them only after the owner has verified
  the vendor charge. A separately reviewed, owner-authorised procedure may later fill `unitPrice` from verified
  documents (NULL -> value is the one transition the trigger allows). No such script exists in this change.

## 3. Closed sessions

The `SESSION_DUE` ledger entry is authoritative. Summaries, vendor history, analytics and reconciliation report it
as-is (`billSource: "LEDGER"`); legacy lines show `unitPrice: null`, `total: null`, `unitPriceBasis: "UNKNOWN"`.
Nothing is repriced, back-filled or restated. A closed session with no charge reports `billSource: "UNAVAILABLE"`.

## 4. Legacy lot ordering

`IssueItem.lotSeq` orders lots for FIFO return allocation. For rows that existed before the migration the number was
assigned from `(createdAt, id)` only so the column could be `NOT NULL`. It is **not** a recovered dispatch order.
It has no financial effect for legacy rows because all of their prices are unknown. New rows get the value from a
database sequence, strictly increasing in session-lock order. Sequence gaps are normal (rolled-back inserts).

## 5. Limits (all enforced in the API and, for storage, in the database)

* unit price 0 to 99,999.99; at most 2 decimals; payment at least 0.01
* quantity per line 1 to 100,000; one plant per session at most 100,000 units in total
* stored amount at most 9,999,999,999.99: session issued value, vendor balance after closing, payments

Violations return HTTP 422 (`MONEY_RANGE_EXCEEDED`, `QUANTITY_RANGE_EXCEEDED`) or 400 for malformed input.
Nothing is truncated or clamped.

## 6. Client compatibility

Monetary JSON fields stay JSON numbers. Fields that can now be unknown are `null` (`totalBill`, `unitPrice`,
`total` on summaries). The Flutter app parses with `(json[k] as num?)?.toDouble() ?? 0`, so a null shows as `0`
until the app is updated; settlement code that sends more than 2 decimals will now get a 400. No frontend change is
part of this work.

## 7. Rollback

Restore the pre-migration database snapshot and redeploy the previous release. The old code cannot read
`numeric(12,2)` columns correctly with `Float` types, so migration and release go together. The guard makes a failed
migration leave the database untouched.
