-- READ-ONLY preflight for migration 20261212000400_exact_money_and_issue_price_snapshots.
-- One SELECT, no writes. Run it (psql, a SQL console, `prisma db execute --stdin` is NOT suitable: it returns no rows)
-- against the database BEFORE the migration. Rows starting with BLOCKER make the migration abort; INFO rows need
-- an owner decision but do not block. Zero BLOCKER rows means the guard will pass.
--
-- Harmless float residue vs real sub-cent: float8 -> numeric keeps 15 significant digits, so a value is a real
-- sub-cent amount only if x::numeric <> round(x::numeric, 2).
WITH money(tbl, col, id, val) AS (
  SELECT 'Vendor', 'balance', "id", "balance" FROM "Vendor"
  UNION ALL SELECT 'Plant', 'vendorPrice', "id", "vendorPrice" FROM "Plant"
  UNION ALL SELECT 'Plant', 'retailPrice', "id", "retailPrice" FROM "Plant" WHERE "retailPrice" IS NOT NULL
  UNION ALL SELECT 'Payment', 'amount', "id", "amount" FROM "Payment"
  UNION ALL SELECT 'LedgerEntry', 'amount', "id", "amount" FROM "LedgerEntry"
),
classified AS (
  SELECT tbl, col, id, val,
    CASE
      WHEN val IN ('NaN'::float8, 'Infinity'::float8, '-Infinity'::float8) THEN 'nonfinite'
      WHEN abs(val) >= 1e10 THEN 'range'
      WHEN val::numeric <> round(val::numeric, 2) THEN 'subcent'
      ELSE 'ok'
    END AS kind
  FROM money
)
SELECT 'BLOCKER: not a finite number' AS finding, tbl || '.' || col AS subject, count(*) AS rows
  FROM classified WHERE kind = 'nonfinite' GROUP BY tbl, col
UNION ALL
SELECT 'BLOCKER: magnitude >= 10^10 (outside numeric(12,2))', tbl || '.' || col, count(*)
  FROM classified WHERE kind = 'range' GROUP BY tbl, col
UNION ALL
SELECT 'BLOCKER: genuine sub-cent value (not float residue)', tbl || '.' || col, count(*)
  FROM classified WHERE kind = 'subcent' GROUP BY tbl, col
UNION ALL
SELECT 'INFO: Plant.vendorPrice above the 99,999.99 operational limit (kept as is)', 'Plant.vendorPrice', count(*)
  FROM "Plant" WHERE "vendorPrice" > 99999.99
UNION ALL
SELECT 'INFO: Plant.retailPrice above the 99,999.99 operational limit (kept as is)', 'Plant.retailPrice', count(*)
  FROM "Plant" WHERE "retailPrice" > 99999.99
UNION ALL
SELECT 'INFO: negative plant price', 'Plant', count(*)
  FROM "Plant" WHERE "vendorPrice" < 0 OR "retailPrice" < 0
UNION ALL
SELECT 'INFO: payment amount <= 0', 'Payment.amount', count(*) FROM "Payment" WHERE "amount" <= 0
UNION ALL
SELECT 'INFO: SESSION_DUE amount < 0', 'LedgerEntry.amount', count(*)
  FROM "LedgerEntry" WHERE "type" = 'SESSION_DUE' AND "amount" < 0
UNION ALL
SELECT 'INFO: PAYMENT_RECEIVED amount > 0', 'LedgerEntry.amount', count(*)
  FROM "LedgerEntry" WHERE "type" = 'PAYMENT_RECEIVED' AND "amount" > 0
UNION ALL
SELECT 'INFO: negative vendor balance', 'Vendor.balance', count(*) FROM "Vendor" WHERE "balance" < 0
UNION ALL
SELECT 'INFO: vendor balance differs from ledger sum by more than 0.005 (reported, never repaired)', 'Vendor.balance', count(*)
  FROM "Vendor" v
  WHERE abs(v."balance"::numeric - coalesce((SELECT sum(l."amount"::numeric) FROM "LedgerEntry" l WHERE l."vendorId" = v."id"), 0)) > 0.005
UNION ALL
SELECT 'INFO: vendor payment total differs from PAYMENT_RECEIVED ledger total by more than 0.005', 'Payment/LedgerEntry', count(*)
  FROM "Vendor" v
  WHERE abs(coalesce((SELECT sum(p."amount"::numeric) FROM "Payment" p WHERE p."vendorId" = v."id"), 0)
          + coalesce((SELECT sum(l."amount"::numeric) FROM "LedgerEntry" l WHERE l."vendorId" = v."id" AND l."type" = 'PAYMENT_RECEIVED'), 0)) > 0.005
UNION ALL
SELECT 'INFO: CLOSED sessions with no SESSION_DUE charge (historical integrity; never auto-created)', 'Session', count(*)
  FROM "Session" s
  WHERE s."status" = 'CLOSED' AND NOT EXISTS (SELECT 1 FROM "LedgerEntry" l WHERE l."sessionId" = s."id" AND l."type" = 'SESSION_DUE')
UNION ALL
SELECT 'INFO: sessions with more than one SESSION_DUE charge', 'Session', count(*)
  FROM (SELECT "sessionId" FROM "LedgerEntry" WHERE "type" = 'SESSION_DUE' GROUP BY "sessionId" HAVING count(*) > 1) d
UNION ALL
SELECT 'INFO: ACTIVE sessions that hold issued items (issue prices unknown: owner must resolve before deploying)', 'Session', count(*)
  FROM "Session" s WHERE s."status" = 'ACTIVE' AND EXISTS (SELECT 1 FROM "IssueItem" i WHERE i."sessionId" = s."id")
UNION ALL
SELECT 'INFO: existing issue rows (all will have an unknown price after migration)', 'IssueItem', count(*) FROM "IssueItem"
ORDER BY 1, 2;
