// SRN-IMP-11: the append-only trigger on "LedgerEntry" (migration 20261213000100), on the guarded disposable DB.
const assert = require("node:assert/strict");
const test = require("node:test");
const { skipReason, openTestDatabase } = require("../test-support/test-db.js");
const { withLedgerTriggerOff } = require("../test-support/ledger-fixture.js");

test("LedgerEntry is append-only (PostgreSQL trigger)", { skip: skipReason() }, async (t) => {
  const db = await openTestDatabase();
  t.after(() => db.close());
  const uuid = () => require("node:crypto").randomUUID();
  const refused = (promise, label) => assert.rejects(promise, /append-only/, label);

  async function seed() {
    await db.reset();
    const vendor = await db.fixtures.vendor();
    const staff = await db.fixtures.user();
    const session = await db.prisma.session.create({ data: { vendorId: vendor.id, status: "CLOSED", closedAt: new Date(), createdBy: staff.id } });
    const payment = await db.prisma.payment.create({ data: { vendorId: vendor.id, amount: "10.00", mode: "CASH" } });
    const entry = await db.prisma.ledgerEntry.create({ data: { vendorId: vendor.id, sessionId: session.id, type: "SESSION_DUE", amount: "86.45", notes: "charge", createdBy: staff.id, createdAt: new Date("2026-11-10T06:00:00Z") } });
    return { vendor, staff, session, payment, entry };
  }
  const sql = (strings, ...values) => db.prisma.$executeRaw(strings, ...values);

  await t.test("ordinary insertion still works for every entry type the application writes", async () => {
    const { vendor, session, payment, entry } = await seed();
    const other = await db.fixtures.vendor();
    await db.prisma.ledgerEntry.create({ data: { vendorId: other.id, type: "OPENING_BALANCE", amount: "100.10" } });
    await db.prisma.ledgerEntry.create({ data: { vendorId: vendor.id, type: "PAYMENT_RECEIVED", amount: "-10.00" } });
    await db.prisma.ledgerEntry.create({ data: { vendorId: vendor.id, type: "PAYMENT_REVERSAL", amount: "10.00", reversesPaymentId: payment.id } });
    await db.prisma.ledgerEntry.create({ data: { vendorId: vendor.id, sessionId: session.id, type: "SESSION_CHARGE_CORRECTION", amount: "-6.05", correctsEntryId: entry.id } });
    assert.equal(await db.prisma.ledgerEntry.count(), 5);
  });

  await t.test("amount, type, every reference, timestamp and notes are immutable", async () => {
    const { vendor, session, payment, entry } = await seed();
    const other = await db.fixtures.vendor();
    const staff2 = await db.fixtures.user();
    const attempts = {
      amount: () => sql`UPDATE "LedgerEntry" SET amount = 1.00 WHERE id = ${entry.id}`,
      type: () => sql`UPDATE "LedgerEntry" SET type = 'BALANCE_ADJUSTMENT' WHERE id = ${entry.id}`,
      vendorId: () => sql`UPDATE "LedgerEntry" SET "vendorId" = ${other.id} WHERE id = ${entry.id}`,
      sessionId: () => sql`UPDATE "LedgerEntry" SET "sessionId" = NULL WHERE id = ${entry.id}`,
      reversesPaymentId: () => sql`UPDATE "LedgerEntry" SET "reversesPaymentId" = ${payment.id} WHERE id = ${entry.id}`,
      createdAt: () => sql`UPDATE "LedgerEntry" SET "createdAt" = now() WHERE id = ${entry.id}`,
      notes: () => sql`UPDATE "LedgerEntry" SET notes = 'edited' WHERE id = ${entry.id}`,
      id: () => sql`UPDATE "LedgerEntry" SET id = ${uuid()} WHERE id = ${entry.id}`,
      createdByToOtherUser: () => sql`UPDATE "LedgerEntry" SET "createdBy" = ${staff2.id} WHERE id = ${entry.id}`,
      noopUpdate: () => sql`UPDATE "LedgerEntry" SET amount = amount WHERE id = ${entry.id}`,
      prismaUpdate: () => db.prisma.ledgerEntry.update({ where: { id: entry.id }, data: { amount: 1 } }),
    };
    for (const [label, run] of Object.entries(attempts)) await refused(run(), label);
    const row = await db.prisma.ledgerEntry.findUniqueOrThrow({ where: { id: entry.id } });
    assert.equal(row.amount.toString(), "86.45");
    assert.equal(row.sessionId, session.id);
    assert.equal(row.vendorId, vendor.id);
    assert.equal(row.notes, "charge");
  });

  await t.test("ordinary deletion is refused, singly and in bulk", async () => {
    const { entry } = await seed();
    await refused(db.prisma.ledgerEntry.delete({ where: { id: entry.id } }), "delete");
    await refused(db.prisma.ledgerEntry.deleteMany({}), "deleteMany");
    await refused(sql`DELETE FROM "LedgerEntry"`, "raw delete");
    assert.equal(await db.prisma.ledgerEntry.count(), 1);
  });

  await t.test("deleting a user clears only createdBy (the existing ON DELETE SET NULL action) and keeps everything else", async () => {
    const { entry, staff } = await seed();
    const session = await db.prisma.session.findFirstOrThrow();
    await db.prisma.session.update({ where: { id: session.id }, data: { createdBy: null } });
    await db.prisma.user.delete({ where: { id: staff.id } });
    const row = await db.prisma.ledgerEntry.findUniqueOrThrow({ where: { id: entry.id } });
    assert.equal(row.createdBy, null);
    assert.equal(row.amount.toString(), "86.45");
    assert.equal(row.type, "SESSION_DUE");
    assert.equal(row.createdAt.toISOString(), "2026-11-10T06:00:00.000Z");
    assert.equal(row.notes, "charge");
  });

  await t.test("clearing createdBy together with any other change is refused", async () => {
    const { entry } = await seed();
    await refused(sql`UPDATE "LedgerEntry" SET "createdBy" = NULL, amount = 1.00 WHERE id = ${entry.id}`, "amount");
    await refused(sql`UPDATE "LedgerEntry" SET "createdBy" = NULL, notes = 'x' WHERE id = ${entry.id}`, "notes");
    await refused(sql`UPDATE "LedgerEntry" SET "createdBy" = NULL, "createdAt" = now() WHERE id = ${entry.id}`, "createdAt");
    await refused(sql`UPDATE "LedgerEntry" SET "createdBy" = NULL, "sessionId" = NULL WHERE id = ${entry.id}`, "sessionId");
    // and NULL can never be turned back into a user
    await sql`UPDATE "LedgerEntry" SET "createdBy" = NULL WHERE id = ${entry.id}`;
    const user = await db.fixtures.user();
    await refused(sql`UPDATE "LedgerEntry" SET "createdBy" = ${user.id} WHERE id = ${entry.id}`, "re-attributing");
  });

  await t.test("a session that has ledger history cannot be deleted (its SET NULL would detach the charge)", async () => {
    const { session, entry } = await seed();
    await db.prisma.ledgerEntry.count();
    await refused(db.prisma.session.delete({ where: { id: session.id } }), "session delete");
    assert.equal((await db.prisma.ledgerEntry.findUniqueOrThrow({ where: { id: entry.id } })).sessionId, session.id);
  });

  await t.test("guarded fixture cleanup still works (TRUNCATE is not blocked by row triggers)", async () => {
    await seed();
    await db.reset();
    assert.equal(await db.prisma.ledgerEntry.count(), 0);
    const [{ n }] = await db.prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'LedgerEntry_append_only' AND NOT tgisinternal`);
    assert.equal(n, 1, "the trigger survives reset");
  });

  await t.test("the documented maintenance bypass is transactional: the trigger is back on afterwards and on failure", async () => {
    const { entry } = await seed();
    await withLedgerTriggerOff(db.prisma, (tx) => tx.$executeRaw`UPDATE "LedgerEntry" SET amount = 90.00 WHERE id = ${entry.id}`);
    assert.equal((await db.prisma.ledgerEntry.findUniqueOrThrow({ where: { id: entry.id } })).amount.toString(), "90");
    await assert.rejects(withLedgerTriggerOff(db.prisma, async (tx) => { await tx.$executeRaw`DELETE FROM "LedgerEntry"`; throw new Error("abort"); }), /abort/);
    assert.equal(await db.prisma.ledgerEntry.count(), 1, "rolled back");
    await refused(sql`UPDATE "LedgerEntry" SET amount = 1.00 WHERE id = ${entry.id}`, "enabled again");
    const [{ state }] = await db.prisma.$queryRawUnsafe(`SELECT tgenabled::text AS state FROM pg_trigger WHERE tgname = 'LedgerEntry_append_only'`);
    assert.equal(state, "O");
  });
});
