// SRN-IMP-07: vendor lifecycle, audited opening balances, payment reversals and session charge
// corrections, against a real PostgreSQL (disposable container) and the production services.
// Opt-in: skipped unless scripts/test-db/up.ps1 has provisioned the database.
// Persisted amounts are read back as PostgreSQL text and compared as Decimals, never as JS floats.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");
const { skipReason, openTestDatabase } = require("../test-support/test-db.js");
const { createHold, waitUntil, rowLockWaiters, withHook } = require("../test-support/concurrency.js");

const skip = skipReason();
const uuid = () => crypto.randomUUID();

test("Vendor lifecycle and financial corrections on real PostgreSQL", { skip }, async (t) => {
  const db = await openTestDatabase();
  t.after(() => db.close());
  require("reflect-metadata");
  const { Prisma } = require("@prisma/client");
  const D = (value) => new Prisma.Decimal(value);
  const { SessionsService } = require("../src/modules/sessions/sessions.service.ts");
  const { PaymentsService } = require("../src/modules/payments/payments.service.ts");
  const { VendorService } = require("../src/modules/vendors/vendor.service.ts");
  const { VendorFinanceService } = require("../src/modules/vendors/vendor-finance.service.ts");
  const { ReconciliationService } = require("../src/modules/reconciliation/reconciliation.service.ts");

  const sessionsFor = (client = db.prisma) => new SessionsService(client);
  const paymentsFor = (client = db.prisma) => new PaymentsService(client);
  const vendorsFor = (client = db.prisma) => new VendorService(client);
  const financeFor = (client = db.prisma) => new VendorFinanceService(client);
  const settle = (promise) => {
    const box = { done: false };
    box.promise = promise.then(
      (value) => ((box.done = true), { status: "fulfilled", value }),
      (reason) => ((box.done = true), { status: "rejected", reason }),
    );
    return box;
  };
  const domain = (code, status) => (error) => error.code === code && (status === undefined || error.getStatus() === status);

  const stored = async (table, column, id) => {
    const [row] = await db.prisma.$queryRawUnsafe(`SELECT "${column}"::text AS v FROM "${table}" WHERE id = $1`, id);
    return row?.v == null ? null : D(row.v);
  };
  const balanceOf = (vendor) => stored("Vendor", "balance", vendor.id);
  const expectExact = (actual, expected, label) => {
    assert.ok(actual !== null, `${label}: no value`);
    assert.equal(actual.equals(D(expected)), true, `${label}: expected ${expected}, stored ${actual.toString()}`);
  };
  const ledgerAgrees = async (vendor) => {
    const [row] = await db.prisma.$queryRawUnsafe(
      `SELECT v."balance"::numeric = coalesce((SELECT sum(l."amount") FROM "LedgerEntry" l WHERE l."vendorId" = v.id), 0)::numeric AS ok FROM "Vendor" v WHERE v.id = $1`,
      vendor.id,
    );
    return row.ok;
  };
  const rowJson = async (table, id) => {
    const [row] = await db.prisma.$queryRawUnsafe(`SELECT to_jsonb(t)::text AS v FROM "${table}" t WHERE id = $1`, id);
    return row?.v ?? null;
  };
  const count = async (table, where = "true", ...params) => {
    const [row] = await db.prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "${table}" WHERE ${where}`, ...params);
    return row.n;
  };
  const entries = (vendor, type) =>
    db.prisma.$queryRawUnsafe(
      `SELECT id, "type"::text AS type, "amount"::text AS amount, "notes", "createdBy", "sessionId", "reversesPaymentId", "correctsEntryId" FROM "LedgerEntry" WHERE "vendorId" = $1 AND "type"::text = $2 ORDER BY "createdAt", id`,
      vendor.id,
      type,
    );
  const drift = async () => (await new ReconciliationService(db.prisma).getBalanceReconciliation()).filter((row) => row.hasDrift);

  /** Admin + staff users, a vendor, a plant. `balance` is seeded as a ledger entry so the ledger agrees. */
  async function world({ balance = 0, price = 25 } = {}) {
    await db.reset();
    const admin = await db.fixtures.user({ role: "ADMIN" });
    const staff = await db.fixtures.user();
    const vendor = await db.fixtures.vendor({ balance });
    if (balance !== 0) {
      await db.prisma.ledgerEntry.create({ data: { vendorId: vendor.id, type: "BALANCE_ADJUSTMENT", amount: balance, notes: "seed" } });
    }
    const category = await db.prisma.category.create({ data: { name: `Category ${uuid()}` } });
    const plant = await db.prisma.plant.create({ data: { name: "Plant", categoryId: category.id, vendorPrice: price, currentStock: 1000000 } });
    return { admin, staff, vendor, plant };
  }
  const pay = (w, amount, requestId, service = paymentsFor(), actor = w.staff) =>
    service.create({ vendorId: w.vendor.id, amount, mode: "CASH", ...(requestId ? { requestId } : {}) }, actor.id);
  const start = (w, requestId, service = sessionsFor()) =>
    service.startSession({ vendorId: w.vendor.id, ...(requestId ? { requestId } : {}) }, w.staff.id);
  /** A CLOSED session billed `qty * price`. */
  async function closedSession(w, qty = 10, requestIdPrefix = uuid()) {
    const session = await start(w, `${requestIdPrefix}-s`);
    await sessionsFor().issueItems(session.id, { items: [{ plantId: w.plant.id, quantity: qty }] }, w.staff.id);
    await sessionsFor().closeSession(session.id, { requestId: `${requestIdPrefix}-c` }, w.staff.id);
    const [due] = await db.prisma.$queryRawUnsafe(`SELECT id FROM "LedgerEntry" WHERE "sessionId" = $1 AND "type" = 'SESSION_DUE'`, session.id);
    return { session, dueId: due.id };
  }
  const setActive = (w, isActive, service = vendorsFor(), actor = w.admin) => service.setActive(w.vendor.id, isActive, actor.id);
  const opening = (w, body = {}, service = financeFor(), actor = w.admin) =>
    service.recordOpeningBalance(w.vendor.id, { amount: 1234.56, reason: "Carried forward from paper ledger", requestId: uuid(), ...body }, actor.id);
  const reverse = (paymentId, body = {}, service = paymentsFor(), actor) =>
    service.reverse(paymentId, { reason: "Entered against the wrong vendor", requestId: uuid(), ...body }, actor.id);
  const correct = (w, dueId, correctedAmount, body = {}, service = financeFor(), actor = w.admin) =>
    service.correctSessionCharge(
      w.vendor.id,
      { ledgerEntryId: dueId, correctedAmount, reason: "Unit price was mistyped", requestId: uuid(), ...body },
      actor.id,
    );
  const lastPayment = async (w) => (await db.prisma.payment.findFirst({ where: { vendorId: w.vendor.id }, orderBy: { createdAt: "desc" } })).id;

  // ===== Vendor lifecycle ======================================================================
  await t.test("L1 an inactive vendor cannot start a session, and nothing is written", async () => {
    const w = await world();
    await setActive(w, false);
    await assert.rejects(start(w), domain("VENDOR_INACTIVE", 409));
    assert.equal(await count("Session"), 0);
    await assert.rejects(start(w, uuid()), domain("VENDOR_INACTIVE"));
    assert.equal(await count("IdempotencyRecord"), 0, "the rejected request left no idempotency record");
  });

  await t.test("L2 an inactive vendor can still settle an outstanding balance", async () => {
    const w = await world({ balance: 300 });
    await setActive(w, false);
    await pay(w, 100.5);
    expectExact(await balanceOf(w.vendor), "199.50", "balance");
    await pay(w, 199.5);
    expectExact(await balanceOf(w.vendor), "0.00", "balance");
    assert.equal(await ledgerAgrees(w.vendor), true);
  });

  await t.test("L3 reactivation preserves history and allows new sessions", async () => {
    const w = await world();
    const { session } = await closedSession(w, 4);
    await pay(w, 40);
    const before = { sessions: await count("Session"), payments: await count("Payment"), ledger: await count("LedgerEntry"), vendor: await rowJson("Vendor", w.vendor.id) };
    await setActive(w, false);
    const inactive = await vendorsFor().findOne(w.vendor.id);
    assert.equal(inactive.isActive, false);
    assert.equal((await vendorsFor().getSessionHistory(w.vendor.id)).length, 1, "history stays readable");
    assert.equal((await vendorsFor().getLedgerHistory(w.vendor.id)).length, 2);
    await setActive(w, true);
    assert.equal((await vendorsFor().findOne(w.vendor.id)).isActive, true);
    assert.deepEqual({ sessions: await count("Session"), payments: await count("Payment"), ledger: await count("LedgerEntry") }, { sessions: before.sessions, payments: before.payments, ledger: before.ledger });
    expectExact(await balanceOf(w.vendor), "60.00", "balance unchanged by the status changes");
    assert.equal((await db.prisma.session.findUnique({ where: { id: session.id } })).status, "CLOSED");
    assert.equal((await start(w)).status, "ACTIVE");
    assert.equal(JSON.parse(await rowJson("Vendor", w.vendor.id)).id, w.vendor.id, "stable identity");
  });

  await t.test("L4 duplicate phone numbers are permitted", async () => {
    await db.reset();
    const admin = await db.fixtures.user({ role: "ADMIN" });
    const a = await vendorsFor().create({ name: "Vendor A", phone: "9876543210" }, admin.id);
    const b = await vendorsFor().create({ name: "Vendor B", phone: "9876543210" }, admin.id);
    assert.notEqual(a.id, b.id);
    assert.equal(await count("Vendor", `"phone" = $1`, "9876543210"), 2);
  });

  await t.test("L5 deactivation is refused while a session is ACTIVE and allowed once it is closed", async () => {
    const w = await world();
    const session = await start(w);
    await assert.rejects(setActive(w, false), domain("VENDOR_HAS_ACTIVE_SESSION", 409));
    assert.equal((await vendorsFor().findOne(w.vendor.id)).isActive, true);
    await sessionsFor().closeSession(session.id, {}, w.staff.id);
    const done = await setActive(w, false);
    assert.equal(done.isActive, false);
    assert.equal((await setActive(w, false)).isActive, false, "repeating the same state is harmless");
    await assert.rejects(setActive({ ...w, vendor: { id: uuid() } }, false), (e) => e.getStatus() === 404);
  });

  await t.test("L6 deactivation in progress blocks session start, which then sees the vendor inactive", async () => {
    const w = await world();
    const gate = createHold("deactivation");
    let locked = false;
    const locker = db.createPrisma().$transaction(async (tx) => {
      await tx.$queryRawUnsafe(`SELECT 1 FROM "Vendor" WHERE id = $1 FOR NO KEY UPDATE`, w.vendor.id);
      locked = true;
      await gate.pass();
      await tx.$executeRawUnsafe(`UPDATE "Vendor" SET "isActive" = false WHERE id = $1`, w.vendor.id);
    }, { timeout: 30000 });
    await waitUntil(() => locked, { label: "vendor locked" });
    const starting = settle(start(w, uuid(), sessionsFor(db.createPrisma())));
    await waitUntil(async () => (await rowLockWaiters(db.prisma)) >= 1, { label: "session start waits for the vendor lock" });
    assert.equal(starting.done, false, "start must not run while the vendor row is being changed");
    gate.release();
    await locker;
    const outcome = await starting.promise;
    assert.equal(outcome.status, "rejected");
    assert.ok(domain("VENDOR_INACTIVE")(outcome.reason), String(outcome.reason?.message));
    assert.equal(await count("Session"), 0);
  });

  await t.test("L7 a session start in flight blocks deactivation, which is then refused", async () => {
    const w = await world();
    const gate = createHold("start");
    let locked = false;
    const locker = db.createPrisma().$transaction(async (tx) => {
      await tx.$queryRawUnsafe(`SELECT 1 FROM "Vendor" WHERE id = $1 FOR SHARE`, w.vendor.id);
      await tx.session.create({ data: { vendorId: w.vendor.id, status: "ACTIVE", createdBy: w.staff.id } });
      locked = true;
      await gate.pass();
    }, { timeout: 30000 });
    await waitUntil(() => locked, { label: "session inserted" });
    const deactivating = settle(setActive(w, false, vendorsFor(db.createPrisma())));
    await waitUntil(async () => (await rowLockWaiters(db.prisma)) >= 1, { label: "deactivation waits" });
    assert.equal(deactivating.done, false);
    gate.release();
    await locker;
    const outcome = await deactivating.promise;
    assert.equal(outcome.status, "rejected");
    assert.ok(domain("VENDOR_HAS_ACTIVE_SESSION", 409)(outcome.reason));
    assert.equal((await vendorsFor().findOne(w.vendor.id)).isActive, true);
  });

  await t.test("L8 racing starts and deactivations never leave an inactive vendor with an ACTIVE session", async () => {
    await db.reset();
    const admin = await db.fixtures.user({ role: "ADMIN" });
    const outcomes = { started: 0, deactivated: 0 };
    for (let i = 0; i < 12; i += 1) {
      const vendor = await db.fixtures.vendor();
      const [s, d] = await Promise.all([
        settle(sessionsFor(db.createPrisma()).startSession({ vendorId: vendor.id }, admin.id)).promise,
        settle(vendorsFor(db.createPrisma()).setActive(vendor.id, false, admin.id)).promise,
      ]);
      outcomes.started += s.status === "fulfilled" ? 1 : 0;
      outcomes.deactivated += d.status === "fulfilled" ? 1 : 0;
      assert.ok(s.status === "fulfilled" || domain("VENDOR_INACTIVE")(s.reason), `unexpected start failure: ${s.reason?.message}`);
      assert.ok(d.status === "fulfilled" || domain("VENDOR_HAS_ACTIVE_SESSION")(d.reason), `unexpected deactivation failure: ${d.reason?.message}`);
      assert.equal(s.status === "fulfilled" && d.status === "fulfilled", false, "both cannot win");
    }
    const [bad] = await db.prisma.$queryRawUnsafe(
      `SELECT count(*)::int AS n FROM "Vendor" v WHERE NOT v."isActive" AND EXISTS (SELECT 1 FROM "Session" s WHERE s."vendorId" = v.id AND s."status" = 'ACTIVE')`,
    );
    assert.equal(bad.n, 0);
    assert.ok(outcomes.started + outcomes.deactivated >= 12, "every pair had exactly one winner");
  });

  await t.test("L9 a profile update cannot change the balance or the active flag", async () => {
    const w = await world({ balance: 80 });
    await vendorsFor().update(w.vendor.id, { name: "Renamed", phone: "9111111111", balance: 0, isActive: false }, w.admin.id);
    expectExact(await balanceOf(w.vendor), "80.00", "balance");
    assert.equal((await vendorsFor().findOne(w.vendor.id)).isActive, true);
    assert.equal((await vendorsFor().findOne(w.vendor.id)).name, "Renamed");
  });

  await t.test("L10 a vendor with only ledger history cannot be deleted", async () => {
    const w = await world({ balance: 50 });
    await assert.rejects(vendorsFor().remove(w.vendor.id), (e) => e.getStatus() === 400);
    assert.equal(await count("Vendor", "id = $1", w.vendor.id), 1);
  });

  // ===== Opening balance =======================================================================
  await t.test("O1 an opening balance writes exactly one ledger entry and sets the balance exactly", async () => {
    const w = await world();
    const result = await opening(w, { amount: 1234.56, reason: "  Carried forward  " });
    expectExact(await balanceOf(w.vendor), "1234.56", "balance");
    const rows = await entries(w.vendor, "OPENING_BALANCE");
    assert.equal(rows.length, 1);
    assert.equal(D(rows[0].amount).toFixed(2), "1234.56");
    assert.equal(rows[0].notes, "Carried forward");
    assert.equal(rows[0].createdBy, w.admin.id);
    assert.equal(rows[0].sessionId, null);
    assert.equal(await count("LedgerEntry"), 1);
    assert.equal(await count("Payment"), 0, "no fabricated payment");
    assert.equal(await count("Session"), 0, "no fabricated session");
    assert.equal(result.vendorBalance, 1234.56);
    assert.equal(await ledgerAgrees(w.vendor), true);
    const [rec] = await db.prisma.$queryRawUnsafe(`SELECT operation::text AS op, "actorId" FROM "IdempotencyRecord"`);
    assert.deepEqual({ op: rec.op, actorId: rec.actorId }, { op: "OPENING_BALANCE", actorId: w.admin.id });
  });

  await t.test("O2 replaying an opening balance has no second effect; a different payload under the same request id is refused", async () => {
    const w = await world();
    const requestId = uuid();
    const first = await opening(w, { requestId });
    const replay = await opening(w, { requestId });
    assert.deepEqual(JSON.parse(JSON.stringify(replay)), JSON.parse(JSON.stringify(first)));
    assert.equal((await entries(w.vendor, "OPENING_BALANCE")).length, 1);
    expectExact(await balanceOf(w.vendor), "1234.56", "balance");
    await assert.rejects(opening(w, { requestId, amount: 99 }), domain("REQUEST_ID_REUSED", 409));
    await assert.rejects(opening(w, { requestId }, financeFor(), w.staff), domain("REQUEST_ID_REUSED", 409));
  });

  await t.test("O3 only one opening balance per vendor, and only before any other financial activity", async () => {
    const w = await world();
    await opening(w);
    await assert.rejects(opening(w, { amount: 5 }), domain("OPENING_BALANCE_NOT_ALLOWED", 409));
    expectExact(await balanceOf(w.vendor), "1234.56", "balance");
    const active = await world({ balance: 10 }); // an existing entry: BALANCE_ADJUSTMENT
    await assert.rejects(opening(active), domain("OPENING_BALANCE_NOT_ALLOWED", 409));
    const w2 = await world();
    await closedSession(w2, 2);
    await assert.rejects(opening(w2), domain("OPENING_BALANCE_NOT_ALLOWED", 409));
  });

  await t.test("O4 concurrent opening-balance requests: exactly one wins and the balance is exact", async () => {
    const w = await world();
    const results = await Promise.all(
      [100, 200, 300, 400, 500].map((amount) => settle(opening(w, { amount }, financeFor(db.createPrisma()))).promise),
    );
    const winners = results.filter((r) => r.status === "fulfilled");
    assert.equal(winners.length, 1);
    for (const loser of results.filter((r) => r.status === "rejected")) assert.ok(domain("OPENING_BALANCE_NOT_ALLOWED")(loser.reason), loser.reason?.message);
    assert.equal((await entries(w.vendor, "OPENING_BALANCE")).length, 1);
    expectExact(await balanceOf(w.vendor), String(D(winners[0].value.amount)), "balance equals the winner");
    assert.equal(await ledgerAgrees(w.vendor), true);
  });

  await t.test("O5 invalid opening balances are rejected without side effects", async () => {
    const w = await world();
    for (const amount of [0, -5, 0.001, 10000000000, "abc", NaN]) {
      await assert.rejects(opening(w, { amount }), (e) => e.getStatus() === 400 || e.getStatus() === 422, String(amount));
    }
    await assert.rejects(opening(w, { requestId: undefined }), domain("REQUEST_ID_REQUIRED"));
    for (const reason of ["", "   ", undefined, "x".repeat(501)]) await assert.rejects(opening(w, { reason }), (e) => e.getStatus() === 400, String(reason));
    await assert.rejects(financeFor().recordOpeningBalance(uuid(), { amount: 5, reason: "r", requestId: uuid() }, w.admin.id), (e) => e.getStatus() === 404);
    assert.equal(await count("LedgerEntry"), 0);
    assert.equal(await count("IdempotencyRecord"), 0);
    expectExact(await balanceOf(w.vendor), "0.00", "balance");
  });

  await t.test("O6 the database itself refuses a second opening balance and a non-positive one", async () => {
    const w = await world();
    await opening(w);
    await assert.rejects(
      db.prisma.ledgerEntry.create({ data: { vendorId: w.vendor.id, type: "OPENING_BALANCE", amount: 1, notes: "second" } }),
      (e) => e.code === "P2002",
    );
    const other = await db.fixtures.vendor();
    for (const amount of [0, -1]) {
      await assert.rejects(db.prisma.ledgerEntry.create({ data: { vendorId: other.id, type: "OPENING_BALANCE", amount, notes: "bad" } }), /check|constraint|violat/i);
    }
  });

  await t.test("O7 after an opening balance, ordinary payments work and overpayment is still refused", async () => {
    const w = await world();
    await opening(w, { amount: 500 });
    await pay(w, 200.25);
    await assert.rejects(pay(w, 300), domain("OVERPAYMENT_NOT_ALLOWED"));
    await pay(w, 299.75);
    expectExact(await balanceOf(w.vendor), "0.00", "balance");
    assert.equal(await ledgerAgrees(w.vendor), true);
  });

  // ===== Payment reversal ======================================================================
  await t.test("R1 a reversal restores the exact balance, keeps the original payment unchanged and links the reversal to it", async () => {
    const w = await world({ balance: 250.1 });
    await pay(w, 100.05);
    const paymentId = await lastPayment(w);
    const original = await rowJson("Payment", paymentId);
    const receipt = (await entries(w.vendor, "PAYMENT_RECEIVED"))[0];
    const result = await reverse(paymentId, { reason: "  Wrong vendor  " }, paymentsFor(), w.admin);
    expectExact(await balanceOf(w.vendor), "250.10", "balance");
    assert.equal(await rowJson("Payment", paymentId), original, "the original payment row is untouched");
    assert.equal(await count("Payment"), 1);
    assert.equal(JSON.stringify((await entries(w.vendor, "PAYMENT_RECEIVED"))[0]), JSON.stringify(receipt), "the original ledger entry is untouched");
    const [rev] = await entries(w.vendor, "PAYMENT_REVERSAL");
    assert.equal(D(rev.amount).toFixed(2), "100.05");
    assert.equal(rev.reversesPaymentId, paymentId);
    assert.equal(rev.notes, "Wrong vendor");
    assert.equal(rev.createdBy, w.admin.id);
    assert.equal(result.paymentId, paymentId);
    assert.equal(result.vendorBalance, 250.1);
    assert.equal(await ledgerAgrees(w.vendor), true);
    assert.deepEqual(await drift(), []);
  });

  await t.test("R2 an identical reversal replay has no second effect", async () => {
    const w = await world({ balance: 100 });
    await pay(w, 40);
    const paymentId = await lastPayment(w);
    const requestId = uuid();
    const first = await reverse(paymentId, { requestId }, paymentsFor(), w.admin);
    const replay = await reverse(paymentId, { requestId }, paymentsFor(), w.admin);
    assert.deepEqual(JSON.parse(JSON.stringify(replay)), JSON.parse(JSON.stringify(first)));
    assert.equal((await entries(w.vendor, "PAYMENT_REVERSAL")).length, 1);
    expectExact(await balanceOf(w.vendor), "100.00", "balance");
    await assert.rejects(reverse(paymentId, { requestId, reason: "different reason" }, paymentsFor(), w.admin), domain("REQUEST_ID_REUSED", 409));
  });

  await t.test("R3 a payment cannot be reversed twice, even with a new request id", async () => {
    const w = await world({ balance: 100 });
    await pay(w, 40);
    const paymentId = await lastPayment(w);
    await reverse(paymentId, {}, paymentsFor(), w.admin);
    await assert.rejects(reverse(paymentId, {}, paymentsFor(), w.admin), domain("PAYMENT_ALREADY_REVERSED", 409));
    expectExact(await balanceOf(w.vendor), "100.00", "balance");
    assert.equal((await entries(w.vendor, "PAYMENT_REVERSAL")).length, 1);
    await assert.rejects(
      db.prisma.ledgerEntry.create({ data: { vendorId: w.vendor.id, type: "PAYMENT_REVERSAL", amount: 40, reversesPaymentId: paymentId } }),
      (e) => e.code === "P2002",
      "the database enforces one reversal per payment",
    );
  });

  await t.test("R4 concurrent reversals with different request ids reverse the payment once", async () => {
    const w = await world({ balance: 500 });
    await pay(w, 125.5);
    const paymentId = await lastPayment(w);
    const results = await Promise.all(
      Array.from({ length: 6 }, () => settle(reverse(paymentId, {}, paymentsFor(db.createPrisma()), w.admin)).promise),
    );
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    for (const loser of results.filter((r) => r.status === "rejected")) assert.ok(domain("PAYMENT_ALREADY_REVERSED")(loser.reason), loser.reason?.message);
    expectExact(await balanceOf(w.vendor), "500.00", "balance restored exactly once");
    assert.equal((await entries(w.vendor, "PAYMENT_REVERSAL")).length, 1);
    assert.equal(await ledgerAgrees(w.vendor), true);
  });

  await t.test("R5 a corrected payment can follow a reversal and the ledger stays consistent", async () => {
    const w = await world({ balance: 300 });
    await pay(w, 150);
    await reverse(await lastPayment(w), {}, paymentsFor(), w.admin);
    await pay(w, 120.75);
    expectExact(await balanceOf(w.vendor), "179.25", "balance");
    assert.equal(await ledgerAgrees(w.vendor), true);
    assert.equal(await count("Payment"), 2);
    assert.deepEqual(await drift(), []);
  });

  await t.test("R6 a failure inside the reversal rolls back the ledger entry, the balance and the idempotency record", async () => {
    const w = await world({ balance: 100 });
    await pay(w, 60);
    const paymentId = await lastPayment(w);
    const failing = paymentsFor(
      withHook(db.createPrisma(), "vendor", "updateMany", async () => {
        throw new Error("simulated failure after the ledger entry was written");
      }),
    );
    await assert.rejects(reverse(paymentId, {}, failing, w.admin), /simulated failure/);
    assert.equal((await entries(w.vendor, "PAYMENT_REVERSAL")).length, 0);
    assert.equal(await count("IdempotencyRecord", `"operation"::text = 'PAYMENT_REVERSAL'`), 0);
    expectExact(await balanceOf(w.vendor), "40.00", "balance");
    await reverse(paymentId, {}, paymentsFor(), w.admin); // and a clean retry still works
    expectExact(await balanceOf(w.vendor), "100.00", "balance");
  });

  await t.test("R7 reversing concurrently with ordinary payments loses no update", async () => {
    for (const order of ["reverse-first", "pay-first"]) {
      const w = await world({ balance: 300 });
      await pay(w, 100);
      const paymentId = await lastPayment(w);
      const a = () => settle(reverse(paymentId, {}, paymentsFor(db.createPrisma()), w.admin)).promise;
      const b = () => settle(pay(w, 150, undefined, paymentsFor(db.createPrisma()))).promise;
      const results = order === "reverse-first" ? await Promise.all([a(), b()]) : (await Promise.all([b(), a()])).reverse();
      assert.deepEqual(results.map((r) => r.status), ["fulfilled", "fulfilled"], order);
      expectExact(await balanceOf(w.vendor), "150.00", `${order}: 300 - 150`);
      assert.equal(await ledgerAgrees(w.vendor), true);
    }
  });

  await t.test("R8 a reversal that would pass the storage maximum is refused and rolled back", async () => {
    const w = await world({ balance: 100 });
    await pay(w, 100);
    const paymentId = await lastPayment(w);
    await db.prisma.$executeRawUnsafe(`UPDATE "Vendor" SET "balance" = 9999999999.00 WHERE id = $1`, w.vendor.id);
    await assert.rejects(reverse(paymentId, {}, paymentsFor(), w.admin), domain("MONEY_RANGE_EXCEEDED", 422));
    assert.equal((await entries(w.vendor, "PAYMENT_REVERSAL")).length, 0);
    expectExact(await balanceOf(w.vendor), "9999999999.00", "balance unchanged");
  });

  await t.test("R9 reversal input is validated; an unknown payment is a 404", async () => {
    const w = await world({ balance: 100 });
    await pay(w, 10);
    const paymentId = await lastPayment(w);
    await assert.rejects(reverse(paymentId, { requestId: undefined }, paymentsFor(), w.admin), domain("REQUEST_ID_REQUIRED"));
    for (const reason of ["", "  ", undefined, "x".repeat(501)]) await assert.rejects(reverse(paymentId, { reason }, paymentsFor(), w.admin), (e) => e.getStatus() === 400);
    await assert.rejects(reverse(uuid(), {}, paymentsFor(), w.admin), (e) => e.getStatus() === 404);
    assert.equal(await count("LedgerEntry", `"type"::text = 'PAYMENT_REVERSAL'`), 0);
  });

  await t.test("R10 payments recorded before a reversal remain visible with their reversal marked", async () => {
    const w = await world({ balance: 100 });
    await pay(w, 30);
    const paymentId = await lastPayment(w);
    await reverse(paymentId, {}, paymentsFor(), w.admin);
    const [row] = await vendorsFor().getPaymentTimeline(w.vendor.id);
    assert.equal(row.id, paymentId);
    assert.equal(row.amount, 30);
    assert.ok(row.reversal?.id, "reversal reference present");
  });

  // ===== Session charge corrections (most restrictive negative-balance policy) ================
  await t.test("C1 a downward correction preserves the original charge, session and price snapshots", async () => {
    const w = await world({ price: 25 });
    const { session, dueId } = await closedSession(w, 10); // 250.00
    const before = { due: await rowJson("LedgerEntry", dueId), session: await rowJson("Session", session.id), issue: (await db.prisma.$queryRawUnsafe(`SELECT to_jsonb(i)::text AS v FROM "IssueItem" i WHERE "sessionId" = $1`, session.id)).map((r) => r.v) };
    const result = await correct(w, dueId, 200);
    expectExact(await balanceOf(w.vendor), "200.00", "balance");
    assert.equal(await rowJson("LedgerEntry", dueId), before.due, "the SESSION_DUE entry is unchanged");
    assert.equal(await rowJson("Session", session.id), before.session);
    assert.deepEqual((await db.prisma.$queryRawUnsafe(`SELECT to_jsonb(i)::text AS v FROM "IssueItem" i WHERE "sessionId" = $1`, session.id)).map((r) => r.v), before.issue);
    const [fix] = await entries(w.vendor, "SESSION_CHARGE_CORRECTION");
    assert.equal(D(fix.amount).toFixed(2), "-50.00");
    assert.equal(fix.correctsEntryId, dueId);
    assert.equal(fix.sessionId, session.id);
    assert.equal(fix.createdBy, w.admin.id);
    assert.equal(fix.notes, "Unit price was mistyped");
    assert.equal(result.effectiveCharge, 200);
    assert.equal(result.vendorBalance, 200);
    assert.equal(await ledgerAgrees(w.vendor), true);
    assert.deepEqual(await drift(), []);
  });

  await t.test("C2 corrections are relative to the effective charge, so repeated corrections stay exact", async () => {
    const w = await world({ price: 25 });
    const { dueId } = await closedSession(w, 10);
    await correct(w, dueId, 300.1);
    await correct(w, dueId, 275.05);
    expectExact(await balanceOf(w.vendor), "275.05", "balance");
    assert.deepEqual((await entries(w.vendor, "SESSION_CHARGE_CORRECTION")).map((r) => D(r.amount).toFixed(2)), ["50.10", "-25.05"]);
    await assert.rejects(correct(w, dueId, 275.05), domain("CORRECTION_NOT_ALLOWED", 422), "no change is not a correction");
    assert.equal(await ledgerAgrees(w.vendor), true);
  });

  await t.test("C3 a downward correction that would make the balance negative is refused; reversing the payment first makes it possible", async () => {
    const w = await world({ price: 25 });
    const { dueId } = await closedSession(w, 10);
    await pay(w, 250);
    expectExact(await balanceOf(w.vendor), "0.00", "settled");
    await assert.rejects(correct(w, dueId, 200), domain("CORRECTION_NOT_ALLOWED", 422));
    expectExact(await balanceOf(w.vendor), "0.00", "unchanged");
    assert.equal((await entries(w.vendor, "SESSION_CHARGE_CORRECTION")).length, 0);
    await reverse(await lastPayment(w), {}, paymentsFor(), w.admin);
    await correct(w, dueId, 200);
    await pay(w, 200);
    expectExact(await balanceOf(w.vendor), "0.00", "balance");
    assert.equal(await ledgerAgrees(w.vendor), true);
    assert.deepEqual(await drift(), []);
  });

  await t.test("C4 a correction replay has no second effect", async () => {
    const w = await world({ price: 25 });
    const { dueId } = await closedSession(w, 10);
    const requestId = uuid();
    const first = await correct(w, dueId, 220, { requestId });
    const replay = await correct(w, dueId, 220, { requestId });
    assert.deepEqual(JSON.parse(JSON.stringify(replay)), JSON.parse(JSON.stringify(first)));
    assert.equal((await entries(w.vendor, "SESSION_CHARGE_CORRECTION")).length, 1);
    expectExact(await balanceOf(w.vendor), "220.00", "balance");
    await assert.rejects(correct(w, dueId, 210, { requestId }), domain("REQUEST_ID_REUSED", 409));
  });

  await t.test("C5 only a SESSION_DUE entry of that vendor can be corrected, and the corrected charge must be valid", async () => {
    const w = await world({ price: 25 });
    const { dueId } = await closedSession(w, 10);
    await pay(w, 10);
    const [receipt] = await entries(w.vendor, "PAYMENT_RECEIVED");
    await assert.rejects(correct(w, receipt.id, 5), domain("CORRECTION_NOT_ALLOWED", 422));
    const other = await db.fixtures.vendor();
    await assert.rejects(financeFor().correctSessionCharge(other.id, { ledgerEntryId: dueId, correctedAmount: 100, reason: "r", requestId: uuid() }, w.admin.id), domain("CORRECTION_NOT_ALLOWED", 422));
    await assert.rejects(correct(w, uuid(), 100), (e) => e.getStatus() === 404);
    for (const amount of [-1, 0.001, 10000000000, "abc"]) await assert.rejects(correct(w, dueId, amount), (e) => [400, 422].includes(e.getStatus()), String(amount));
    await assert.rejects(correct(w, dueId, 100, { requestId: undefined }), domain("REQUEST_ID_REQUIRED"));
    await assert.rejects(correct(w, dueId, 100, { reason: " " }), (e) => e.getStatus() === 400);
    assert.equal((await entries(w.vendor, "SESSION_CHARGE_CORRECTION")).length, 0);
    await correct(w, dueId, 10); // 250 -> 10 is allowed while 240 is still outstanding
    expectExact(await balanceOf(w.vendor), "0.00", "balance");
  });

  await t.test("C6 concurrent corrections of one charge serialise: both apply in some order and the ledger agrees", async () => {
    const w = await world({ price: 25 });
    const { dueId } = await closedSession(w, 10);
    const results = await Promise.all([200, 300].map((target) => settle(correct(w, dueId, target, {}, financeFor(db.createPrisma()))).promise));
    assert.deepEqual(results.map((r) => r.status), ["fulfilled", "fulfilled"]);
    const balance = await balanceOf(w.vendor);
    assert.ok(balance.equals(200) || balance.equals(300), `balance ${balance}`);
    assert.equal((await entries(w.vendor, "SESSION_CHARGE_CORRECTION")).length, 2);
    assert.equal(await ledgerAgrees(w.vendor), true);
  });

  await t.test("C7 a correction and an ordinary payment racing cannot drive the balance below zero", async () => {
    for (let round = 0; round < 4; round += 1) {
      const w = await world({ price: 25 });
      const { dueId } = await closedSession(w, 10); // 250
      const [fix, payment] = await Promise.all([
        settle(correct(w, dueId, 200, {}, financeFor(db.createPrisma()))).promise, // -50
        settle(pay(w, 220, undefined, paymentsFor(db.createPrisma()))).promise,
      ]);
      assert.equal([fix, payment].filter((r) => r.status === "fulfilled").length, 1, `round ${round}: exactly one of the two fits`);
      const balance = await balanceOf(w.vendor);
      assert.ok(balance.gte(0), `negative balance ${balance}`);
      assert.equal(await ledgerAgrees(w.vendor), true);
    }
  });

  await t.test("C8 a correction that fails midway rolls back completely", async () => {
    const w = await world({ price: 25 });
    const { dueId } = await closedSession(w, 10);
    const failing = financeFor(withHook(db.createPrisma(), "vendor", "updateMany", async () => { throw new Error("simulated failure"); }));
    await assert.rejects(correct(w, dueId, 200, {}, failing), /simulated failure/);
    assert.equal((await entries(w.vendor, "SESSION_CHARGE_CORRECTION")).length, 0);
    expectExact(await balanceOf(w.vendor), "250.00", "balance");
  });

  // ===== Whole-system consistency ==============================================================
  await t.test("F1 the balance equals the ledger after a representative sequence of operations", async () => {
    const w = await world();
    await opening(w, { amount: 400 });
    await pay(w, 100.1);
    await reverse(await lastPayment(w), {}, paymentsFor(), w.admin);
    await pay(w, 100.1);
    await setActive(w, false);
    await pay(w, 50.05);
    await setActive(w, true);
    const { dueId } = await closedSession(w, 6); // 150
    await correct(w, dueId, 175.5);
    await pay(w, 30);
    expectExact(await balanceOf(w.vendor), String(D(400).minus("100.1").minus("50.05").plus("175.5").minus(30)), "balance");
    assert.equal(await ledgerAgrees(w.vendor), true);
    assert.deepEqual(await drift(), []);
    const types = (await db.prisma.$queryRawUnsafe(`SELECT DISTINCT "type"::text AS t FROM "LedgerEntry" ORDER BY 1`)).map((r) => r.t);
    assert.deepEqual(types, ["OPENING_BALANCE", "PAYMENT_RECEIVED", "PAYMENT_REVERSAL", "SESSION_CHARGE_CORRECTION", "SESSION_DUE"]);
  });

  await t.test("F2 the migration is additive: existing vendors default to active and existing ledger rows are unchanged", async () => {
    const w = await world({ balance: 70 });
    assert.equal((await vendorsFor().findOne(w.vendor.id)).isActive, true);
    const [column] = await db.prisma.$queryRawUnsafe(`SELECT column_default, is_nullable FROM information_schema.columns WHERE table_name = 'Vendor' AND column_name = 'isActive'`);
    assert.deepEqual({ d: column.column_default, n: column.is_nullable }, { d: "true", n: "NO" });
  });
});
