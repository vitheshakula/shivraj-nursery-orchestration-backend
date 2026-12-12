-- Exact money (Decimal(12,2)) and immutable issue-time price snapshots.
--
-- All-or-nothing: the script runs as one implicit transaction, so a failed guard converts nothing.
--
-- 1. FAIL-CLOSED GUARD. The migration aborts, and changes nothing, if any existing amount is
--    - NaN or +/-Infinity,
--    - outside numeric(12,2) (absolute value >= 1e10), or
--    - a genuine sub-cent value.
--    Ordinary floating-point residue is NOT a sub-cent value. PostgreSQL converts float8 to numeric using
--    15 significant digits, so 0.30000000000000004 becomes 0.300000000000000 and equals round(x, 2),
--    whereas 10.005 (a real third decimal) stays different. No tolerance constant is needed.
--    Nothing is ever rounded silently: round() below only runs on values the guard proved are whole cents.
--    Run prisma/preflight/exact_money_preflight.sql (read-only) first to see every finding.
--
-- 2. Historical issue rows keep "unitPrice" NULL: the real issue-time price was never recorded and is not
--    invented. A trigger requires a price on every NEW row and makes a recorded price immutable. NULL may
--    later become a verified price (separately authorised owner procedure); nothing else can change it.
--
-- 3. "lotSeq" orders issue rows for FIFO return allocation. Existing rows are numbered by
--    ("createdAt", "id") only so the column can be NOT NULL and deterministic. That is NOT a recovered
--    dispatch order: it is irrelevant for legacy rows, whose prices are all unknown.
--
-- Rollback: restore the pre-migration database snapshot. Old application code is not compatible with these
-- column types; deploy the migration and the matching release together.

DO $guard$
DECLARE
  target RECORD;
  offending bigint;
  problems text := '';
BEGIN
  FOR target IN
    SELECT * FROM (VALUES
      ('Vendor', 'balance'),
      ('Plant', 'vendorPrice'),
      ('Plant', 'retailPrice'),
      ('Payment', 'amount'),
      ('LedgerEntry', 'amount')
    ) AS t(tbl, col)
  LOOP
    EXECUTE format(
      $q$SELECT count(*) FROM %1$I WHERE %2$I IS NOT NULL AND
           CASE
             WHEN %2$I IN ('NaN'::float8, 'Infinity'::float8, '-Infinity'::float8) THEN true
             WHEN abs(%2$I) >= 1e10 THEN true
             ELSE %2$I::numeric <> round(%2$I::numeric, 2)
           END$q$,
      target.tbl, target.col
    ) INTO offending;
    IF offending > 0 THEN
      problems := problems || format('%s.%s (%s row(s)); ', target.tbl, target.col, offending);
    END IF;
  END LOOP;

  IF problems <> '' THEN
    RAISE EXCEPTION 'EXACT_MONEY_GUARD: refusing to convert, genuine sub-cent, non-finite or out-of-range amounts in: %Run prisma/preflight/exact_money_preflight.sql and resolve with the owner; nothing was changed.', problems;
  END IF;
END
$guard$;

-- Float -> Decimal(12,2). Only whole-cent values reach here.
ALTER TABLE "Vendor" ALTER COLUMN "balance" TYPE DECIMAL(12,2) USING round("balance"::numeric, 2);
ALTER TABLE "Vendor" ALTER COLUMN "balance" SET DEFAULT 0;
ALTER TABLE "Plant" ALTER COLUMN "vendorPrice" TYPE DECIMAL(12,2) USING round("vendorPrice"::numeric, 2);
ALTER TABLE "Plant" ALTER COLUMN "retailPrice" TYPE DECIMAL(12,2) USING round("retailPrice"::numeric, 2);
ALTER TABLE "Payment" ALTER COLUMN "amount" TYPE DECIMAL(12,2) USING round("amount"::numeric, 2);
ALTER TABLE "LedgerEntry" ALTER COLUMN "amount" TYPE DECIMAL(12,2) USING round("amount"::numeric, 2);

-- Issue price snapshot and FIFO order.
ALTER TABLE "IssueItem" ADD COLUMN "unitPrice" DECIMAL(12,2);
ALTER TABLE "IssueItem" ADD COLUMN "lotSeq" INTEGER;

UPDATE "IssueItem" AS i
SET "lotSeq" = o."n"
FROM (SELECT "id", row_number() OVER (ORDER BY "createdAt", "id") AS "n" FROM "IssueItem") AS o
WHERE i."id" = o."id";

CREATE SEQUENCE "IssueItem_lotSeq_seq" AS INTEGER OWNED BY "IssueItem"."lotSeq";
SELECT setval('"IssueItem_lotSeq_seq"', COALESCE((SELECT max("lotSeq") FROM "IssueItem"), 0) + 1, false);
ALTER TABLE "IssueItem" ALTER COLUMN "lotSeq" SET DEFAULT nextval('"IssueItem_lotSeq_seq"');
ALTER TABLE "IssueItem" ALTER COLUMN "lotSeq" SET NOT NULL;

CREATE INDEX "IssueItem_sessionId_plantId_lotSeq_idx" ON "IssueItem"("sessionId", "plantId", "lotSeq");

-- Hand-written (Prisma cannot express them): a price is never negative; new rows need a price; a recorded
-- price cannot change. An insert trigger is used instead of a NOT VALID check because a NOT VALID check
-- would also block unrelated UPDATEs of legacy rows (verified on PostgreSQL 17.12 in the migration tests).
ALTER TABLE "IssueItem" ADD CONSTRAINT "IssueItem_unitPrice_nonnegative" CHECK ("unitPrice" IS NULL OR "unitPrice" >= 0);

CREATE FUNCTION "IssueItem_require_unit_price_fn"() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF NEW."unitPrice" IS NULL THEN
    RAISE EXCEPTION 'IssueItem.unitPrice is required for new issue rows' USING ERRCODE = 'not_null_violation';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER "IssueItem_require_unit_price"
  BEFORE INSERT ON "IssueItem"
  FOR EACH ROW EXECUTE FUNCTION "IssueItem_require_unit_price_fn"();

CREATE FUNCTION "IssueItem_unit_price_immutable_fn"() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF OLD."unitPrice" IS NOT NULL AND NEW."unitPrice" IS DISTINCT FROM OLD."unitPrice" THEN
    RAISE EXCEPTION 'IssueItem.unitPrice is immutable once recorded' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER "IssueItem_unit_price_immutable"
  BEFORE UPDATE OF "unitPrice" ON "IssueItem"
  FOR EACH ROW EXECUTE FUNCTION "IssueItem_unit_price_immutable_fn"();
