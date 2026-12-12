// SRN-IMP-11: one integrated nursery workflow through the real application (real guards, validation, services)
// on the guarded disposable PostgreSQL. Persisted Decimal values are asserted exactly, not just HTTP statuses.
const assert = require("node:assert/strict");
const test = require("node:test");
const { skipReason, openTestDatabase } = require("../test-support/test-db.js");
const { startApp } = require("../test-support/http-app.js");

test("End-to-end vendor workflow: issue, replay, price change, return, close, pay, reverse, correct, deactivate, report, reconcile", { skip: skipReason() }, async (t) => {
  const db = await openTestDatabase();
  const { call, uuid, users } = await startApp(db, t, "rc-workflow");
  const { tokens } = await users();
  const D = (value) => value.toString(); // Decimal -> exact string
  const ledgerSum = async (vendorId) => D((await db.prisma.ledgerEntry.aggregate({ where: { vendorId }, _sum: { amount: true } }))._sum.amount);
  const balanceOf = async (vendorId) => D((await db.prisma.vendor.findUnique({ where: { id: vendorId } })).balance);
  const category = await db.prisma.category.create({ data: { name: `Cat ${uuid()}` } });

  // 1-3 plant, physical count, vendor
  const plantRes = await call("POST", "/api/plants", { token: tokens.admin, body: { name: "Areca Palm", categoryId: category.id, vendorPrice: 12.35, retailPrice: 20 } });
  assert.equal(plantRes.status, 201, plantRes.text);
  const plantId = plantRes.json.data.id;
  const countBody = { countedQuantity: 100, expectedStock: 0, requestId: uuid(), reason: "Opening physical count" };
  assert.equal((await call("POST", `/api/plants/${plantId}/stock-count`, { token: tokens.staff, body: countBody })).status, 403, "staff cannot set a physical count");
  assert.equal((await call("POST", `/api/plants/${plantId}/stock-count`, { token: tokens.manager, body: countBody })).status, 201);
  assert.equal((await db.prisma.plant.findUnique({ where: { id: plantId } })).currentStock, 100);
  const vendorRes = await call("POST", "/api/vendors", { token: tokens.manager, body: { name: "Lakshmi Traders", phone: "9000000001" } });
  assert.equal(vendorRes.status, 201, vendorRes.text);
  const vendorId = vendorRes.json.data.id;

  // 4-7 session, issue, replayed issue
  const started = await call("POST", "/api/sessions/start", { token: tokens.staff, body: { vendorId, requestId: uuid() } });
  assert.equal(started.status, 201, started.text);
  const sessionId = started.json.data.id;
  const issueBody = { requestId: uuid(), items: [{ plantId, quantity: 10 }] };
  const issued = await call("POST", `/api/sessions/${sessionId}/issue`, { token: tokens.staff, body: issueBody });
  assert.equal(issued.status, 201, issued.text);
  const replayed = await call("POST", `/api/sessions/${sessionId}/issue`, { token: tokens.staff, body: issueBody });
  assert.equal(replayed.status, 201);
  assert.deepEqual(replayed.json.data, issued.json.data, "replay returns the stored response");
  assert.equal((await db.prisma.plant.findUnique({ where: { id: plantId } })).currentStock, 90, "stock decreased exactly once");
  const issueRows = await db.prisma.issueItem.findMany({ where: { sessionId } });
  assert.equal(issueRows.length, 1);
  assert.equal(issueRows[0].quantity, 10);
  assert.equal(D(issueRows[0].unitPrice), "12.35", "issue-time price captured");

  // 8 catalogue price changes afterwards
  const repriced = await call("PATCH", `/api/plants/${plantId}`, { token: tokens.manager, body: { vendorPrice: 15.1 } });
  assert.equal(repriced.status, 200, repriced.text);
  assert.equal(D((await db.prisma.plant.findUnique({ where: { id: plantId } })).vendorPrice), "15.1");
  assert.equal(D((await db.prisma.issueItem.findUnique({ where: { id: issueRows[0].id } })).unitPrice), "12.35", "history unchanged by the price change");

  // 9-11 partial return and close: billed at the captured price
  const returned = await call("POST", `/api/sessions/${sessionId}/return`, { token: tokens.staff, body: { requestId: uuid(), items: [{ plantId, quantity: 3, condition: "GOOD" }] } });
  assert.equal(returned.status, 201, returned.text);
  const closed = await call("POST", `/api/sessions/${sessionId}/close`, { token: tokens.staff, body: { requestId: uuid() } });
  assert.equal(closed.status, 201, closed.text);
  assert.equal(closed.json.data.totalBill, 86.45, "7 x 12.35, not 7 x 15.10");
  const due = await db.prisma.ledgerEntry.findFirstOrThrow({ where: { type: "SESSION_DUE", sessionId } });
  assert.equal(D(due.amount), "86.45");
  assert.equal(await balanceOf(vendorId), "86.45");

  // 12-13 partial payment and its replay
  const payBody = { vendorId, amount: 30.1, mode: "CASH", requestId: uuid() };
  const paid = await call("POST", "/api/payments", { token: tokens.staff, body: payBody });
  assert.equal(paid.status, 201, paid.text);
  const paidAgain = await call("POST", "/api/payments", { token: tokens.staff, body: payBody });
  assert.equal(paidAgain.status, 201);
  assert.equal(paidAgain.json.data.id, paid.json.data.id);
  assert.equal(await db.prisma.payment.count({ where: { vendorId } }), 1, "one payment row");
  assert.equal(await balanceOf(vendorId), "56.35");

  // 14-15 admin reverses it (staff cannot), then the corrected payment is recorded
  const reverseRoute = `/api/payments/${paid.json.data.id}/reverse`;
  const reverseBody = { reason: "Entered against the wrong receipt", requestId: uuid() };
  assert.equal((await call("POST", reverseRoute, { token: tokens.staff, body: reverseBody })).status, 403);
  const reversed = await call("POST", reverseRoute, { token: tokens.admin, body: reverseBody });
  assert.equal(reversed.status, 201, reversed.text);
  assert.equal(reversed.json.data.vendorBalance, 86.45);
  assert.equal((await call("POST", reverseRoute, { token: tokens.admin, body: reverseBody })).status, 201, "reversal replay is safe");
  assert.equal(await db.prisma.ledgerEntry.count({ where: { type: "PAYMENT_REVERSAL" } }), 1);
  const corrected = await call("POST", "/api/payments", { token: tokens.staff, body: { vendorId, amount: 36.1, mode: "UPI", requestId: uuid() } });
  assert.equal(corrected.status, 201, corrected.text);
  assert.equal(await balanceOf(vendorId), "50.35");

  // 16-17 approved charge correction; balance equals the ledger exactly
  const fix = await call("POST", `/api/vendors/${vendorId}/session-charge-corrections`, { token: tokens.admin, body: { ledgerEntryId: due.id, correctedAmount: 80.4, reason: "Approved discount", requestId: uuid() } });
  assert.equal(fix.status, 201, fix.text);
  assert.equal(await balanceOf(vendorId), "44.3");
  assert.equal(await ledgerSum(vendorId), "44.3", "vendor balance == exact sum of ledger entries");
  assert.equal(D((await db.prisma.ledgerEntry.findUnique({ where: { id: due.id } })).amount), "86.45", "original charge untouched");

  // 18-21 deactivate; new sessions refused; debt still payable; history readable
  assert.equal((await call("PATCH", `/api/vendors/${vendorId}/status`, { token: tokens.manager, body: { isActive: false } })).status, 200);
  const refused = await call("POST", "/api/sessions/start", { token: tokens.staff, body: { vendorId, requestId: uuid() } });
  assert.equal(refused.status, 409);
  assert.equal(refused.json.code, "VENDOR_INACTIVE");
  const settle = await call("POST", "/api/payments", { token: tokens.staff, body: { vendorId, amount: 44.3, mode: "CASH", requestId: uuid() } });
  assert.equal(settle.status, 201, settle.text);
  assert.equal(await balanceOf(vendorId), "0");
  assert.equal((await call("GET", `/api/vendors/${vendorId}`, { token: tokens.staff })).json.data.isActive, false);
  assert.equal((await call("GET", `/api/vendors/${vendorId}/sessions`, { token: tokens.staff })).status, 200);
  const history = await call("GET", `/api/vendors/${vendorId}/ledger`, { token: tokens.manager });
  assert.equal(history.status, 200, history.text);
  assert.equal(await ledgerSum(vendorId), "0");

  // 22 reports reflect the actual records (all events happened today in IST)
  const report = (await call("GET", "/api/analytics/operational-report", { token: tokens.manager })).json.data;
  assert.equal(report.todayIssuedQuantity, 10);
  assert.equal(report.todayReturnedQuantity, 3);
  assert.equal(report.todayPaymentsReceived, 110.5);
  assert.equal(report.todayPaymentReversals, 30.1);
  assert.equal(report.todayCollections, 80.4);
  assert.equal(report.vendorOutstandingSummary.vendorCount, 0);
  assert.equal(report.topMovingInventoryItems[0].currentVendorPrice, 15.1, "labelled as today's catalogue price");
  const summary = (await call("GET", "/api/analytics/financial-summary?period=today", { token: tokens.manager })).json.data;
  assert.deepEqual(
    [summary.grossBilledRevenue, summary.billedCorrections, summary.adjustedBilledRevenue, summary.paymentsReceived, summary.paymentReversals, summary.netRecordedCollections],
    [86.45, -6.05, 80.4, 110.5, 30.1, 80.4],
  );

  // 23 reconciliation reports no discrepancy
  const integrity = (await call("GET", "/api/reconciliation/integrity", { token: tokens.manager })).json.data;
  assert.equal(integrity.issueCount, 0, JSON.stringify(integrity.issues));
  const balances = (await call("GET", "/api/reconciliation/balances", { token: tokens.manager })).json.data;
  assert.ok(balances.every((row) => row.hasDrift === false));
  assert.equal((await call("GET", "/api/reconciliation/summary", { token: tokens.manager })).json.data.hasOperationalDrift, false);
  assert.equal(await db.prisma.plant.findUnique({ where: { id: plantId } }).then((p) => p.currentStock), 93, "90 + 3 returned");
});
