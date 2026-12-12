"use strict";
// Test-only. A few reconciliation tests must plant corrupt or back-dated ledger rows to prove the checks notice
// them. The append-only trigger rightly refuses that, so this disables it inside one transaction and re-enables it
// before COMMIT. (DISABLE TRIGGER is transactional only for ROLLBACK: a committed DISABLE would stay in force, so the
// ENABLE below is essential.) Use only with the guarded disposable database.
async function withLedgerTriggerOff(prisma, work) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`ALTER TABLE "LedgerEntry" DISABLE TRIGGER "LedgerEntry_append_only"`);
    const result = await work(tx);
    await tx.$executeRawUnsafe(`ALTER TABLE "LedgerEntry" ENABLE TRIGGER "LedgerEntry_append_only"`);
    return result;
  });
}
module.exports = { withLedgerTriggerOff };
