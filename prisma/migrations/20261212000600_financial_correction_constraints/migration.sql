-- SRN-IMP-07, part 2 of 2: database-level guarantees for the new ledger entry types. Separate from
-- 20261212000500 because PostgreSQL cannot use an enum value in the transaction that adds it.
--
-- Additive: nothing here changes a row. Existing rows cannot violate any of this (no entry of the new types
-- or with the new columns exists), so there is no data-dependent preflight; the index and CHECK
-- constraints are validated against the existing rows in one pass.
-- Added by hand: Prisma cannot express partial indexes or CHECK constraints.

-- One opening balance per vendor.
CREATE UNIQUE INDEX "LedgerEntry_vendorId_opening_balance_key" ON "LedgerEntry"("vendorId") WHERE "type" = 'OPENING_BALANCE';

-- An opening balance is a positive debt with no session or cross-references.
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_opening_balance_check" CHECK (
  "type" <> 'OPENING_BALANCE'
  OR ("amount" > 0 AND "sessionId" IS NULL AND "reversesPaymentId" IS NULL AND "correctsEntryId" IS NULL)
);

-- A reversal adds back a positive amount and always names its payment; only reversals name one.
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_payment_reversal_check" CHECK (
  ("type" = 'PAYMENT_REVERSAL') = ("reversesPaymentId" IS NOT NULL)
  AND ("type" <> 'PAYMENT_REVERSAL' OR "amount" > 0)
);

-- A charge correction is a non-zero signed amount on a session, naming the entry it corrects; only
-- corrections name one.
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_charge_correction_check" CHECK (
  ("type" = 'SESSION_CHARGE_CORRECTION') = ("correctsEntryId" IS NOT NULL)
  AND ("type" <> 'SESSION_CHARGE_CORRECTION' OR ("amount" <> 0 AND "sessionId" IS NOT NULL))
);
