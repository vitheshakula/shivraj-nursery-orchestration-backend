// Exact money, issue-time price snapshots and FIFO billing, against a real PostgreSQL (disposable container).
// Opt-in: skipped unless scripts/test-db/up.ps1 has provisioned the database.
// Persisted amounts are read back as PostgreSQL text and compared as Decimals, never as JS floats.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");
const { skipReason, openTestDatabase } = require("../test-support/test-db.js");
const { createHold, waitUntil, rowLockWaiters, withHook } = require("../test-support/concurrency.js");

const skip = skipReason();
const uuid = () => crypto.randomUUID();
const json = (value) => JSON.parse(JSON.stringify(value));

test("Exact money on real PostgreSQL", { skip }, async (t) => {
  const db = await openTestDatabase();
  t.after(() => db.close());
  require("reflect-metadata");
  const { Prisma } = require("@prisma/client");
  const D = (value) => new Prisma.Decimal(value);
  const { SessionsService } = require("../src/modules/sessions/sessions.service.ts");
  const { PaymentsService } = require("../src/modules/payments/payments.service.ts");
  const { PlantsService } = require("../src/modules/plants/plants.service.ts");
  const { VendorService } = require("../src/modules/vendors/vendor.service.ts");
  const { AnalyticsService } = require("../src/modules/analytics/analytics.service.ts");
  const { ReconciliationService } = require("../src/modules/reconciliation/reconciliation.service.ts");
  const { ContentService } = require("../src/modules/content/content.service.ts");
  const { canonicalPayloadHash } = require("../src/common/idempotency/idempotency.util.ts");

  const sessionsFor = (client = db.prisma) => new SessionsService(client);
  const paymentsFor = (client = db.prisma) => new PaymentsService(client);
  const plantsFor = (client = db.prisma) => new PlantsService(client);
  const hooked = (make, model, operation, before) => make(withHook(db.createPrisma(), model, operation, before));
  const settle = (promise) => {
    const box = { done: false };
    box.promise = promise.then(
      (value) => ((box.done = true), { status: "fulfilled", value }),
      (reason) => ((box.done = true), { status: "rejected", reason }),
    );
    return box;
  };
  const domain = (code, status) => (error) => error.code === code && error.getStatus() === status;

  // Exact persisted values: PostgreSQL's own text form, parsed as a Decimal.
  const stored = async (table, column, id) => {
    const [row] = await db.prisma.$queryRawUnsafe(`SELECT "${column}"::text AS v FROM "${table}" WHERE id = $1`, id);
    return row?.v == null ? null : D(row.v);
  };
  const balanceOf = (vendor) => stored("Vendor", "balance", vendor.id);
  const expectExact = (actual, expected, label) => {
    assert.ok(actual !== null, `${label}: no value`);
    assert.equal(actual.equals(D(expected)), true, `${label}: expected ${expected}, stored ${actual.toString()}`);
  };
  const ledgerSum = async (vendor) => {
    const [row] = await db.prisma.$queryRawUnsafe(`SELECT coalesce(sum("amount"), 0)::text AS v FROM "LedgerEntry" WHERE "vendorId" = $1`, vendor.id);
    return D(row.v);
  };
  const ledgerAgrees = async (vendor) => {
    const [row] = await db.prisma.$queryRawUnsafe(
      `SELECT v."balance"::numeric = coalesce((SELECT sum(l."amount") FROM "LedgerEntry" l WHERE l."vendorId" = v.id), 0)::numeric AS ok FROM "Vendor" v WHERE v.id = $1`,
      vendor.id,
    );
    return row.ok;
  };
  const dueOf = async (session) => {
    const [row] = await db.prisma.$queryRawUnsafe(`SELECT "amount"::text AS v FROM "LedgerEntry" WHERE "sessionId" = $1 AND "type" = 'SESSION_DUE'`, session.id);
    return row ? D(row.v) : null;
  };

  /** Two staff users, a vendor, one plant at `price` and an ACTIVE session. Opening balance is a ledger entry too. */
  async function world({ balance = 0, price = 25, stock = 1000000 } = {}) {
    await db.reset();
    const user = await db.fixtures.user();
    const userB = await db.fixtures.user();
    const vendor = await db.fixtures.vendor({ balance });
    if (balance !== 0) {
      await db.prisma.ledgerEntry.create({ data: { vendorId: vendor.id, type: "BALANCE_ADJUSTMENT", amount: balance, notes: "opening" } });
    }
    const category = await db.prisma.category.create({ data: { name: `Category ${uuid()}` } });
    const newPlant = (name, unit, qty = stock) => db.prisma.plant.create({ data: { name, categoryId: category.id, vendorPrice: unit, currentStock: qty } });
    const plant = await newPlant("Plant", price);
    const session = await db.prisma.session.create({ data: { vendorId: vendor.id, status: "ACTIVE", createdBy: user.id } });
    return { user, userB, vendor, category, plant, session, newPlant };
  }
  const issue = (w, qty, plant = w.plant, requestId, service = sessionsFor(), session = w.session) =>
    service.issueItems(session.id, { items: [{ plantId: plant.id, quantity: qty }], ...(requestId ? { requestId } : {}) }, w.user.id);
  const giveBack = (w, qty, plant = w.plant, condition = "GOOD") =>
    sessionsFor().returnItems(w.session.id, { items: [{ plantId: plant.id, quantity: qty, condition }] }, w.user.id);
  const close = (w, requestId, service = sessionsFor()) => service.closeSession(w.session.id, { ...(requestId ? { requestId } : {}) }, w.user.id);
  const pay = (w, amount, requestId, service = paymentsFor(), actor = w.user) =>
    service.create({ vendorId: w.vendor.id, amount, mode: "CASH", ...(requestId ? { requestId } : {}) }, actor.id);
  const setPrice = (w, plant, price) => plantsFor().update(plant.id, { vendorPrice: price }, w.user.id);

  /** A pre-snapshot ("legacy") issue row: only possible by disabling the insert trigger. */
  async function legacyIssue(w, quantity, plant = w.plant, session = w.session) {
    const id = uuid();
    await db.prisma.$transaction([
      db.prisma.$executeRawUnsafe(`ALTER TABLE "IssueItem" DISABLE TRIGGER "IssueItem_require_unit_price"`),
      db.prisma.$executeRawUnsafe(
        `INSERT INTO "IssueItem" ("id", "sessionId", "plantId", "quantity", "updatedAt") VALUES ($1, $2, $3, $4, now())`,
        id,
        session.id,
        plant.id,
        quantity,
      ),
      db.prisma.$executeRawUnsafe(`ALTER TABLE "IssueItem" ENABLE TRIGGER "IssueItem_require_unit_price"`),
    ]);
    return id;
  }

  // T1 / T3 -----------------------------------------------------------------------------------
  await t.test("T1/T3 fractional payments settle exactly: 0.30 - 0.10 - 0.20 is exactly 0.00 and agrees with the ledger", async () => {
    const w = await world({ balance: 0.3 });
    await pay(w, 0.1);
    await pay(w, 0.2); // with floats the balance is 0.19999999999999998 and this is wrongly refused
    expectExact(await balanceOf(w.vendor), "0.00", "vendor balance");
    expectExact(await ledgerSum(w.vendor), "0.00", "ledger sum");
    assert.equal(await ledgerAgrees(w.vendor), true);
    const rows = await db.prisma.$queryRawUnsafe(`SELECT "amount"::text AS v FROM "Payment" WHERE "vendorId" = $1 ORDER BY "createdAt"`, w.vendor.id);
    assert.deepEqual(rows.map((r) => D(r.v).toFixed(2)).sort(), ["0.10", "0.20"]);
  });

  await t.test("T3 many fractional payments leave no residue", async () => {
    const w = await world({ balance: 1 });
    for (let i = 0; i < 10; i += 1) await pay(w, 0.1);
    expectExact(await balanceOf(w.vendor), "0.00", "vendor balance after ten payments of 0.10");
    assert.equal(await ledgerAgrees(w.vendor), true);
    await assert.rejects(pay(w, 0.01), domain("OVERPAYMENT_NOT_ALLOWED", 400));
  });

  // T2 ------------------------------------------------------------------------------------------
  await t.test("T2 amounts with more than two decimals are rejected by the service and change nothing", async () => {
    const w = await world({ balance: 100 });
    for (const bad of [0.001, 10.005, "1.234", 0.1 + 0.2]) {
      await assert.rejects(pay(w, bad), (error) => error.getStatus() === 400, `reject ${bad}`);
    }
    expectExact(await balanceOf(w.vendor), "100", "vendor balance");
    assert.equal(await db.prisma.payment.count(), 0);
    await assert.rejects(setPrice(w, w.plant, 12.345), (error) => error.getStatus() === 400);
    await assert.rejects(setPrice(w, w.plant, 100000), (error) => error.getStatus() === 400);
    expectExact(await stored("Plant", "vendorPrice", w.plant.id), "25", "plant price");
  });

  // T4 ------------------------------------------------------------------------------------------
  await t.test("T4 overpayment is refused exactly at the cent, including two concurrent payments", async () => {
    const w = await world({ balance: 100 });
    await assert.rejects(pay(w, 100.01), domain("OVERPAYMENT_NOT_ALLOWED", 400));
    expectExact(await balanceOf(w.vendor), "100", "balance unchanged");
    const results = await Promise.all([60, 60].map((amount) => settle(pay(w, amount, uuid())).promise));
    assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    expectExact(await balanceOf(w.vendor), "40", "balance after exactly one 60");
    assert.equal(await db.prisma.payment.count(), 1);
    await pay(w, 40);
    expectExact(await balanceOf(w.vendor), "0", "balance cleared");
  });

  // T5 ------------------------------------------------------------------------------------------
  await t.test("T5 a price change after issue does not change the bill", async () => {
    const w = await world();
    await issue(w, 10);
    await setPrice(w, w.plant, 30);
    const closed = await close(w);
    assert.equal(closed.totalBill, 250);
    expectExact(await dueOf(w.session), "250", "SESSION_DUE");
    expectExact(await balanceOf(w.vendor), "250", "vendor balance");
    const [row] = await db.prisma.$queryRawUnsafe(`SELECT "unitPrice"::text AS v FROM "IssueItem" WHERE "sessionId" = $1`, w.session.id);
    expectExact(D(row.v), "25", "snapshot");
  });

  // T6 ------------------------------------------------------------------------------------------
  await t.test("T6 a price change after closure leaves the summary, vendor history and analytics unchanged", async () => {
    const w = await world();
    await issue(w, 10);
    await close(w);
    await setPrice(w, w.plant, 99);
    const summary = json(await sessionsFor().getSessionSummary(w.session.id));
    assert.equal(summary.totalBill, 250);
    assert.equal(summary.billSource, "LEDGER");
    assert.equal(summary.plants[0].unitPrice, 25);
    assert.equal(summary.plants[0].total, 250);
    const history = json(await new VendorService(db.prisma).getSessionHistory(w.vendor.id));
    assert.equal(history[0].totalBill, 250);
    const analytics = new AnalyticsService(db.prisma);
    assert.equal(json(await analytics.getMonthlySales())[0].revenue, 250);
    assert.equal(json(await analytics.getVendorPerformance())[0].lifetimeRevenue, 250);
    assert.equal(json(await analytics.getDashboardSummary()).totalSales, 250);
    expectExact(await dueOf(w.session), "250", "SESSION_DUE");
  });

  // T7 / T8 / T9 -----------------------------------------------------------------------------------
  await t.test("T7 the same plant issued at two prices in one session bills each lot at its own price", async () => {
    const w = await world();
    await issue(w, 10);
    await setPrice(w, w.plant, 30);
    await issue(w, 10);
    const active = json(await sessionsFor().getSessionSummary(w.session.id));
    assert.equal(active.totalBill, 550);
    assert.equal(active.billSource, "SNAPSHOT");
    assert.equal(active.plants[0].unitPriceBasis, "AVERAGE");
    assert.equal(active.plants[0].unitPrice, 27.5);
    assert.deepEqual(active.plants[0].priceBreakdown, [
      { unitPrice: 25, quantity: 10, total: 250 },
      { unitPrice: 30, quantity: 10, total: 300 },
    ]);
    const closed = await close(w);
    assert.equal(closed.totalBill, 550);
    expectExact(await dueOf(w.session), "550", "SESSION_DUE");
  });

  await t.test("T8 FIFO: 10 at 25, 10 at 30, 12 returned bills 8 at 30 = 240", async () => {
    const w = await world();
    await issue(w, 10);
    await setPrice(w, w.plant, 30);
    await issue(w, 10);
    await giveBack(w, 12);
    const closed = await close(w);
    assert.equal(closed.totalBill, 240);
    expectExact(await dueOf(w.session), "240", "SESSION_DUE");
    expectExact(await balanceOf(w.vendor), "240", "vendor balance");
    assert.equal(closed.plants[0].unitPriceBasis, "SINGLE");
    assert.equal(closed.plants[0].unitPrice, 30);
    assert.equal(await ledgerAgrees(w.vendor), true);
  });

  await t.test("T9 repeated partial returns allocate cumulatively, and later issues join the back of the queue", async () => {
    const w = await world();
    await issue(w, 10);
    await setPrice(w, w.plant, 30);
    await issue(w, 10);
    await giveBack(w, 4);
    assert.equal(json(await sessionsFor().getSessionSummary(w.session.id)).totalBill, 450); // 6x25 + 10x30
    await giveBack(w, 4);
    assert.equal(json(await sessionsFor().getSessionSummary(w.session.id)).totalBill, 350); // 2x25 + 10x30
    await setPrice(w, w.plant, 40);
    await issue(w, 5);
    await giveBack(w, 4);
    const closed = await close(w); // returned 12 of 25: 8x30 + 5x40
    assert.equal(closed.totalBill, 440);
    expectExact(await dueOf(w.session), "440", "SESSION_DUE");
  });

  await t.test("T9 lot order follows lotSeq even when every createdAt is identical", async () => {
    const w = await world();
    await issue(w, 10);
    await setPrice(w, w.plant, 30);
    await issue(w, 10);
    await db.prisma.$executeRawUnsafe(`UPDATE "IssueItem" SET "createdAt" = TIMESTAMP '2026-01-01 00:00:00'`);
    const rows = await db.prisma.issueItem.findMany({ where: { sessionId: w.session.id }, orderBy: { lotSeq: "asc" } });
    assert.deepEqual(rows.map((r) => r.unitPrice.toFixed(2)), ["25.00", "30.00"]);
    assert.ok(rows[0].lotSeq < rows[1].lotSeq);
    await giveBack(w, 12);
    assert.equal(json(await sessionsFor().getSessionSummary(w.session.id)).totalBill, 240);
  });

  // T10 -----------------------------------------------------------------------------------------
  await t.test("T10 an issue racing a price change snapshots a price from a valid serial order", async () => {
    // Order A: the issue holds the plant row; the price change must wait and the snapshot is the old price.
    let w = await world();
    let hold = createHold("issue holds the plant row");
    const first = settle(issue(w, 5, w.plant, undefined, hooked(sessionsFor, "issueItem", "createMany", () => hold.pass())));
    await waitUntil(() => hold.arrivals >= 1, { label: "issue paused after locking the plant" });
    const change = settle(setPrice(w, w.plant, 30));
    await waitUntil(async () => change.done || (await rowLockWaiters(db.prisma)) >= 1, { label: "price change blocked on the plant row" });
    assert.equal(change.done, false, "the price change must wait for the issue's row lock");
    hold.release();
    assert.equal((await first.promise).status, "fulfilled");
    assert.equal((await change.promise).status, "fulfilled");
    let [row] = await db.prisma.$queryRawUnsafe(`SELECT "unitPrice"::text AS v FROM "IssueItem" WHERE "sessionId" = $1`, w.session.id);
    expectExact(D(row.v), "25", "snapshot taken before the price change");
    expectExact(await stored("Plant", "vendorPrice", w.plant.id), "30", "new current price");

    // Order B: the price change commits first; the issue then sees the new price.
    w = await world();
    hold = createHold("issue waits before touching the plant");
    const second = settle(issue(w, 5, w.plant, undefined, hooked(sessionsFor, "plant", "update", () => hold.pass())));
    await waitUntil(() => hold.arrivals >= 1, { label: "issue paused before the plant update" });
    await setPrice(w, w.plant, 30);
    hold.release();
    assert.equal((await second.promise).status, "fulfilled");
    [row] = await db.prisma.$queryRawUnsafe(`SELECT "unitPrice"::text AS v FROM "IssueItem" WHERE "sessionId" = $1`, w.session.id);
    expectExact(D(row.v), "30", "snapshot taken after the price change");
  });

  // T11 -----------------------------------------------------------------------------------------
  await t.test("T11 a legacy closed session keeps its ledger charge and never shows reconstructed prices", async () => {
    const w = await world({ price: 99 });
    await legacyIssue(w, 10);
    await db.prisma.ledgerEntry.create({ data: { vendorId: w.vendor.id, sessionId: w.session.id, type: "SESSION_DUE", amount: 321.5, notes: "historical" } });
    await db.prisma.vendor.update({ where: { id: w.vendor.id }, data: { balance: 321.5 } });
    await db.prisma.session.update({ where: { id: w.session.id }, data: { status: "CLOSED", closedAt: new Date() } });

    const summary = json(await sessionsFor().getSessionSummary(w.session.id));
    assert.equal(summary.totalBill, 321.5);
    assert.equal(summary.billSource, "LEDGER");
    assert.equal(summary.totalSold, 10);
    assert.deepEqual(
      [summary.plants[0].unitPrice, summary.plants[0].total, summary.plants[0].unitPriceBasis],
      [null, null, "UNKNOWN"],
      "the current price of 99 must not be presented as history",
    );
    const history = json(await new VendorService(db.prisma).getSessionHistory(w.vendor.id));
    assert.equal(history[0].totalBill, 321.5);
    assert.equal(json(await new AnalyticsService(db.prisma).getMonthlySales())[0].revenue, 321.5);
    expectExact(await dueOf(w.session), "321.5", "historical charge untouched");
  });

  await t.test("T11 a closed session with no charge is reported as unavailable, not repriced or repaired", async () => {
    const w = await world({ price: 99 });
    await legacyIssue(w, 10);
    await db.prisma.session.update({ where: { id: w.session.id }, data: { status: "CLOSED", closedAt: new Date() } });
    const summary = json(await sessionsFor().getSessionSummary(w.session.id));
    assert.equal(summary.totalBill, null);
    assert.equal(summary.billSource, "UNAVAILABLE");
    assert.equal(await db.prisma.ledgerEntry.count({ where: { sessionId: w.session.id } }), 0, "no charge is invented");
  });

  // T12 -----------------------------------------------------------------------------------------
  await t.test("T12 a legacy active session with unknown prices cannot be closed and nothing is billed", async () => {
    const w = await world({ price: 25 });
    await legacyIssue(w, 10);
    const active = json(await sessionsFor().findActiveSessions());
    assert.equal(active[0].totalBill, null, "no partial or current-price total");
    const summary = json(await sessionsFor().getSessionSummary(w.session.id));
    assert.equal(summary.totalBill, null);
    assert.equal(summary.plants[0].unitPrice, null);
    await assert.rejects(close(w, uuid()), (error) => {
      assert.ok(domain("ISSUE_PRICE_UNKNOWN", 409)(error));
      assert.ok(JSON.stringify(error.getResponse()).includes(w.plant.id), "names the plant to resolve");
      return true;
    });
    assert.equal((await db.prisma.session.findUnique({ where: { id: w.session.id } })).status, "ACTIVE");
    assert.equal(await db.prisma.ledgerEntry.count({ where: { sessionId: w.session.id } }), 0);
    expectExact(await balanceOf(w.vendor), "0", "balance unchanged");
    assert.equal(await db.prisma.idempotencyRecord.count(), 0, "a rejected close leaves no replay record");
  });

  await t.test("T12 unknown legacy units that are all returned leave a knowable bill from priced lots", async () => {
    const w = await world({ price: 25 });
    await legacyIssue(w, 10);
    await giveBack(w, 10);
    await setPrice(w, w.plant, 30);
    await issue(w, 5);
    const closed = await close(w);
    assert.equal(closed.totalBill, 150);
    expectExact(await dueOf(w.session), "150", "SESSION_DUE");
    // ...but returning only some of the unknown units keeps the bill unknowable.
    const x = await world({ price: 25 });
    await legacyIssue(x, 10);
    await setPrice(x, x.plant, 30);
    await issue(x, 5);
    await giveBack(x, 3);
    await assert.rejects(close(x), domain("ISSUE_PRICE_UNKNOWN", 409));
  });

  // T13 -----------------------------------------------------------------------------------------
  await t.test("T13 every monetary field in every response is a JSON number or null, never a string", async () => {
    const MONEY_KEYS = new Set([
      "balance", "amount", "vendorPrice", "retailPrice", "unitPrice", "total", "totalBill", "totalSales", "revenue",
      "vendorBalance", "todayCollections", "totalOutstanding", "lifetimeRevenue", "currentOutstandingBalance",
      "storedBalance", "ledgerDerivedBalance", "discrepancy",
    ]);
    const walk = (value, path, seen) => {
      if (Array.isArray(value)) return value.forEach((v, i) => walk(v, `${path}[${i}]`, seen));
      if (value && typeof value === "object") {
        for (const [key, inner] of Object.entries(value)) {
          if (MONEY_KEYS.has(key)) {
            assert.ok(inner === null || typeof inner === "number", `${path}.${key} must be a number or null, got ${typeof inner} ${JSON.stringify(inner)}`);
            seen.n += 1;
          }
          walk(inner, `${path}.${key}`, seen);
        }
      }
    };
    const w = await world({ balance: 0.3, price: 25 });
    await db.prisma.plant.update({ where: { id: w.plant.id }, data: { retailPrice: 40.5, stockStatus: "TRACKED", currentStock: 1 } });
    await issue(w, 4);
    await setPrice(w, w.plant, 30);
    await issue(w, 3);
    await giveBack(w, 2);
    // A second vendor with a closed session, so analytics and history have billed revenue to report.
    const vendor2 = await db.fixtures.vendor({ balance: 0 });
    const session2 = await db.prisma.session.create({ data: { vendorId: vendor2.id, status: "ACTIVE", createdBy: w.user.id } });
    await sessionsFor().issueItems(session2.id, { items: [{ plantId: w.plant.id, quantity: 2 }] }, w.user.id);
    await sessionsFor().closeSession(session2.id, {}, w.user.id);
    await db.prisma.publicPlantProfile.create({ data: { plantId: w.plant.id, slug: `plant-${uuid().slice(0, 8)}` } });
    const vendors = new VendorService(db.prisma);
    const plants = plantsFor(db.prisma);
    const sessions = sessionsFor(db.prisma);
    const analytics = new AnalyticsService(db.prisma);
    const reconciliation = new ReconciliationService(db.prisma);
    const content = new ContentService(db.prisma);

    const surfaces = {
      "plants.create": () => plants.create({ name: "New", categoryId: w.category.id, vendorPrice: D("12.50"), retailPrice: D("20"), initialStock: 1 }, w.user.id),
      "plants.createNoRetail": () => plants.create({ name: "New2", categoryId: w.category.id, vendorPrice: 5 }, w.user.id),
      "plants.findAll": () => plants.findAll(1, 50),
      "plants.findOne": () => plants.findOne(w.plant.id),
      "plants.update": () => plants.update(w.plant.id, { retailPrice: null }, w.user.id),
      "plants.stockSummary": () => plants.getStockSummary(),
      "plants.lowStock": () => plants.getLowStockItems(5),
      "vendors.create": () => vendors.create({ name: "V", phone: "1" }, w.user.id),
      "vendors.findAll": () => vendors.findAll(),
      "vendors.findOne": () => vendors.findOne(w.vendor.id),
      "vendors.update": () => vendors.update(w.vendor.id, { name: "V2", phone: "2" }, w.user.id),
      "vendors.history": () => vendors.getSessionHistory(w.vendor.id),
      "vendors.ledger": () => vendors.getLedgerHistory(w.vendor.id),
      "vendors.payments": () => vendors.getPaymentTimeline(w.vendor.id),
      "payments.create": () => paymentsFor(db.prisma).create({ vendorId: w.vendor.id, amount: 0.1, mode: "CASH" }, w.user.id),
      "payments.byVendor": () => paymentsFor(db.prisma).findByVendor(w.vendor.id),
      "sessions.active": () => sessions.findActiveSessions(),
      "sessions.summary": () => sessions.getSessionSummary(w.session.id),
      "analytics.dashboard": () => analytics.getDashboardSummary(),
      "analytics.monthly": () => analytics.getMonthlySales(),
      "analytics.vendorPerformance": () => analytics.getVendorPerformance(),
      "analytics.operational": () => analytics.getOperationalReport(),
      "analytics.insights": () => analytics.getOperationalInsights(7, 5, 0),
      "reconciliation.balances": () => reconciliation.getBalanceReconciliation(),
      "reconciliation.history": () => reconciliation.getAdjustmentHistory(),
      "content.profiles": () => content.listPublicPlantProfiles(),
      "content.profile": async () => content.findPublicPlantProfile((await db.prisma.publicPlantProfile.findFirst()).id),
      "sessions.close": () => sessions.closeSession(w.session.id, {}, w.user.id),
    };
    const minimum = {
      "plants.create": 2, "plants.findAll": 2, "plants.findOne": 2, "plants.stockSummary": 2, "vendors.findAll": 1,
      "vendors.findOne": 1, "vendors.ledger": 1, "vendors.payments": 0, "payments.create": 2, "sessions.active": 2,
      "sessions.summary": 6, "analytics.operational": 3, "reconciliation.balances": 4, "content.profiles": 2, "sessions.close": 6,
      "analytics.dashboard": 1, "analytics.vendorPerformance": 2, "analytics.monthly": 1, "vendors.history": 1,
    };
    for (const [name, call] of Object.entries(surfaces)) {
      const response = json(await call());
      const seen = { n: 0 };
      walk(response, name, seen);
      assert.ok(seen.n >= (minimum[name] ?? 0), `${name} exposed only ${seen.n} money fields; the scan would be vacuous`);
    }
    // Null stays null.
    assert.equal(json(await plants.findOne(w.plant.id)).retailPrice, null);
  });

  // T14 -----------------------------------------------------------------------------------------
  await t.test("T14 payment and close replays return the same numbers as the original, from numeric JSON", async () => {
    const w = await world({ balance: 100.5 });
    const requestId = uuid();
    const first = await pay(w, 40.25, requestId);
    assert.equal(typeof first.amount, "number");
    assert.equal(typeof first.vendorBalance, "number");
    assert.equal(first.vendorBalance, 60.25);
    const replay = await pay(w, 40.25, requestId);
    assert.deepEqual(replay, json(first));
    assert.deepEqual(await pay(w, "40.25", requestId), json(first), "the same accepted value in another notation is the same request");
    assert.deepEqual(await pay(w, "40.250", requestId), json(first));
    assert.equal(await db.prisma.payment.count(), 1);
    const [record] = await db.prisma.$queryRawUnsafe(
      `SELECT "payloadHash", jsonb_typeof(response->'payment'->'amount') AS amount_type, jsonb_typeof(response->'updatedVendor'->'balance') AS balance_type FROM "IdempotencyRecord" WHERE "requestId" = $1`,
      requestId,
    );
    assert.deepEqual([record.amount_type, record.balance_type], ["number", "number"]);
    assert.equal(
      record.payloadHash,
      canonicalPayloadHash("PAYMENT_CREATE", { vendorId: w.vendor.id, amount: 40.25, mode: "CASH" }),
      "the intent hash keeps the JSON-number form used before the Decimal change",
    );
    await assert.rejects(pay(w, 40.26, requestId), domain("REQUEST_ID_REUSED", 409));

    const closeId = uuid();
    await issue(w, 4);
    const closed = await close(w, closeId);
    const closedReplay = await close(w, closeId);
    assert.deepEqual(closedReplay, json(closed));
    assert.equal(typeof closed.totalBill, "number");
    const [closeRecord] = await db.prisma.$queryRawUnsafe(
      `SELECT jsonb_typeof(response->'summary'->'totalBill') AS bill, jsonb_typeof(response->'updatedVendor'->'balance') AS balance FROM "IdempotencyRecord" WHERE "requestId" = $1`,
      closeId,
    );
    assert.deepEqual([closeRecord.bill, closeRecord.balance], ["number", "number"]);
    expectExact(await dueOf(w.session), "100", "one charge only");
  });

  await t.test("T14 legacy idempotency records still get the approved 409 and no money moves", async () => {
    const w = await world({ balance: 50 });
    const requestId = uuid();
    await db.prisma.idempotencyRecord.create({ data: { requestId, operation: "PAYMENT_CREATE", response: { payment: { amount: 5 }, updatedVendor: { balance: 45 } } } });
    await assert.rejects(pay(w, 5, requestId), domain("REQUEST_ID_REUSED", 409));
    expectExact(await balanceOf(w.vendor), "50", "balance unchanged");
  });

  // T15 -----------------------------------------------------------------------------------------
  await t.test("T15 a failure part-way through payment, issue or close leaves money and stock untouched", async () => {
    const boom = () => {
      throw new Error("forced failure");
    };
    const w = await world({ balance: 100 });
    await assert.rejects(pay(w, 10, uuid(), hooked(paymentsFor, "ledgerEntry", "create", boom)), /forced failure/);
    expectExact(await balanceOf(w.vendor), "100", "payment rolled back");
    assert.equal(await db.prisma.payment.count(), 0);

    await assert.rejects(issue(w, 5, w.plant, uuid(), hooked(sessionsFor, "inventoryMovement", "createMany", boom)), /forced failure/);
    assert.equal(await db.prisma.issueItem.count(), 0);
    assert.equal((await db.prisma.plant.findUnique({ where: { id: w.plant.id } })).currentStock, 1000000);

    await issue(w, 5);
    await assert.rejects(close(w, uuid(), hooked(sessionsFor, "ledgerEntry", "create", boom)), /forced failure/);
    expectExact(await balanceOf(w.vendor), "100", "close rolled back");
    assert.equal((await db.prisma.session.findUnique({ where: { id: w.session.id } })).status, "ACTIVE");
    assert.equal(await dueOf(w.session), null);
    assert.equal(await db.prisma.idempotencyRecord.count(), 0);
  });

  // T16 -----------------------------------------------------------------------------------------
  await t.test("T16 money range: the aggregate session value cannot pass 9,999,999,999.99 and the boundary itself is allowed", async () => {
    const rangeError = domain("MONEY_RANGE_EXCEEDED", 422);
    const w = await world();
    const big = await w.newPlant("Big A", 99999.99);
    const big2 = await w.newPlant("Big B", 99999.99);
    const headroom = await w.newPlant("Headroom", 999.99);
    const penny = await w.newPlant("Penny", 0.01);
    await issue(w, 100000, big); // 9,999,999,000.00 is valid on its own
    await assert.rejects(issue(w, 100, big2), rangeError); // would add 9,999,900.00 and pass the maximum
    assert.equal(await db.prisma.issueItem.count({ where: { plantId: big2.id } }), 0);
    assert.equal((await db.prisma.plant.findUnique({ where: { id: big2.id } })).currentStock, 1000000, "stock untouched");
    await issue(w, 1, headroom); // 9,999,999,999.99 exactly: the maximum itself is valid
    await assert.rejects(issue(w, 1, penny), rangeError);
    const summary = json(await sessionsFor().getSessionSummary(w.session.id));
    assert.equal(summary.totalBill, 9999999999.99);
    const closed = await close(w);
    assert.equal(closed.totalBill, 9999999999.99);
    expectExact(await dueOf(w.session), "9999999999.99", "SESSION_DUE at the maximum");
    expectExact(await balanceOf(w.vendor), "9999999999.99", "balance at the maximum");
  });

  await t.test("T16 cumulative quantity per plant per session is capped at the single-line maximum", async () => {
    const w = await world();
    await issue(w, 100000);
    await assert.rejects(issue(w, 1), domain("QUANTITY_RANGE_EXCEEDED", 422));
    assert.equal(await db.prisma.issueItem.count(), 1);
    // The whole outstanding quantity can always be returned in one valid line.
    await giveBack(w, 100000);
    const closed = await close(w);
    assert.equal(closed.totalBill, 0);
  });

  await t.test("T16 a bill that would push the vendor balance past the maximum is refused with nothing changed", async () => {
    const w = await world({ balance: 9999999990 });
    await issue(w, 2); // bill 50.00
    await assert.rejects(close(w, uuid()), domain("MONEY_RANGE_EXCEEDED", 422));
    assert.equal((await db.prisma.session.findUnique({ where: { id: w.session.id } })).status, "ACTIVE");
    assert.equal(await dueOf(w.session), null);
    expectExact(await balanceOf(w.vendor), "9999999990", "balance unchanged");
    assert.equal(await db.prisma.idempotencyRecord.count(), 0);
    await pay(w, 100);
    const closed = await close(w); // 9,999,999,890 + 50 fits
    assert.equal(closed.vendorBalance, 9999999940);
  });

  // T17 -----------------------------------------------------------------------------------------
  await t.test("T17 balance equals the ledger exactly after a representative mix of fractional billing and payments", async () => {
    const w = await world({ balance: 12.34 });
    const cheap = await w.newPlant("Cheap", 0.1);
    const odd = await w.newPlant("Odd", 33.33);
    await issue(w, 7, cheap);
    await issue(w, 3, odd);
    await giveBack(w, 2, cheap);
    await pay(w, 0.1);
    await pay(w, 12.24);
    const closed = await close(w);
    assert.equal(closed.totalBill, 100.49); // 5 x 0.10 + 3 x 33.33
    expectExact(await dueOf(w.session), "100.49", "SESSION_DUE");
    expectExact(await balanceOf(w.vendor), "100.49", "balance");
    assert.equal(await ledgerAgrees(w.vendor), true);
    await pay(w, 100.49);
    expectExact(await balanceOf(w.vendor), "0", "settled");
    assert.equal(await ledgerAgrees(w.vendor), true);
    const drift = json(await new ReconciliationService(db.prisma).getBalanceReconciliation());
    assert.deepEqual(drift.map((d) => [d.hasDrift, d.discrepancy]), drift.map(() => [false, 0]));
  });
});
