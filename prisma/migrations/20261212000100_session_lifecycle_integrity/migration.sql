-- Additive only: two partial unique indexes. No table, column or row is changed or removed.
--
-- PRODUCTION PREFLIGHT (read-only; run both before deploying, each must return ZERO rows):
--
--   -- 1. Vendors that currently have more than one ACTIVE session
--   SELECT "vendorId", count(*) AS active_sessions,
--          array_agg("id" ORDER BY "createdAt") AS session_ids
--   FROM "Session"
--   WHERE "status" = 'ACTIVE'
--   GROUP BY "vendorId"
--   HAVING count(*) > 1;
--
--   -- 2. Sessions that were charged more than once
--   SELECT "sessionId", count(*) AS due_entries, sum("amount") AS total_charged,
--          array_agg("id" ORDER BY "createdAt") AS entry_ids
--   FROM "LedgerEntry"
--   WHERE "type" = 'SESSION_DUE' AND "sessionId" IS NOT NULL
--   GROUP BY "sessionId"
--   HAVING count(*) > 1;
--
-- If either query returns rows, do not deploy this migration. The CREATE UNIQUE INDEX would fail,
-- and a failed Prisma migration blocks every later deploy until it is resolved by hand
-- (`prisma migrate resolve`). Duplicates must be reviewed and corrected by the owner first; this
-- migration deliberately never deletes, merges or adjusts existing sessions or ledger entries.
--
-- Locking: CREATE UNIQUE INDEX takes a SHARE lock, so writes to "Session" and "LedgerEntry" wait
-- while each index builds. Both tables are small; apply during a quiet period.

-- At most one ACTIVE session per vendor, irrespective of date.
CREATE UNIQUE INDEX "Session_vendorId_active_key" ON "Session"("vendorId") WHERE "status" = 'ACTIVE';

-- An ordinary session charge is written at most once per session. Corrections and reversals use
-- other ledger types (BALANCE_ADJUSTMENT, REFUND, MANUAL_CORRECTION) and are not constrained.
CREATE UNIQUE INDEX "LedgerEntry_sessionId_session_due_key" ON "LedgerEntry"("sessionId") WHERE "type" = 'SESSION_DUE';
