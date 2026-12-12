// SRN-IMP-11: role and account-state enforcement through the real guards, and the HTTP contract of the
// IMP-08 reporting routes (analytics/financial-summary, reconciliation/integrity), on the disposable PostgreSQL.
const assert = require("node:assert/strict");
const test = require("node:test");
const { skipReason, openTestDatabase } = require("../test-support/test-db.js");
const { startApp } = require("../test-support/http-app.js");

test("Authorization and reporting contracts (HTTP, PostgreSQL)", { skip: skipReason() }, async (t) => {
  const db = await openTestDatabase();
  const { call, uuid, users, sign } = await startApp(db, t, "rc-authz");

  await t.test("unauthenticated, disabled, expired and malformed credentials are refused", async () => {
    const { users: u, tokens } = await users();
    for (const route of ["/api/vendors", "/api/analytics/financial-summary?period=today", "/api/reconciliation/integrity", "/api/plants"]) {
      assert.equal((await call("GET", route)).status, 401, route);
      assert.equal((await call("GET", route, { token: "not-a-jwt" })).status, 401, route);
    }
    assert.equal((await call("GET", "/api/vendors", { token: tokens.staff })).status, 200);
    assert.equal((await call("GET", "/api/vendors", { token: sign(u.staff, { expiresIn: -60 }) })).status, 401, "expired token");
    await db.prisma.user.update({ where: { id: u.staff.id }, data: { status: "DISABLED" } });
    assert.equal((await call("GET", "/api/vendors", { token: tokens.staff })).status, 401, "disabled account, token still unexpired");
  });

  await t.test("role is read from the database: a downgrade takes effect on the existing token", async () => {
    const { users: u, tokens } = await users();
    const vendor = await db.fixtures.vendor();
    const route = `/api/vendors/${vendor.id}/opening-balance`;
    const body = { amount: 10.5, reason: "Carried forward", requestId: uuid() };
    assert.equal((await call("POST", route, { token: tokens.admin, body })).status, 201);
    await db.prisma.user.update({ where: { id: u.admin.id }, data: { role: "STAFF" } });
    const second = await call("POST", route, { token: tokens.admin, body: { ...body, requestId: uuid() } });
    assert.equal(second.status, 403, "no longer ADMIN");
    assert.equal((await call("POST", route, { token: tokens.admin, body })).status, 403, "replaying the earlier request does not bypass the role check");
    assert.equal(await db.prisma.ledgerEntry.count(), 1);
  });

  await t.test("role matrix: daily operations for STAFF, corrections ADMIN only, counts and reports ADMIN/MANAGER", async () => {
    const { tokens } = await users();
    const category = await db.prisma.category.create({ data: { name: `Cat ${uuid()}` } });
    const plant = await db.prisma.plant.create({ data: { name: "P", categoryId: category.id, vendorPrice: 5, currentStock: 20 } });
    const vendor = await db.fixtures.vendor({ balance: "5.00" });
    await db.prisma.ledgerEntry.create({ data: { vendorId: vendor.id, type: "BALANCE_ADJUSTMENT", amount: "5.00" } });
    const status = async (role, method, route, body) => {
      const res = await call(method, route, { token: tokens[role], body });
      if (res.status >= 400 && res.status !== 403) console.log(`# ${role} ${method} ${route} -> ${res.status} ${res.text.slice(0, 200)}`);
      return res.status;
    };
    // staff: sessions and payments
    assert.equal(await status("staff", "POST", "/api/sessions/start", { vendorId: vendor.id }), 201);
    assert.equal(await status("staff", "POST", "/api/payments", { vendorId: vendor.id, amount: 1, mode: "CASH" }), 201);
    assert.equal(await status("staff", "GET", "/api/plants"), 200);
    // staff cannot: counts, adjustments, financial reads, corrections, vendor admin
    const count = { countedQuantity: 20, expectedStock: 20, requestId: uuid() };
    assert.equal(await status("staff", "POST", `/api/plants/${plant.id}/stock-count`, count), 403);
    assert.equal(await status("manager", "POST", `/api/plants/${plant.id}/stock-count`, count), 201);
    for (const route of ["/api/analytics/financial-summary?period=today", "/api/analytics/operational-report", "/api/reconciliation/integrity", "/api/reconciliation/balances", `/api/vendors/${vendor.id}/ledger`]) {
      assert.equal(await status("staff", "GET", route), 403, `staff ${route}`);
      assert.equal(await status("manager", "GET", route), 200, `manager ${route}`);
      assert.equal(await status("admin", "GET", route), 200, `admin ${route}`);
    }
    const correction = { ledgerEntryId: uuid(), correctedAmount: 1, reason: "x", requestId: uuid() };
    for (const role of ["staff", "manager"]) assert.equal(await status(role, "POST", `/api/vendors/${vendor.id}/session-charge-corrections`, correction), 403, role);
    assert.equal(await status("manager", "POST", `/api/vendors/${vendor.id}/opening-balance`, { amount: 1, reason: "x", requestId: uuid() }), 403);
  });

  await t.test("public endpoints expose no private financial or operational fields", async () => {
    await users();
    const category = await db.prisma.category.create({ data: { name: `Cat ${uuid()}` } });
    await db.prisma.plant.create({ data: { name: "Public Plant", categoryId: category.id, vendorPrice: 77.77, currentStock: 1234 } });
    await db.fixtures.vendor({ balance: "999.99" });
    for (const route of ["/api/public/plants", "/api/public/categories", "/api/public/products", "/api/public/services", "/api/public/site-settings", "/api/public/hero-slides", "/api/public/gallery"]) {
      const res = await call("GET", route);
      assert.ok(res.status < 500, `${route} ${res.status}`);
      for (const secret of ["vendorPrice", "currentStock", "balance", "77.77", "1234", "999.99", "passwordHash", "ledger"]) {
        assert.ok(!res.text.includes(secret), `${route} leaks ${secret}`);
      }
    }
  });

  await t.test("financial-summary: validation, custom IST ranges, exact numbers, negative net collections, read-only", async () => {
    const { tokens } = await users();
    const manager = (route) => call("GET", route, { token: tokens.manager });
    for (const bad of ["", "?period=century", "?period=today&from=2026-11-10&to=2026-11-10", "?from=2026-11-10", "?from=2026-11-11&to=2026-11-10", "?from=2026-02-30&to=2026-03-01", "?from=10-11-2026&to=11-11-2026"]) {
      const res = await manager(`/api/analytics/financial-summary${bad}`);
      assert.equal(res.status, 400, bad);
      assert.equal(res.json.success, false);
    }
    const vendor = await db.fixtures.vendor();
    // received on 9 Nov, reversed on 10 Nov (IST): the 10 Nov period has a negative net collection.
    const payment = await db.prisma.payment.create({ data: { vendorId: vendor.id, amount: "80.25", mode: "CASH", createdAt: new Date("2026-11-09T06:00:00Z") } });
    await db.prisma.ledgerEntry.create({ data: { vendorId: vendor.id, type: "PAYMENT_RECEIVED", amount: "-80.25", createdAt: new Date("2026-11-09T06:00:00Z") } });
    await db.prisma.ledgerEntry.create({ data: { vendorId: vendor.id, type: "PAYMENT_REVERSAL", amount: "80.25", reversesPaymentId: payment.id, createdAt: new Date("2026-11-10T06:00:00Z") } });
    // 18:29Z on 9 Nov is 23:59 IST on 9 Nov; 18:30Z is 00:00 IST on 10 Nov: the boundary belongs to the later day.
    await db.prisma.ledgerEntry.create({ data: { vendorId: vendor.id, type: "OPENING_BALANCE", amount: "0.10", createdAt: new Date("2026-11-09T18:30:00Z") } });

    const before = JSON.stringify(await db.prisma.$queryRawUnsafe(`SELECT (SELECT count(*) FROM "LedgerEntry")::int l, (SELECT count(*) FROM "Payment")::int p, (SELECT sum(balance) FROM "Vendor")::text b`));
    const tenth = await manager("/api/analytics/financial-summary?from=2026-11-10&to=2026-11-10");
    assert.equal(tenth.status, 200, tenth.text);
    const d = tenth.json.data;
    assert.equal(d.period.label, "custom");
    assert.equal(d.period.timezone, "Asia/Kolkata");
    assert.equal(d.period.start, "2026-11-09T18:30:00.000Z");
    assert.equal(d.period.end, "2026-11-10T18:30:00.000Z");
    for (const key of ["grossBilledRevenue", "billedCorrections", "adjustedBilledRevenue", "paymentsReceived", "paymentReversals", "netRecordedCollections", "openingBalancesRecorded"]) {
      assert.equal(typeof d[key], "number", key);
    }
    assert.deepEqual([d.paymentsReceived, d.paymentReversals, d.netRecordedCollections, d.openingBalancesRecorded], [0, 80.25, -80.25, 0.1]);
    const ninth = (await manager("/api/analytics/financial-summary?from=2026-11-09&to=2026-11-09")).json.data;
    assert.deepEqual([ninth.paymentsReceived, ninth.paymentReversals, ninth.netRecordedCollections, ninth.openingBalancesRecorded], [80.25, 0, 80.25, 0]);
    const both = (await manager("/api/analytics/financial-summary?from=2026-11-09&to=2026-11-10")).json.data;
    assert.equal(both.netRecordedCollections, 0);
    assert.ok(!tenth.text.includes('"80.25"'), "money is JSON numbers, not strings");
    const after = JSON.stringify(await db.prisma.$queryRawUnsafe(`SELECT (SELECT count(*) FROM "LedgerEntry")::int l, (SELECT count(*) FROM "Payment")::int p, (SELECT sum(balance) FROM "Vendor")::text b`));
    assert.equal(after, before, "reports never write");
  });

  await t.test("reconciliation/integrity: response contract, unknown historical prices flagged, nothing repaired", async () => {
    const { tokens } = await users();
    const category = await db.prisma.category.create({ data: { name: `Cat ${uuid()}` } });
    const plant = await db.prisma.plant.create({ data: { name: "Old", categoryId: category.id, vendorPrice: 5, currentStock: 0 } });
    const vendor = await db.fixtures.vendor();
    const session = await db.prisma.session.create({ data: { vendorId: vendor.id, status: "CLOSED", closedAt: new Date() } });
    await db.prisma.ledgerEntry.create({ data: { vendorId: vendor.id, sessionId: session.id, type: "SESSION_DUE", amount: "10.00" } });
    await db.prisma.vendor.update({ where: { id: vendor.id }, data: { balance: "10.00" } });
    await db.prisma.$executeRawUnsafe(`ALTER TABLE "IssueItem" DISABLE TRIGGER "IssueItem_require_unit_price"`);
    try {
      await db.prisma.$executeRawUnsafe(`INSERT INTO "IssueItem" ("id","sessionId","plantId","quantity","updatedAt") VALUES ($1,$2,$3,2,now())`, uuid(), session.id, plant.id);
    } finally {
      await db.prisma.$executeRawUnsafe(`ALTER TABLE "IssueItem" ENABLE TRIGGER "IssueItem_require_unit_price"`);
    }
    const snapshot = async () => JSON.stringify(await db.prisma.$queryRawUnsafe(`SELECT (SELECT count(*) FROM "IssueItem")::int i, (SELECT count(*) FROM "LedgerEntry")::int l, (SELECT count(*) FROM "Session")::int s, (SELECT sum(balance) FROM "Vendor")::text b`));
    const before = await snapshot();
    const res = await call("GET", "/api/reconciliation/integrity", { token: tokens.manager });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.data.issueCount, 1);
    const [issue] = res.json.data.issues;
    assert.equal(issue.code, "UNKNOWN_ISSUE_PRICE");
    assert.equal(issue.severity, "WARNING");
    assert.equal(issue.vendorId, vendor.id);
    const top = (await call("GET", "/api/analytics/top-plants", { token: tokens.manager })).json.data.find((row) => row.plantId === plant.id);
    assert.equal(top.hasUnknownPrices, true);
    assert.equal(top.revenueAtIssuePrice, null, "unknown prices are flagged, never guessed");
    assert.equal(await snapshot(), before, "read-only");
  });
});
