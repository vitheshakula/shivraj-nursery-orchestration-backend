-- SRN-IMP-07, part 1 of 2. Additive only: no row is changed, removed or backfilled, and no history is
-- fabricated. Every existing vendor becomes active (the column default); no ledger entry or payment is
-- touched.
--
-- Production preflight: none required (no uniqueness or data conditions; the new unique index covers a
-- column that is NULL for every existing row). ADD COLUMN with a constant default is metadata-only on
-- PostgreSQL 11+. The new enum values are added here but not used in this migration, as PostgreSQL
-- requires; the constraints that use them are in 20261212000600.

ALTER TYPE "LedgerEntryType" ADD VALUE 'OPENING_BALANCE';
ALTER TYPE "LedgerEntryType" ADD VALUE 'PAYMENT_REVERSAL';
ALTER TYPE "LedgerEntryType" ADD VALUE 'SESSION_CHARGE_CORRECTION';

ALTER TYPE "IdempotentOperationType" ADD VALUE 'OPENING_BALANCE';
ALTER TYPE "IdempotentOperationType" ADD VALUE 'PAYMENT_REVERSAL';
ALTER TYPE "IdempotentOperationType" ADD VALUE 'SESSION_CHARGE_CORRECTION';

ALTER TABLE "Vendor" ADD COLUMN "isActive" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "LedgerEntry" ADD COLUMN "reversesPaymentId" TEXT;
ALTER TABLE "LedgerEntry" ADD COLUMN "correctsEntryId" TEXT;

-- One reversal per payment, enforced by the database.
CREATE UNIQUE INDEX "LedgerEntry_reversesPaymentId_key" ON "LedgerEntry"("reversesPaymentId");
CREATE INDEX "LedgerEntry_correctsEntryId_idx" ON "LedgerEntry"("correctsEntryId");

ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_reversesPaymentId_fkey"
  FOREIGN KEY ("reversesPaymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_correctsEntryId_fkey"
  FOREIGN KEY ("correctsEntryId") REFERENCES "LedgerEntry"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
