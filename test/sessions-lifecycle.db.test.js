// Session lifecycle concurrency and integrity, against a real PostgreSQL (disposable container).
// Opt-in: skipped unless scripts/test-db/up.ps1 has provisioned the database.
//
// Every race uses the production SessionsService and real writes. A caller is paused at a
// database call (`hold`), the second caller is started, and the test waits until the second
// caller has either reached the same point, finished, or is blocked on a PostgreSQL row lock.
// Nothing is accepted on a timeout: a missing condition fails the test.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");
const { skipReason, openTestDatabase } = require("../test-support/test-db.js");
const { createHold, waitUntil, rowLockWaiters, withHook } = require("../test-support/concurrency.js");

const skip = skipReason();

test("Session lifecycle on real PostgreSQL", { skip }, async (t) => {
  const db = await openTestDatabase();
  t.after(() => db.close());
  require("reflect-metadata");
  const { SessionsService } = require("../src/modules/sessions/sessions.service.ts");

  const serviceFor = (client = db.createPrisma()) => new SessionsService(client);
  const hooked = (model, operation, before) => serviceFor(withHook(db.createPrisma(), model, operation, before));

  async function seed({ price = 25, stock = 100, issue = 10, returned = 0 } = {}) {
    await db.reset();
    const user = await db.fixtures.user();
    const vendor = await db.fixtures.vendor();
    const category = await db.prisma.category.create({ data: { name: `Category ${crypto.randomUUID()}` } });
    const plant = await db.prisma.plant.create({
      data: { name: "Test plant", categoryId: category.id, vendorPrice: price, currentStock: stock },
    });
    const session = await db.prisma.session.create({ data: { vendorId: vendor.id, status: "ACTIVE", createdBy: user.id } });
    const setup = serviceFor();
    if (issue) await setup.issueItems(session.id, { items: [{ plantId: plant.id, quantity: issue }] }, user.id);
    if (returned) {
      await setup.returnItems(session.id, { items: [{ plantId: plant.id, quantity: returned, condition: "GOOD" }] }, user.id);
    }
    return { user, vendor, plant, session, price, stock };
  }

  async function snapshot(s) {
    const [issued, returned, ledger, vendor, plant, movements, session, idempotency] = await Promise.all([
      db.prisma.issueItem.aggregate({ where: { sessionId: s.session.id }, _sum: { quantity: true } }),
      db.prisma.returnItem.aggregate({ where: { sessionId: s.session.id }, _sum: { quantity: true } }),
      db.prisma.ledgerEntry.findMany({ where: { sessionId: s.session.id, type: "SESSION_DUE" } }),
      db.prisma.vendor.findUnique({ where: { id: s.vendor.id } }),
      db.prisma.plant.findUnique({ where: { id: s.plant.id } }),
      db.prisma.inventoryMovement.findMany({ where: { sessionId: s.session.id } }),
      db.prisma.session.findUnique({ where: { id: s.session.id } }),
      db.prisma.idempotencyRecord.count(),
    ]);
    const sum = (type) => movements.filter((m) => m.type === type).reduce((total, m) => total + m.quantity, 0);
    return {
      issued: issued._sum.quantity ?? 0,
      returned: returned._sum.quantity ?? 0,
      // Money columns are Decimal(12,2); these tests compare whole-number amounts as JS numbers.
      ledger: ledger.map((entry) => ({ ...entry, amount: Number(entry.amount) })),
      vendor: { ...vendor, balance: Number(vendor.balance) },
      plant,
      session,
      idempotency,
      issueOut: sum("ISSUE_OUT"),
      returnIn: sum("RETURN_IN"),
      movementCount: movements.length,
    };
  }

  /** The books must agree with the persisted issue and return rows, whichever write won. */
  function assertBooksAgree(s, snap) {
    assert.ok(snap.issued - snap.returned >= 0, `sold quantity is negative (${snap.issued - snap.returned})`);
    assert.equal(snap.plant.currentStock, s.stock - snap.issued + snap.returned, "plant stock disagrees with issue/return rows");
    assert.equal(snap.issueOut, -snap.issued, "ISSUE_OUT movements disagree with issue rows");
    assert.equal(snap.returnIn, snap.returned, "RETURN_IN movements disagree with return rows");
    if (snap.session.status === "CLOSED") {
      assert.equal(snap.ledger.length, 1, `expected exactly one SESSION_DUE entry, found ${snap.ledger.length}`);
      assert.equal(snap.ledger[0].amount, (snap.issued - snap.returned) * s.price, "bill excludes or double counts persisted rows");
      assert.equal(snap.vendor.balance, snap.ledger[0].amount, "vendor balance disagrees with the single charge");
    } else {
      assert.equal(snap.ledger.length, 0);
      assert.equal(snap.vendor.balance, 0);
    }
  }

  const settle = (promise) => {
    const box = { done: false };
    box.promise = promise.then(
      (value) => ((box.done = true), { status: "fulfilled", value }),
      (reason) => ((box.done = true), { status: "rejected", reason }),
    );
    return box;
  };

  /** Pause `first` at `hold`, start `second`, wait for a positive signal about it, then release. */
  async function interleave(t2, hold, first, second) {
    const a = settle(first());
    await waitUntil(() => hold.arrivals >= 1, { label: "first caller paused at the hold" });
    const b = settle(second());
    await waitUntil(async () => hold.arrivals >= 2 || b.done || (await rowLockWaiters(db.prisma)) >= 1, {
      label: "second caller reached the hold, finished, or blocked on a row lock",
    });
    const secondState =
      hold.arrivals >= 2 ? "reached the same point as the first (not serialised)"
        : b.done ? "finished while the first was still open (not serialised)"
          : "blocked on a PostgreSQL row lock (serialised)";
    t2.diagnostic(`second caller ${secondState}`);
    hold.release();
    return { first: await a.promise, second: await b.promise };
  }

  const code = (outcome) => outcome.reason?.code;

  // T1 / BL-07 / AC-09: the forced concurrent start lives in sessions-start.db.test.js ----
  await t.test("T1 sequential starts return the existing session, whatever its age (rule: irrespective of date)", async () => {
    await db.reset();
    const user = await db.fixtures.user();
    const vendor = await db.fixtures.vendor();
    const old = await db.prisma.session.create({
      data: { vendorId: vendor.id, status: "ACTIVE", createdAt: new Date(Date.now() - 30 * 86400000) },
    });
    const again = await serviceFor().startSession({ vendorId: vendor.id }, user.id);
    assert.equal(again.id, old.id);
    assert.equal(await db.prisma.session.count(), 1);
  });

  await t.test("T1 a CLOSED session does not block a new one, and another vendor is unaffected", async () => {
    await db.reset();
    const user = await db.fixtures.user();
    const vendor = await db.fixtures.vendor();
    const other = await db.fixtures.vendor();
    const service = serviceFor();
    const first = await service.startSession({ vendorId: vendor.id }, user.id);
    await service.closeSession(first.id, {}, user.id);
    const second = await service.startSession({ vendorId: vendor.id }, user.id);
    const otherSession = await service.startSession({ vendorId: other.id }, user.id);
    assert.notEqual(second.id, first.id);
    assert.notEqual(otherSession.id, second.id);
    assert.equal(await db.prisma.session.count({ where: { status: "ACTIVE" } }), 2);
  });

  await t.test("T1 the database itself refuses a second ACTIVE session for a vendor", async () => {
    await db.reset();
    const vendor = await db.fixtures.vendor();
    await db.prisma.session.create({ data: { vendorId: vendor.id, status: "ACTIVE" } });
    await assert.rejects(db.prisma.session.create({ data: { vendorId: vendor.id, status: "ACTIVE" } }), { code: "P2002" });
    await db.prisma.session.create({ data: { vendorId: vendor.id, status: "CLOSED" } }); // history is unaffected
  });

  // T2 / BL-01 ------------------------------------------------------------------------
  await t.test("T2 two concurrent closes with different request ids bill the vendor once", async (t2) => {
    const s = await seed({ issue: 10, returned: 3 }); // bill (10 - 3) * 25 = 175
    const hold = createHold("ledgerEntry.create");
    const run = (requestId) => hooked("ledgerEntry", "create", () => hold.pass()).closeSession(s.session.id, { requestId }, s.user.id);
    const result = await interleave(t2, hold, () => run(crypto.randomUUID()), () => run(crypto.randomUUID()));

    const snap = await snapshot(s);
    assert.equal(snap.session.status, "CLOSED");
    assert.equal(snap.ledger.length, 1, `SESSION_DUE entries: ${snap.ledger.length}`);
    assert.equal(snap.vendor.balance, 175, `vendor balance ${snap.vendor.balance}`);
    assert.deepEqual([result.first.status, result.second.status].sort(), ["fulfilled", "rejected"]);
    assert.equal(code([result.first, result.second].find((r) => r.status === "rejected")), "SESSION_ALREADY_CLOSED");
    assertBooksAgree(s, snap);
  });

  await t.test("T2 the database refuses a second SESSION_DUE for a session but still allows correction entries", async () => {
    const s = await seed({ issue: 0 });
    const entry = (type, amount) => ({ vendorId: s.vendor.id, sessionId: s.session.id, type, amount });
    await db.prisma.ledgerEntry.create({ data: entry("SESSION_DUE", 100) });
    await assert.rejects(db.prisma.ledgerEntry.create({ data: entry("SESSION_DUE", 100) }), { code: "P2002" });
    await db.prisma.ledgerEntry.create({ data: entry("MANUAL_CORRECTION", -100) });
    await db.prisma.ledgerEntry.create({ data: entry("REFUND", -5) });
    assert.equal(await db.prisma.ledgerEntry.count({ where: { sessionId: s.session.id } }), 3);
  });

  await t.test("T2 a session that already has a charge cannot be closed again", async () => {
    const s = await seed({ issue: 10 });
    await db.prisma.ledgerEntry.create({ data: { vendorId: s.vendor.id, sessionId: s.session.id, type: "SESSION_DUE", amount: 250 } });
    await assert.rejects(serviceFor().closeSession(s.session.id, {}, s.user.id), { code: "INVALID_SESSION_STATE" });
    const snap = await snapshot(s);
    assert.equal(snap.session.status, "ACTIVE");
    assert.equal(snap.ledger.length, 1, "existing charge must be left exactly as found");
    assert.equal(snap.vendor.balance, 0);
  });

  await t.test("a locked session does not block an unrelated session", async () => {
    const s = await seed({ issue: 10 });
    const otherVendor = await db.fixtures.vendor();
    const otherSession = await db.prisma.session.create({ data: { vendorId: otherVendor.id, status: "ACTIVE" } });
    const hold = createHold("close paused while holding its session lock");
    const closing = settle(hooked("ledgerEntry", "create", () => hold.pass()).closeSession(s.session.id, {}, s.user.id));
    await waitUntil(() => hold.arrivals >= 1, { label: "close paused" });
    const other = await serviceFor().issueItems(otherSession.id, { items: [{ plantId: s.plant.id, quantity: 3 }] }, s.user.id);
    assert.equal(other.totalIssuedQuantity, 3);
    assert.equal(closing.done, false, "the first close must still be open while the other session proceeds");
    hold.release();
    assert.equal((await closing.promise).status, "fulfilled");
  });

  // T3 / BL-02 ------------------------------------------------------------------------
  await t.test("T3a issue arriving while a close is mid-flight never ends up unbilled", async (t2) => {
    const s = await seed({ issue: 10 });
    const hold = createHold("close paused after billing was computed");
    const closer = hooked("ledgerEntry", "create", () => hold.pass());
    const issuer = serviceFor();
    const result = await interleave(
      t2, hold,
      () => closer.closeSession(s.session.id, {}, s.user.id),
      () => issuer.issueItems(s.session.id, { items: [{ plantId: s.plant.id, quantity: 5 }] }, s.user.id),
    );
    assert.equal(result.first.status, "fulfilled");
    if (result.second.status === "rejected") assert.equal(code(result.second), "SESSION_ALREADY_CLOSED");
    assertBooksAgree(s, await snapshot(s));
  });

  await t.test("T3b close arriving while an issue is mid-flight bills the committed issue", async (t2) => {
    const s = await seed({ issue: 10 });
    const hold = createHold("issue paused after its writes");
    const issuer = hooked("inventoryMovement", "createMany", () => hold.pass());
    const closer = serviceFor();
    const result = await interleave(
      t2, hold,
      () => issuer.issueItems(s.session.id, { items: [{ plantId: s.plant.id, quantity: 5 }] }, s.user.id),
      () => closer.closeSession(s.session.id, {}, s.user.id),
    );
    assert.equal(result.first.status, "fulfilled");
    assert.equal(result.second.status, "fulfilled");
    assertBooksAgree(s, await snapshot(s));
  });

  // T4 / BL-02 ------------------------------------------------------------------------
  await t.test("T4a return arriving while a close is mid-flight is never both sold and restocked", async (t2) => {
    const s = await seed({ issue: 10 });
    const hold = createHold("close paused after billing was computed");
    const closer = hooked("ledgerEntry", "create", () => hold.pass());
    const returner = serviceFor();
    const result = await interleave(
      t2, hold,
      () => closer.closeSession(s.session.id, {}, s.user.id),
      () => returner.returnItems(s.session.id, { items: [{ plantId: s.plant.id, quantity: 4, condition: "GOOD" }] }, s.user.id),
    );
    assert.equal(result.first.status, "fulfilled");
    if (result.second.status === "rejected") assert.equal(code(result.second), "SESSION_ALREADY_CLOSED");
    assertBooksAgree(s, await snapshot(s));
  });

  await t.test("T4b close arriving while a return is mid-flight bills the committed return", async (t2) => {
    const s = await seed({ issue: 10 });
    const hold = createHold("return paused after its writes");
    const returner = hooked("inventoryMovement", "createMany", () => hold.pass());
    const closer = serviceFor();
    const result = await interleave(
      t2, hold,
      () => returner.returnItems(s.session.id, { items: [{ plantId: s.plant.id, quantity: 4, condition: "GOOD" }] }, s.user.id),
      () => closer.closeSession(s.session.id, {}, s.user.id),
    );
    assert.equal(result.first.status, "fulfilled");
    assert.equal(result.second.status, "fulfilled");
    assertBooksAgree(s, await snapshot(s));
  });

  // T5 / BL-03 ------------------------------------------------------------------------
  await t.test("T5 two concurrent returns of 15 against 20 issued accept only one", async (t2) => {
    const s = await seed({ price: 10, issue: 20 });
    const hold = createHold("returnItem.createMany");
    const run = () =>
      hooked("returnItem", "createMany", () => hold.pass()).returnItems(
        s.session.id,
        { items: [{ plantId: s.plant.id, quantity: 15, condition: "GOOD" }] },
        s.user.id,
      );
    const result = await interleave(t2, hold, run, run);

    const snap = await snapshot(s);
    assert.deepEqual([result.first.status, result.second.status].sort(), ["fulfilled", "rejected"]);
    assert.equal(code([result.first, result.second].find((r) => r.status === "rejected")), "INVALID_RETURN_QUANTITY");
    assert.equal(snap.returned, 15, `accepted returns total ${snap.returned}`);
    assert.equal(snap.returnIn, 15, "the rejected return must leave no inventory movement");
    assert.equal((await db.prisma.inventoryMovement.count({ where: { sessionId: s.session.id, type: "RETURN_IN" } })), 1);
    assertBooksAgree(s, snap);
  });

  await t.test("T5 entries for the same plant in one request are summed against the issued quantity", async () => {
    const s = await seed({ issue: 20 });
    const service = serviceFor();
    const entry = (quantity) => ({ plantId: s.plant.id, quantity, condition: "GOOD" });
    await assert.rejects(service.returnItems(s.session.id, { items: [entry(12), entry(12)] }, s.user.id), { code: "INVALID_RETURN_QUANTITY" });
    assert.equal((await snapshot(s)).returned, 0, "a rejected request must leave no return rows");
    await service.returnItems(s.session.id, { items: [entry(10), entry(10)] }, s.user.id);
    const snap = await snapshot(s);
    assert.equal(snap.returned, 20);
    await assert.rejects(service.returnItems(s.session.id, { items: [entry(1)] }, s.user.id), { code: "INVALID_RETURN_QUANTITY" });
    assertBooksAgree(s, snap);
  });

  // T6 ----------------------------------------------------------------------------------
  const forcedFailure = () => {
    throw new Error("forced failure");
  };

  await t.test("T6 a failure while closing rolls back session, ledger, balance and idempotency record", async () => {
    const s = await seed({ issue: 10, returned: 3 });
    const requestId = crypto.randomUUID();
    // The balance increment is now one atomic updateMany (it carries the range check).
    const service = hooked("vendor", "updateMany", forcedFailure); // fails after session update and ledger insert
    await assert.rejects(service.closeSession(s.session.id, { requestId }, s.user.id), /forced failure/);
    const snap = await snapshot(s);
    assert.equal(snap.session.status, "ACTIVE");
    assert.equal(snap.session.closedAt, null);
    assert.equal(snap.ledger.length, 0);
    assert.equal(snap.vendor.balance, 0);
    assert.equal(snap.idempotency, 0, "idempotency record must roll back with the operation");
    assertBooksAgree(s, snap);
  });

  await t.test("T6 a failure while issuing rolls back issue rows, stock, movements and idempotency record", async () => {
    const s = await seed({ issue: 10 });
    const before = await snapshot(s);
    const service = hooked("inventoryMovement", "createMany", forcedFailure); // after stock decrement and issue rows
    await assert.rejects(
      service.issueItems(s.session.id, { requestId: crypto.randomUUID(), items: [{ plantId: s.plant.id, quantity: 5 }] }, s.user.id),
      /forced failure/,
    );
    const after = await snapshot(s);
    assert.equal(after.issued, before.issued);
    assert.equal(after.plant.currentStock, before.plant.currentStock);
    assert.equal(after.movementCount, before.movementCount);
    assert.equal(after.idempotency, 0);
  });

  await t.test("T6 a failure while returning rolls back return rows, stock, movements and idempotency record", async () => {
    const s = await seed({ issue: 10 });
    const before = await snapshot(s);
    const service = hooked("inventoryMovement", "createMany", forcedFailure); // after return rows and stock increment
    await assert.rejects(
      service.returnItems(
        s.session.id,
        { requestId: crypto.randomUUID(), items: [{ plantId: s.plant.id, quantity: 4, condition: "GOOD" }] },
        s.user.id,
      ),
      /forced failure/,
    );
    const after = await snapshot(s);
    assert.equal(after.returned, 0);
    assert.equal(after.plant.currentStock, before.plant.currentStock);
    assert.equal(after.movementCount, before.movementCount);
    assert.equal(after.idempotency, 0);
  });

  // T7 / BL-11 --------------------------------------------------------------------------
  await t.test("T7 closing a session that was over-returned historically is rejected, not clamped", async () => {
    const s = await seed({ issue: 5 });
    await db.prisma.returnItem.create({ data: { sessionId: s.session.id, plantId: s.plant.id, quantity: 8, condition: "GOOD" } });
    await assert.rejects(serviceFor().closeSession(s.session.id, {}, s.user.id), { code: "INVALID_RETURN_QUANTITY" });
    const snap = await snapshot(s);
    assert.equal(snap.session.status, "ACTIVE");
    assert.equal(snap.ledger.length, 0, "no charge may be written for invalid data");
    assert.equal(snap.vendor.balance, 0);
    assert.equal(snap.returned, 8, "historical data must be left exactly as found");
  });

  await t.test("T7 returns recorded for a plant that was never issued also block closing", async () => {
    const s = await seed({ issue: 5 });
    const category = await db.prisma.category.create({ data: { name: `Category ${crypto.randomUUID()}` } });
    const stranger = await db.prisma.plant.create({ data: { name: "Never issued", categoryId: category.id, vendorPrice: 40, currentStock: 1 } });
    await db.prisma.returnItem.create({ data: { sessionId: s.session.id, plantId: stranger.id, quantity: 2, condition: "GOOD" } });
    await assert.rejects(serviceFor().closeSession(s.session.id, {}, s.user.id), { code: "INVALID_RETURN_QUANTITY" });
    const snap = await snapshot(s);
    assert.equal(snap.session.status, "ACTIVE");
    assert.equal(snap.ledger.length, 0);
  });
});
