# Vendor lifecycle and financial corrections: deployment notes (SRN-IMP-07)

Two migrations, applied in order, both after `20261212000400_exact_money_and_issue_price_snapshots`:

1. `20261212000500_vendor_lifecycle_and_correction_foundation`: adds `Vendor.isActive` (default `true`),
   `LedgerEntry.reversesPaymentId` and `LedgerEntry.correctsEntryId`, three new `LedgerEntryType` values and three
   new `IdempotentOperationType` values.
2. `20261212000600_financial_correction_constraints`: one partial unique index and three CHECK constraints for the
   new ledger entry types. They are separate because PostgreSQL cannot use an enum value in the transaction that
   adds it.

## Preflight

None is required. Neither migration changes, removes or backfills a row, and nothing in them can fail on existing
data: no existing ledger entry has a new type or a new column set, so the index and constraints have nothing to
reject. Every existing vendor becomes active. No opening balance, payment or ledger entry is created.

Take the usual Neon backup or branch point before applying any migration. Rollback: the additive columns and
constraints can be dropped; enum values cannot be removed from PostgreSQL, but unused values are harmless.

## Behaviour to know before deploying

* An existing vendor that already has any ledger entry cannot receive an opening balance; the operation is for
  onboarding a vendor with no history. Existing balances stay as they are (the ledger remains authoritative).
* Corrections never edit history. A downward session-charge correction that would take the balance below zero is
  refused until the affected payment is reversed (owner decision pending; see the IMP-07 report).
* Damaged returns (unchanged, owner decision pending before production): a return marked `DAMAGED` is stored with its
  condition, but billing treats every returned unit the same, so the vendor is not charged for damaged plants, and
  the unit is added back to stock as if it were sellable. No damaged-return liability policy has been decided.
