// SRN-IMP-10: the read-only production preflight SQL must actually run and classify problems correctly.
// Executed against the guarded disposable database only; the duplicate-session scenario uses a transaction that
// is always rolled back, so the real unique index is never lost.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { skipReason, openTestDatabase } = require("../test-support/test-db.js");

const SQL = fs.readFileSync(path.join(__dirname, "../prisma/preflight/release_readiness.sql"), "utf8");
class Rollback extends Error {}

test("release readiness SQL on the disposable database", { skip: skipReason() }, async (t) => {
  const db = await openTestDatabase();
  t.after(() => db.close());
  const run = (client) => client.$queryRawUnsafe(SQL);
  const findings = (rows) => rows.map((r) => r.finding.split(":")[0] + ":" + r.finding.split(":")[1]?.slice(0, 40));

  await t.test("a healthy database yields only information rows", async () => {
    await db.reset();
    const rows = await run(db.prisma);
    assert.ok(rows.length >= 2);
    assert.ok(rows.every((r) => r.finding.startsWith("INFO")), JSON.stringify(findings(rows)));
    const onDisk = fs.readdirSync(path.join(__dirname, "../prisma/migrations"), { withFileTypes: true }).filter((e) => e.isDirectory()).length;
    assert.equal(rows.find((r) => r.finding.startsWith("INFO: applied migrations")).rows, BigInt(onDisk));
  });

  await t.test("balance drift, an uncharged closed session and an active session with issued items are warnings", async () => {
    await db.reset();
    const vendor = await db.fixtures.vendor({ balance: "10.00" });
    await db.prisma.session.create({ data: { vendorId: vendor.id, status: "CLOSED", closedAt: new Date() } });
    const other = await db.fixtures.vendor();
    const active = await db.prisma.session.create({ data: { vendorId: other.id, status: "ACTIVE" } });
    const category = await db.prisma.category.create({ data: { name: "c" } });
    const plant = await db.prisma.plant.create({ data: { name: "p", categoryId: category.id, vendorPrice: 1 } });
    await db.prisma.issueItem.create({ data: { sessionId: active.id, plantId: plant.id, quantity: 2, unitPrice: 1 } });
    const rows = await run(db.prisma);
    const warn = rows.filter((r) => r.finding.startsWith("WARN"));
    assert.equal(warn.length, 3, JSON.stringify(findings(rows)));
    assert.ok(rows.every((r) => !r.finding.startsWith("BLOCKER")));
    assert.ok(warn.some((r) => r.detail === vendor.id), "names the affected vendor");
  });

  await t.test("duplicate ACTIVE sessions and duplicate SESSION_DUE charges are blockers", async () => {
    await db.reset();
    const vendor = await db.fixtures.vendor();
    await assert.rejects(
      db.prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`DROP INDEX "Session_vendorId_active_key"`);
        await tx.$executeRawUnsafe(`DROP INDEX "LedgerEntry_sessionId_session_due_key"`);
        const first = await tx.session.create({ data: { vendorId: vendor.id, status: "ACTIVE" } });
        await tx.session.create({ data: { vendorId: vendor.id, status: "ACTIVE" } });
        await tx.ledgerEntry.createMany({ data: [1, 2].map(() => ({ vendorId: vendor.id, sessionId: first.id, type: "SESSION_DUE", amount: "5.00" })) });
        const rows = await run(tx);
        const blockers = rows.filter((r) => r.finding.startsWith("BLOCKER"));
        assert.deepEqual(blockers.map((r) => r.finding).sort(), [
          "BLOCKER: session with more than one SESSION_DUE ledger entry",
          "BLOCKER: vendor with more than one ACTIVE session",
        ]);
        assert.ok(blockers.every((r) => r.rows === 2n));
        throw new Rollback();
      }),
      Rollback,
    );
    const [{ n }] = await db.prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM pg_indexes WHERE indexname IN ('Session_vendorId_active_key','LedgerEntry_sessionId_session_due_key')`);
    assert.equal(n, 2, "the unique indexes survive the rolled-back experiment");
    assert.equal(await db.prisma.session.count(), 0);
  });

  await t.test("the checks write nothing", async () => {
    await db.reset();
    await db.fixtures.vendor({ balance: "3.00" });
    const stamp = () => db.prisma.$queryRawUnsafe(`SELECT (SELECT count(*) FROM "Vendor")::int v, (SELECT count(*) FROM "LedgerEntry")::int l, (SELECT count(*) FROM "Session")::int s, (SELECT sum(balance) FROM "Vendor")::text b`);
    const before = JSON.stringify(await stamp());
    await run(db.prisma);
    assert.equal(JSON.stringify(await stamp()), before);
    assert.ok(!/\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE)\b/i.test(SQL.replace(/--.*$/gm, "")), "the script contains no write statements");
  });
});
