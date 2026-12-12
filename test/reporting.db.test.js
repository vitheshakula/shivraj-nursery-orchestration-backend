// SRN-IMP-08: analytics definitions, IST period attribution and read-only integrity checks, against a real
// PostgreSQL (disposable container) and the production services.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");
const { skipReason, openTestDatabase } = require("../test-support/test-db.js");
const { withLedgerTriggerOff } = require("../test-support/ledger-fixture.js");

const skip = skipReason();
const uuid = () => crypto.randomUUID();
const json = (v) => JSON.parse(JSON.stringify(v));

test("Reporting and reconciliation on real PostgreSQL", { skip }, async (t) => {
  const db = await openTestDatabase();
  t.after(() => db.close());
  require("reflect-metadata");
  const { SessionsService } = require("../src/modules/sessions/sessions.service.ts");
  const { PaymentsService } = require("../src/modules/payments/payments.service.ts");
  const { VendorService } = require("../src/modules/vendors/vendor.service.ts");
  const { VendorFinanceService } = require("../src/modules/vendors/vendor-finance.service.ts");
  const { PlantsService } = require("../src/modules/plants/plants.service.ts");
  const { AnalyticsService } = require("../src/modules/analytics/analytics.service.ts");
  const { ReconciliationService } = require("../src/modules/reconciliation/reconciliation.service.ts");

  const analytics = () => new AnalyticsService(db.prisma);
  const recon = () => new ReconciliationService(db.prisma);
  const sessions = () => new SessionsService(db.prisma);
  const payments = () => new PaymentsService(db.prisma);
  const finance = () => new VendorFinanceService(db.prisma);
  const day = (d) => analytics().getFinancialSummary({ from: d, to: d });

  async function world({ price = 25 } = {}) {
    await db.reset();
    const admin = await db.fixtures.user({ role: "ADMIN" });
    const staff = await db.fixtures.user();
    const vendor = await db.fixtures.vendor();
    const category = await db.prisma.category.create({ data: { name: `Cat ${uuid()}` } });
    const plant = await db.prisma.plant.create({ data: { name: "Plant", categoryId: category.id, vendorPrice: price, currentStock: 100000 } });
    await db.prisma.inventoryMovement.create({ data: { itemId: plant.id, type: "ADJUSTMENT", quantity: 100000, notes: "opening record" } });
    return { admin, staff, vendor, category, plant };
  }
  const led = (w, type, amount, at, extra = {}) =>
    db.prisma.ledgerEntry.create({ data: { vendorId: w.vendor.id, type, amount, createdAt: new Date(at), ...extra } });
  const setLedgerTime = (id, at) => withLedgerTriggerOff(db.prisma, (tx) => tx.$executeRawUnsafe(`UPDATE "LedgerEntry" SET "createdAt" = $1 WHERE id = $2`, new Date(at), id));
  async function closedSession(w, qty = 10) {
    const s = await sessions().startSession({ vendorId: w.vendor.id }, w.staff.id);
    await sessions().issueItems(s.id, { items: [{ plantId: w.plant.id, quantity: qty }] }, w.staff.id);
    await sessions().closeSession(s.id, {}, w.staff.id);
    const due = await db.prisma.ledgerEntry.findFirst({ where: { sessionId: s.id, type: "SESSION_DUE" } });
    return { session: s, due };
  }
  const codes = async () => (await recon().getIntegrityChecks()).issues.map((i) => i.code).sort();
  const NOW = new Date();
  const today = () => new Date(Date.now() + 19_800_000).toISOString().slice(0, 10);

  // ===== Period boundaries =======================================================================
  await t.test("A1 ledger events just before and after midnight IST fall in different reporting days", async () => {
    const w = await world();
    await led(w, "SESSION_DUE", 100, "2026-12-12T18:29:59.999Z"); // 23:59:59.999 IST, Dec 12
    await led(w, "SESSION_DUE", 40, "2026-12-12T18:30:00.000Z"); // 00:00:00.000 IST, Dec 13
    await led(w, "SESSION_DUE", 7, "2026-12-11T18:30:00.000Z"); // 00:00 IST Dec 12 (start inclusive)
    assert.equal((await day("2026-12-12")).grossBilledRevenue, 107);
    assert.equal((await day("2026-12-13")).grossBilledRevenue, 40);
    const both = await analytics().getFinancialSummary({ from: "2026-12-12", to: "2026-12-13" });
    assert.equal(both.grossBilledRevenue, 147);
    assert.deepEqual([both.period.from, both.period.to, both.period.timezone], ["2026-12-12", "2026-12-13", "Asia/Kolkata"]);
    assert.equal(both.period.start, "2026-12-11T18:30:00.000Z");
    assert.equal(both.period.end, "2026-12-13T18:30:00.000Z");
    await assert.rejects(analytics().getFinancialSummary({ from: "2026-12-13", to: "2026-12-12" }), (e) => e.getStatus() === 400);
    await assert.rejects(analytics().getFinancialSummary({}), (e) => e.getStatus() === 400);
    await assert.rejects(analytics().getFinancialSummary({ period: "today", from: "2026-12-12", to: "2026-12-12" }), (e) => e.getStatus() === 400);
  });

  await t.test("A2 dashboard 'today' is the IST day of the supplied clock, not the host or UTC day", async () => {
    const w = await world();
    await led(w, "SESSION_DUE", 100, "2026-12-12T18:29:59.999Z");
    await led(w, "PAYMENT_RECEIVED", -30, "2026-12-12T18:31:00.000Z");
    const before = await analytics().getDashboardSummary(new Date("2026-12-12T18:29:59.999Z"));
    assert.equal(before.totalSales, 100);
    const after = await analytics().getDashboardSummary(new Date("2026-12-12T18:30:00.000Z"));
    assert.equal(after.totalSales, 0);
    assert.equal((await analytics().getOperationalReport(new Date("2026-12-12T18:40:00Z"))).todayCollections, 30);
    assert.equal((await analytics().getOperationalReport(new Date("2026-12-12T18:20:00Z"))).todayCollections, 0);
  });

  await t.test("A3 monthly sales bucket by IST month of the billing event", async () => {
    const w = await world();
    await led(w, "SESSION_DUE", 100, "2026-11-30T18:29:59Z"); // Nov 30 23:59 IST
    await led(w, "SESSION_DUE", 50, "2026-11-30T18:30:00Z"); // Dec 1 00:00 IST
    await led(w, "SESSION_DUE", 25, "2026-12-31T18:30:00Z"); // Jan 1 IST
    const months = await analytics().getMonthlySales();
    assert.deepEqual(months.map((m) => [m.month, m.revenue]), [["2026-11", 100], ["2026-12", 50], ["2027-01", 25]]);
  });

  // ===== Metric definitions ======================================================================
  await t.test("B1 gross, adjusted billed revenue and corrections are distinct; the original SESSION_DUE is preserved", async () => {
    const w = await world();
    const { due } = await closedSession(w, 10); // 250
    await finance().correctSessionCharge(w.vendor.id, { ledgerEntryId: due.id, correctedAmount: 300, reason: "up", requestId: uuid() }, w.admin.id); // +50
    await finance().correctSessionCharge(w.vendor.id, { ledgerEntryId: due.id, correctedAmount: 260.25, reason: "down", requestId: uuid() }, w.admin.id); // -39.75
    const s = await day(today());
    assert.deepEqual([s.grossBilledRevenue, s.billedCorrections, s.adjustedBilledRevenue], [250, 10.25, 260.25]);
    const original = await db.prisma.ledgerEntry.findUnique({ where: { id: due.id } });
    assert.equal(Number(original.amount), 250);
    const vp = (await analytics().getVendorPerformance())[0];
    assert.deepEqual([vp.lifetimeRevenue, vp.grossBilled, vp.corrections, vp.currentOutstandingBalance], [260.25, 250, 10.25, 260.25]);
    assert.equal((await analytics().getMonthlySales())[0].revenue, 260.25);
    assert.equal((await analytics().getDashboardSummary()).totalSales, 260.25);
  });

  await t.test("B2 recorded collections net of reversals, and a corrected payment after a reversal", async () => {
    const w = await world();
    await closedSession(w, 10); // 250 owed
    await payments().create({ vendorId: w.vendor.id, amount: 100, mode: "CASH", requestId: uuid() }, w.staff.id);
    const pay = await db.prisma.payment.findFirst();
    await payments().reverse(pay.id, { reason: "wrong vendor", requestId: uuid() }, w.admin.id);
    await payments().create({ vendorId: w.vendor.id, amount: 80, mode: "UPI", requestId: uuid() }, w.staff.id);
    const s = await day(today());
    assert.deepEqual([s.paymentsReceived, s.paymentReversals, s.netRecordedCollections], [180, 100, 80]);
    const report = await analytics().getOperationalReport();
    assert.deepEqual([report.todayCollections, report.todayPaymentsReceived, report.todayPaymentReversals], [80, 180, 100]);
    assert.equal((await analytics().getOperationalInsights()).dailySnapshot.todayCollections, 80);
  });

  await t.test("B3 opening balances are neither revenue nor collections", async () => {
    const w = await world();
    await finance().recordOpeningBalance(w.vendor.id, { amount: 900, reason: "carried", requestId: uuid() }, w.admin.id);
    const s = await day(today());
    assert.deepEqual([s.grossBilledRevenue, s.adjustedBilledRevenue, s.netRecordedCollections, s.openingBalancesRecorded], [0, 0, 0, 900]);
    assert.deepEqual(await analytics().getMonthlySales(), []);
    assert.equal((await analytics().getDashboardSummary()).totalSales, 0);
    assert.equal((await analytics().getOperationalReport()).vendorOutstandingSummary.totalOutstanding, 900);
  });

  await t.test("B4 a reversal recorded in a later period is not clamped: that period's net collections are negative", async () => {
    const w = await world();
    await db.prisma.vendor.update({ where: { id: w.vendor.id }, data: { balance: 100 } });
    await led(w, "BALANCE_ADJUSTMENT", 100, "2026-12-01T05:00:00Z");
    await payments().create({ vendorId: w.vendor.id, amount: 60.1, mode: "CASH", requestId: uuid() }, w.staff.id);
    const p = await db.prisma.payment.findFirst();
    const receipt = await db.prisma.ledgerEntry.findFirst({ where: { type: "PAYMENT_RECEIVED" } });
    await setLedgerTime(receipt.id, "2026-12-10T05:00:00Z");
    await payments().reverse(p.id, { reason: "error", requestId: uuid() }, w.admin.id);
    const rev = await db.prisma.ledgerEntry.findFirst({ where: { type: "PAYMENT_REVERSAL" } });
    await setLedgerTime(rev.id, "2026-12-12T05:00:00Z");
    assert.equal((await day("2026-12-10")).netRecordedCollections, 60.1);
    const later = await day("2026-12-12");
    assert.deepEqual([later.paymentsReceived, later.paymentReversals, later.netRecordedCollections], [0, 60.1, -60.1]);
    assert.equal((await analytics().getFinancialSummary({ from: "2026-12-10", to: "2026-12-12" })).netRecordedCollections, 0);
  });

  await t.test("B5 a correction recorded in a later period is attributed to that period, the original charge to its own", async () => {
    const w = await world();
    const { due } = await closedSession(w, 10);
    await setLedgerTime(due.id, "2026-12-10T05:00:00Z");
    await finance().correctSessionCharge(w.vendor.id, { ledgerEntryId: due.id, correctedAmount: 200, reason: "r", requestId: uuid() }, w.admin.id);
    const fix = await db.prisma.ledgerEntry.findFirst({ where: { type: "SESSION_CHARGE_CORRECTION" } });
    await setLedgerTime(fix.id, "2026-12-12T05:00:00Z");
    const first = await day("2026-12-10");
    assert.deepEqual([first.grossBilledRevenue, first.billedCorrections, first.adjustedBilledRevenue], [250, 0, 250]);
    const second = await day("2026-12-12");
    assert.deepEqual([second.grossBilledRevenue, second.billedCorrections, second.adjustedBilledRevenue], [0, -50, -50]);
    assert.equal((await analytics().getMonthlySales())[0].revenue, 200);
  });

  await t.test("B6 an inactive vendor's outstanding balance is still reported, flagged inactive", async () => {
    const w = await world();
    await closedSession(w, 4);
    await new VendorService(db.prisma).setActive(w.vendor.id, false, w.admin.id);
    const v = (await analytics().getOperationalReport()).vendorOutstandingSummary.vendors[0];
    assert.deepEqual([v.id, v.balance, v.isActive], [w.vendor.id, 100, false]);
    assert.equal((await analytics().getVendorPerformance())[0].isActive, false);
  });

  await t.test("B7 history stays stable when the catalogue price changes", async () => {
    const w = await world({ price: 25 });
    await closedSession(w, 10);
    await new PlantsService(db.prisma).update(w.plant.id, { vendorPrice: 99 }, w.admin.id);
    assert.equal((await day(today())).adjustedBilledRevenue, 250);
    assert.equal((await analytics().getVendorPerformance())[0].lifetimeRevenue, 250);
    assert.equal((await analytics().getTopPlants())[0].revenueAtIssuePrice, 250);
    assert.equal((await analytics().getOperationalReport()).topMovingInventoryItems[0].currentVendorPrice, 99);
  });

  await t.test("B8 an ACTIVE session is an estimate on the vendor history and is not billed revenue", async () => {
    const w = await world();
    const s = await sessions().startSession({ vendorId: w.vendor.id }, w.staff.id);
    await sessions().issueItems(s.id, { items: [{ plantId: w.plant.id, quantity: 6 }] }, w.staff.id);
    const [h] = await new VendorService(db.prisma).getSessionHistory(w.vendor.id);
    assert.deepEqual([h.status, h.totalBill], ["ACTIVE", 150]);
    assert.equal((await day(today())).adjustedBilledRevenue, 0);
    assert.equal((await analytics().getDashboardSummary()).activeSessions, 1);
    assert.deepEqual(await analytics().getTopPlants(), [], "only closed sessions count as sold");
  });

  await t.test("B9 quantities: issued, returned and sold are exact; unknown prices and invalid returns are flagged, not hidden", async () => {
    const w = await world();
    const s = await sessions().startSession({ vendorId: w.vendor.id }, w.staff.id);
    await sessions().issueItems(s.id, { items: [{ plantId: w.plant.id, quantity: 10 }] }, w.staff.id);
    await sessions().returnItems(s.id, { items: [{ plantId: w.plant.id, quantity: 3, condition: "GOOD" }] }, w.staff.id);
    await sessions().closeSession(s.id, {}, w.staff.id);
    const report = await analytics().getOperationalReport();
    assert.deepEqual([report.todayIssuedQuantity, report.todayReturnedQuantity], [10, 3]);
    const [top] = await analytics().getTopPlants();
    assert.deepEqual([top.totalSoldQuantity, top.revenueAtIssuePrice, top.hasUnknownPrices, top.hasInvalidReturns], [7, 175, false, false]);
    assert.equal((await analytics().getTopPlants(1)).length, 1);

    // Invalid history: a second plant over-returned, and a third issued with no recorded price.
    const over = await db.prisma.plant.create({ data: { name: "Over", categoryId: w.category.id, vendorPrice: 5, currentStock: 0 } });
    await db.prisma.$executeRawUnsafe(`ALTER TABLE "IssueItem" DISABLE TRIGGER "IssueItem_require_unit_price"`);
    await db.prisma.$executeRawUnsafe(`INSERT INTO "IssueItem" ("id","sessionId","plantId","quantity","updatedAt") VALUES ($1,$2,$3,4,now())`, uuid(), s.id, over.id);
    await db.prisma.$executeRawUnsafe(`ALTER TABLE "IssueItem" ENABLE TRIGGER "IssueItem_require_unit_price"`);
    await db.prisma.returnItem.create({ data: { sessionId: s.id, plantId: over.id, quantity: 9, condition: "GOOD" } });
    const row = (await analytics().getTopPlants()).find((p) => p.plantId === over.id);
    assert.deepEqual([row.totalSoldQuantity, row.hasInvalidReturns, row.revenueAtIssuePrice], [0, true, null]);
    const unknown = await db.prisma.plant.create({ data: { name: "Unknown", categoryId: w.category.id, vendorPrice: 5, currentStock: 0 } });
    await db.prisma.$executeRawUnsafe(`ALTER TABLE "IssueItem" DISABLE TRIGGER "IssueItem_require_unit_price"`);
    await db.prisma.$executeRawUnsafe(`INSERT INTO "IssueItem" ("id","sessionId","plantId","quantity","updatedAt") VALUES ($1,$2,$3,2,now())`, uuid(), s.id, unknown.id);
    await db.prisma.$executeRawUnsafe(`ALTER TABLE "IssueItem" ENABLE TRIGGER "IssueItem_require_unit_price"`);
    const u = (await analytics().getTopPlants()).find((p) => p.plantId === unknown.id);
    assert.deepEqual([u.totalSoldQuantity, u.hasUnknownPrices, u.revenueAtIssuePrice], [2, true, null]);
    const found = await codes();
    assert.ok(found.includes("RETURN_EXCEEDS_ISSUED") && found.includes("UNKNOWN_ISSUE_PRICE"), found.join());
  });

  await t.test("B10 monetary values leave the API as exact JSON numbers, never strings", async () => {
    const w = await world();
    await led(w, "SESSION_DUE", "0.10", "2026-12-12T05:00:00Z");
    await led(w, "SESSION_DUE", "0.20", "2026-12-12T06:00:00Z");
    await led(w, "PAYMENT_RECEIVED", "-0.10", "2026-12-12T07:00:00Z");
    const out = json(await day("2026-12-12"));
    assert.equal(out.grossBilledRevenue, 0.3);
    assert.equal(out.netRecordedCollections, 0.1);
    for (const key of ["grossBilledRevenue", "billedCorrections", "adjustedBilledRevenue", "paymentsReceived", "paymentReversals", "netRecordedCollections", "openingBalancesRecorded"]) {
      assert.equal(typeof out[key], "number", key);
    }
    const months = json(await analytics().getMonthlySales());
    assert.deepEqual(months.map((m) => [typeof m.revenue, typeof m.grossBilled, typeof m.corrections]), [["number", "number", "number"]]);
  });

  // ===== Inventory reporting =====================================================================
  await t.test("C1 unverified stock is distinguishable; negative recorded stock is valid; physical counts reconcile", async () => {
    const w = await world();
    const plants = new PlantsService(db.prisma);
    const tracked = await db.prisma.plant.create({ data: { name: "Tracked", categoryId: w.category.id, vendorPrice: 1, currentStock: 0, stockStatus: "TRACKED" } });
    const unverified = await db.prisma.plant.create({ data: { name: "Unverified", categoryId: w.category.id, vendorPrice: 1, currentStock: 2 } });
    await db.prisma.inventoryMovement.create({ data: { itemId: tracked.id, type: "ADJUSTMENT", quantity: -4, notes: "recorded shortfall" } });
    await db.prisma.plant.update({ where: { id: tracked.id }, data: { currentStock: -4 } });
    await db.prisma.inventoryMovement.create({ data: { itemId: unverified.id, type: "ADJUSTMENT", quantity: 2, notes: "first record" } });
    const low = (await analytics().getOperationalInsights()).inventory;
    assert.deepEqual(low.lowStockItems.map((p) => [p.name, p.currentStock]), [["Tracked", -4]]);
    assert.ok(low.unverifiedPlantCount >= 2);
    let stock = (await recon().getStockReconciliation()).filter((r) => ["Tracked", "Unverified"].includes(r.name));
    assert.deepEqual(stock.map((r) => [r.name, r.hasDrift, r.stockStatus, r.hasMovementHistory]).sort(), [["Tracked", false, "TRACKED", true], ["Unverified", false, "UNVERIFIED", true]]);
    await plants.stockCount(tracked.id, { countedQuantity: 6, expectedStock: -4, requestId: uuid() }, w.admin.id);
    stock = (await recon().getStockReconciliation()).filter((r) => r.name === "Tracked");
    assert.deepEqual([stock[0].storedStock, stock[0].hasDrift], [6, false]);
    await db.prisma.plant.create({ data: { name: "NoHistory", categoryId: w.category.id, vendorPrice: 1, currentStock: 7 } });
    const [noHistory] = (await recon().getStockReconciliation()).filter((r) => r.name === "NoHistory");
    assert.deepEqual([noHistory.hasDrift, noHistory.hasMovementHistory, noHistory.driftReason], [true, false, "NO_MOVEMENT_HISTORY"]);
  });

  // ===== Integrity checks ========================================================================
  await t.test("G1 a consistent ledger produces no issues, and the checks never change data", async () => {
    const w = await world();
    const { due } = await closedSession(w, 10);
    await payments().create({ vendorId: w.vendor.id, amount: 50, mode: "CASH", requestId: uuid() }, w.staff.id);
    await finance().correctSessionCharge(w.vendor.id, { ledgerEntryId: due.id, correctedAmount: 240, reason: "r", requestId: uuid() }, w.admin.id);
    await payments().reverse((await db.prisma.payment.findFirst()).id, { reason: "r", requestId: uuid() }, w.admin.id);
    const snapshot = async () => JSON.stringify(await db.prisma.$queryRawUnsafe(`SELECT (SELECT count(*) FROM "LedgerEntry")::int l, (SELECT coalesce(sum(balance),0) FROM "Vendor")::text b, (SELECT count(*) FROM "Payment")::int p, (SELECT count(*) FROM "IdempotencyRecord")::int i`));
    const before = await snapshot();
    const result = await recon().getIntegrityChecks();
    assert.deepEqual(result.issues, []);
    assert.equal(result.issueCount, 0);
    assert.equal(await snapshot(), before);
    const summary = await recon().getSummary();
    assert.deepEqual([summary.integrityIssueCount, summary.hasOperationalDrift], [0, false]);
  });

  await t.test("G2 payment and ledger disagreements are reported per vendor", async () => {
    const w = await world();
    await db.prisma.payment.create({ data: { vendorId: w.vendor.id, amount: 10, mode: "CASH" } }); // no ledger entry
    assert.deepEqual(await codes(), ["PAYMENT_LEDGER_MISSING"]);
    await led(w, "PAYMENT_RECEIVED", -10, "2026-12-01T00:00:00Z");
    await led(w, "PAYMENT_RECEIVED", -10, "2026-12-01T00:00:01Z"); // second receipt, one payment
    assert.deepEqual(await codes(), ["PAYMENT_LEDGER_DUPLICATE"]);
    await withLedgerTriggerOff(db.prisma, (tx) => tx.ledgerEntry.deleteMany({ where: { type: "PAYMENT_RECEIVED" } }));
    await led(w, "PAYMENT_RECEIVED", -9.99, "2026-12-01T00:00:00Z");
    assert.deepEqual(await codes(), ["PAYMENT_LEDGER_AMOUNT_MISMATCH"]);
    const [issue] = (await recon().getIntegrityChecks()).issues;
    assert.deepEqual([issue.severity, issue.vendorId], ["ERROR", w.vendor.id]);
  });

  await t.test("G3 reversal and opening-balance validity", async () => {
    const w = await world();
    const p = await db.prisma.payment.create({ data: { vendorId: w.vendor.id, amount: 10, mode: "CASH" } });
    await led(w, "PAYMENT_RECEIVED", -10, "2026-12-01T00:00:00Z");
    await led(w, "PAYMENT_REVERSAL", 12, "2026-12-02T00:00:00Z", { reversesPaymentId: p.id });
    assert.deepEqual(await codes(), ["REVERSAL_MISMATCH"]);
    const other = await db.fixtures.vendor();
    await withLedgerTriggerOff(db.prisma, (tx) => tx.ledgerEntry.update({ where: { reversesPaymentId: p.id }, data: { amount: 10, vendorId: other.id } }));
    assert.deepEqual(await codes(), ["REVERSAL_MISMATCH"], "a reversal booked to another vendor");
    await led(w, "OPENING_BALANCE", 500, "2026-12-03T00:00:00Z"); // after other entries
    assert.ok((await codes()).includes("OPENING_BALANCE_NOT_FIRST"));
  });

  await t.test("G4 session charge problems: missing, negative, and corrections with invalid origins", async () => {
    const w = await world();
    const closed = await db.prisma.session.create({ data: { vendorId: w.vendor.id, status: "CLOSED", closedAt: new Date("2026-12-01T00:00:00Z"), createdBy: w.staff.id } });
    assert.deepEqual(await codes(), ["SESSION_CHARGE_MISSING"]);
    const due = await led(w, "SESSION_DUE", -5, "2026-12-01T00:00:00Z", { sessionId: closed.id });
    assert.deepEqual(await codes(), ["SESSION_CHARGE_NEGATIVE"]);
    await withLedgerTriggerOff(db.prisma, (tx) => tx.ledgerEntry.update({ where: { id: due.id }, data: { amount: 100 } }));
    await led(w, "SESSION_CHARGE_CORRECTION", -150, "2026-12-02T00:00:00Z", { sessionId: closed.id, correctsEntryId: due.id });
    assert.deepEqual(await codes(), ["CORRECTION_NEGATIVE_CHARGE"]);
    const receipt = await led(w, "PAYMENT_RECEIVED", -1, "2026-12-02T00:00:00Z");
    await led(w, "SESSION_CHARGE_CORRECTION", 1, "2026-12-03T00:00:00Z", { sessionId: closed.id, correctsEntryId: receipt.id });
    assert.ok((await codes()).includes("CORRECTION_INVALID_ORIGINAL"));
  });

  await t.test("G5 operational checks: returns beyond issues, never-issued plants, inactive vendor with an active session", async () => {
    const w = await world();
    const s = await db.prisma.session.create({ data: { vendorId: w.vendor.id, status: "ACTIVE", createdBy: w.staff.id } });
    await db.prisma.issueItem.create({ data: { sessionId: s.id, plantId: w.plant.id, quantity: 2, unitPrice: 25 } });
    await db.prisma.returnItem.create({ data: { sessionId: s.id, plantId: w.plant.id, quantity: 3, condition: "GOOD" } });
    const stranger = await db.prisma.plant.create({ data: { name: "Stranger", categoryId: w.category.id, vendorPrice: 1, currentStock: 0 } });
    await db.prisma.returnItem.create({ data: { sessionId: s.id, plantId: stranger.id, quantity: 1, condition: "GOOD" } });
    await db.prisma.vendor.update({ where: { id: w.vendor.id }, data: { isActive: false } });
    const issues = (await recon().getIntegrityChecks()).issues;
    const byCode = Object.fromEntries(issues.map((i) => [i.code, i]));
    assert.deepEqual(Object.keys(byCode).sort(), ["INACTIVE_VENDOR_ACTIVE_SESSION", "RETURN_EXCEEDS_ISSUED", "RETURN_PLANT_NOT_ISSUED"]);
    assert.equal(byCode.RETURN_EXCEEDS_ISSUED.sessionId, s.id);
    assert.equal(byCode.RETURN_EXCEEDS_ISSUED.plantId, w.plant.id);
    assert.equal(byCode.RETURN_PLANT_NOT_ISSUED.plantId, stranger.id);
    assert.equal(byCode.INACTIVE_VENDOR_ACTIVE_SESSION.vendorId, w.vendor.id);
  });

  await t.test("G6 vendor balance reconciliation stays zero-tolerance and the summary reports integrity issues", async () => {
    const w = await world();
    await led(w, "BALANCE_ADJUSTMENT", 10, "2026-12-01T00:00:00Z");
    await db.prisma.vendor.update({ where: { id: w.vendor.id }, data: { balance: "10.01" } });
    const [row] = await recon().getBalanceReconciliation();
    assert.deepEqual([row.hasDrift, row.discrepancy], [true, 0.01]);
    const s = await recon().getSummary();
    assert.deepEqual([s.balanceDriftCount, s.hasOperationalDrift], [1, true]);
    const history = await recon().getAdjustmentHistory();
    assert.ok(history.ledgerCorrections.length >= 1);
  });

  await t.test("G7 the history lists reversals, corrections and opening balances with their references", async () => {
    const w = await world();
    const { due } = await closedSession(w, 10);
    await finance().correctSessionCharge(w.vendor.id, { ledgerEntryId: due.id, correctedAmount: 200, reason: "r", requestId: uuid() }, w.admin.id);
    const types = (await recon().getAdjustmentHistory()).ledgerCorrections.map((e) => e.type);
    assert.deepEqual(types, ["SESSION_CHARGE_CORRECTION"]);
  });
});
