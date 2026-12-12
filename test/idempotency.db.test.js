// Idempotency binding and replay safety, against a real PostgreSQL (disposable container).
// Opt-in: skipped unless scripts/test-db/up.ps1 has provisioned the database.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");
const { skipReason, openTestDatabase } = require("../test-support/test-db.js");
const { createHold, waitUntil, rowLockWaiters, advisoryLockWaiters, withHook } = require("../test-support/concurrency.js");
const { createBarrier } = require("../test-support/barrier.js");

const skip = skipReason();
const uuid = () => crypto.randomUUID();
const json = (value) => JSON.parse(JSON.stringify(value));

test("Idempotency on real PostgreSQL", { skip }, async (t) => {
  const db = await openTestDatabase();
  t.after(() => db.close());
  require("reflect-metadata");
  const { SessionsService } = require("../src/modules/sessions/sessions.service.ts");
  const { PaymentsService } = require("../src/modules/payments/payments.service.ts");
  const { PlantsService } = require("../src/modules/plants/plants.service.ts");

  const sessionsFor = (client = db.createPrisma()) => new SessionsService(client);
  const paymentsFor = (client = db.createPrisma()) => new PaymentsService(client);
  const plantsFor = (client = db.createPrisma()) => new PlantsService(client);
  const hooked = (make, model, operation, before) => make(withHook(db.createPrisma(), model, operation, before));
  const settle = (promise) => {
    const box = { done: false };
    box.promise = promise.then(
      (value) => ((box.done = true), { status: "fulfilled", value }),
      (reason) => ((box.done = true), { status: "rejected", reason }),
    );
    return box;
  };
  const reused = (error) => error.code === "REQUEST_ID_REUSED" && error.getStatus() === 409;

  /** Two staff users, a vendor owing 1000, a plant with 100 in stock and an ACTIVE session. */
  async function world({ balance = 1000 } = {}) {
    await db.reset();
    const userA = await db.fixtures.user();
    const userB = await db.fixtures.user();
    const vendor = await db.fixtures.vendor({ balance });
    const otherVendor = await db.fixtures.vendor({ balance });
    const category = await db.prisma.category.create({ data: { name: `Category ${uuid()}` } });
    const plant = await db.prisma.plant.create({ data: { name: "Plant", categoryId: category.id, vendorPrice: 25, currentStock: 100 } });
    const otherPlant = await db.prisma.plant.create({ data: { name: "Other plant", categoryId: category.id, vendorPrice: 25, currentStock: 100 } });
    const session = await db.prisma.session.create({ data: { vendorId: vendor.id, status: "ACTIVE", createdBy: userA.id } });
    const otherSession = await db.prisma.session.create({ data: { vendorId: otherVendor.id, status: "ACTIVE", createdBy: userA.id } });
    return { userA, userB, vendor, otherVendor, plant, otherPlant, session, otherSession, category };
  }
  const pay = (w, amount, requestId, actor = w.userA, vendor = w.vendor, service = paymentsFor()) =>
    service.create({ vendorId: vendor.id, amount, mode: "CASH", ...(requestId ? { requestId } : {}) }, actor.id);
  const issueTo = (w, quantity, requestId, plant = w.plant, session = w.session, actor = w.userA, service = sessionsFor()) =>
    service.issueItems(session.id, { items: [{ plantId: plant.id, quantity }], ...(requestId ? { requestId } : {}) }, actor.id);
  const vendorBalance = async (vendor) => Number((await db.prisma.vendor.findUnique({ where: { id: vendor.id } })).balance);
  const stockOf = async (plant) => (await db.prisma.plant.findUnique({ where: { id: plant.id } })).currentStock;
  const paymentRows = (vendor) => db.prisma.payment.count({ where: { vendorId: vendor.id } });
  const ledgerRows = (vendor, type) => db.prisma.ledgerEntry.count({ where: { vendorId: vendor.id, ...(type ? { type } : {}) } });

  // T1 -------------------------------------------------------------------------------------
  await t.test("T1 an identical payment replay leaves one payment, one ledger entry and one balance decrement", async () => {
    const w = await world();
    const requestId = uuid();
    const first = await pay(w, 100, requestId);
    const replay = await pay(w, 100, requestId);
    assert.deepEqual(replay, json(first), "the replay must return the original response");
    assert.equal(await paymentRows(w.vendor), 1);
    assert.equal(await ledgerRows(w.vendor, "PAYMENT_RECEIVED"), 1);
    assert.equal(await vendorBalance(w.vendor), 900);
    assert.equal(await db.prisma.idempotencyRecord.count(), 1);
  });

  // T2 -------------------------------------------------------------------------------------
  await t.test("T2 two concurrent identical payments commit exactly once (real advisory lock)", async (t2) => {
    const w = await world();
    const requestId = uuid();
    const hold = createHold("first payment inside its transaction");
    const first = settle(pay(w, 100, requestId, w.userA, w.vendor, hooked(paymentsFor, "vendor", "findUnique", () => hold.pass())));
    await waitUntil(() => hold.arrivals >= 1, { label: "first payment paused inside the operation" });
    const second = settle(pay(w, 100, requestId));
    await waitUntil(async () => (await advisoryLockWaiters(db.prisma)) >= 1 || second.done, { label: "second payment waiting on the request lock" });
    t2.diagnostic(second.done ? "second finished early (lock not held)" : "second is waiting on the PostgreSQL advisory lock");
    hold.release();
    const [a, b] = [await first.promise, await second.promise];
    assert.deepEqual([a.status, b.status], ["fulfilled", "fulfilled"]);
    assert.deepEqual(json(a.value), json(b.value));
    assert.equal(await paymentRows(w.vendor), 1);
    assert.equal(await ledgerRows(w.vendor, "PAYMENT_RECEIVED"), 1);
    assert.equal(await vendorBalance(w.vendor), 900);
  });

  // T3 / T4 / T5 / T6 ----------------------------------------------------------------------
  await t.test("T3 reusing a payment request id with another amount is rejected without further effects", async () => {
    const w = await world();
    const requestId = uuid();
    await pay(w, 100, requestId);
    await assert.rejects(pay(w, 150, requestId), reused);
    assert.equal(await vendorBalance(w.vendor), 900);
    assert.equal(await paymentRows(w.vendor), 1);
    assert.equal(await ledgerRows(w.vendor, "PAYMENT_RECEIVED"), 1);
  });

  await t.test("T4 reusing a request id against another vendor, plant or session is rejected", async () => {
    const w = await world();
    const payId = uuid();
    await pay(w, 100, payId);
    await assert.rejects(pay(w, 100, payId, w.userA, w.otherVendor), reused);
    assert.equal(await vendorBalance(w.otherVendor), 1000);
    assert.equal(await paymentRows(w.otherVendor), 0);

    const issueId = uuid();
    await issueTo(w, 5, issueId);
    await assert.rejects(issueTo(w, 5, issueId, w.otherPlant), reused);
    assert.equal(await stockOf(w.otherPlant), 100);
    await assert.rejects(issueTo(w, 5, issueId, w.plant, w.otherSession), reused);
    assert.equal(await db.prisma.issueItem.count({ where: { sessionId: w.otherSession.id } }), 0);
    assert.equal(await stockOf(w.plant), 95);

    const closeId = uuid();
    await sessionsFor().closeSession(w.session.id, { requestId: closeId }, w.userA.id);
    await assert.rejects(sessionsFor().closeSession(w.otherSession.id, { requestId: closeId }, w.userA.id), reused);
    assert.equal((await db.prisma.session.findUnique({ where: { id: w.otherSession.id } })).status, "ACTIVE");
  });

  await t.test("T5 a request id cannot be reused for another operation", async () => {
    const w = await world();
    const requestId = uuid();
    await issueTo(w, 10, requestId);
    const sessions = sessionsFor();
    await assert.rejects(
      sessions.returnItems(w.session.id, { requestId, items: [{ plantId: w.plant.id, quantity: 1, condition: "GOOD" }] }, w.userA.id),
      reused,
    );
    await assert.rejects(pay(w, 10, requestId), reused);
    await assert.rejects(plantsFor().adjustStock(w.plant.id, { quantity: 1, reason: "x", requestId }, w.userA.id), reused);
    await assert.rejects(sessions.closeSession(w.session.id, { requestId }, w.userA.id), reused);
    assert.equal(await stockOf(w.plant), 90);
    assert.equal(await db.prisma.returnItem.count(), 0);
    assert.equal(await paymentRows(w.vendor), 0);
    assert.equal((await db.prisma.session.findUnique({ where: { id: w.session.id } })).status, "ACTIVE");
  });

  await t.test("T6 another user reusing a request id is rejected and learns nothing about the original", async () => {
    const w = await world();
    const requestId = uuid();
    const first = await pay(w, 100, requestId, w.userA);
    let failure;
    await assert.rejects(pay(w, 100, requestId, w.userB), (error) => ((failure = error), reused(error)));
    const body = JSON.stringify(failure.getResponse());
    for (const secret of [first.id, w.userA.id, w.vendor.id, "900"]) assert.ok(!body.includes(secret), `error leaked ${secret}`);
    assert.equal(await vendorBalance(w.vendor), 900);
    assert.equal(await paymentRows(w.vendor), 1);
  });

  // T7 -------------------------------------------------------------------------------------
  await t.test("T7 a failed operation leaves no replay record or partial effect, and the key stays usable", async () => {
    const w = await world();
    const requestId = uuid();
    const failing = hooked(paymentsFor, "ledgerEntry", "create", () => {
      throw new Error("forced failure");
    });
    await assert.rejects(pay(w, 100, requestId, w.userA, w.vendor, failing), /forced failure/);
    assert.equal(await db.prisma.idempotencyRecord.count(), 0);
    assert.equal(await paymentRows(w.vendor), 0);
    assert.equal(await vendorBalance(w.vendor), 1000);
    await pay(w, 100, requestId);
    assert.equal(await vendorBalance(w.vendor), 900);
  });

  // T8 -------------------------------------------------------------------------------------
  await t.test("T8 session start: a replay returns the original session even after it closed; a new id starts a new one", async () => {
    const w = await world();
    await db.prisma.session.deleteMany();
    const sessions = sessionsFor();
    const requestId = uuid();
    const first = await sessions.startSession({ vendorId: w.vendor.id, requestId }, w.userA.id);
    await sessions.closeSession(first.id, {}, w.userA.id);
    const replay = await sessions.startSession({ vendorId: w.vendor.id, requestId }, w.userA.id);
    assert.equal(replay.id, first.id);
    assert.equal(await db.prisma.session.count(), 1, "a replay must not create a session");
    const fresh = await sessions.startSession({ vendorId: w.vendor.id, requestId: uuid() }, w.userA.id);
    assert.notEqual(fresh.id, first.id);
    assert.equal(await db.prisma.session.count({ where: { status: "ACTIVE" } }), 1);
    await assert.rejects(sessions.startSession({ vendorId: w.otherVendor.id, requestId }, w.userA.id), reused);
    await assert.rejects(sessions.startSession({ vendorId: w.vendor.id, requestId }, w.userB.id), reused);
  });

  for (const [label, makeIds] of [
    ["different request ids", () => [uuid(), uuid()]],
    ["no request ids", () => [undefined, undefined]],
  ]) {
    await t.test(`T8 concurrent session starts with ${label} leave one ACTIVE session and one shared result`, async () => {
      const w = await world();
      await db.prisma.session.deleteMany();
      const barrier = createBarrier(2, { timeoutMs: 10000, label: "session.create" });
      const [idA, idB] = makeIds();
      const start = (requestId) =>
        hooked(sessionsFor, "session", "create", () => barrier.arrive()).startSession(
          { vendorId: w.vendor.id, ...(requestId ? { requestId } : {}) },
          w.userA.id,
        );
      const [a, b] = await Promise.all([start(idA), start(idB)]);
      assert.equal(a.id, b.id);
      assert.equal(await db.prisma.session.count(), 1);
      assert.equal(await db.prisma.session.count({ where: { status: "ACTIVE" } }), 1);
      if (idA) {
        // The loser's key resolved to the winning session and must replay to it.
        assert.equal((await sessionsFor().startSession({ vendorId: w.vendor.id, requestId: idB }, w.userA.id)).id, a.id);
      }
    });
  }

  await t.test("T8 concurrent session starts with the same request id create one session", async () => {
    const w = await world();
    await db.prisma.session.deleteMany();
    const requestId = uuid();
    const [a, b] = await Promise.all([0, 1].map(() => sessionsFor().startSession({ vendorId: w.vendor.id, requestId }, w.userA.id)));
    assert.equal(a.id, b.id);
    assert.equal(await db.prisma.session.count(), 1);
  });

  // T9 -------------------------------------------------------------------------------------
  await t.test("T9 a physical count replays once, and counts and adjustments cannot share a request id", async () => {
    const w = await world();
    const plants = plantsFor();
    const plant = await plants.create({ name: "Counted", categoryId: w.category.id, vendorPrice: 10, initialStock: 10 }, w.userA.id);
    const requestId = uuid();
    const body = { countedQuantity: 12, expectedStock: 10, requestId };
    const first = await plants.stockCount(plant.id, body, w.userA.id);
    assert.deepEqual(await plants.stockCount(plant.id, body, w.userA.id), json(first));
    assert.equal(await db.prisma.inventoryMovement.count({ where: { itemId: plant.id, type: "PHYSICAL_COUNT" } }), 1);
    await assert.rejects(plants.adjustStock(plant.id, { quantity: 1, reason: "x", requestId }, w.userA.id), reused);
    const adjustId = uuid();
    await plants.adjustStock(plant.id, { quantity: 1, reason: "x", requestId: adjustId }, w.userA.id);
    await assert.rejects(plants.stockCount(plant.id, { countedQuantity: 13, expectedStock: 13, requestId: adjustId }, w.userA.id), reused);
    assert.equal((await db.prisma.plant.findUnique({ where: { id: plant.id } })).currentStock, 13);
  });

  // T10 ------------------------------------------------------------------------------------
  await t.test("T10 a close replay returns the original response without another charge or balance change", async () => {
    const w = await world({ balance: 0 });
    await issueTo(w, 10);
    const requestId = uuid();
    const first = await sessionsFor().closeSession(w.session.id, { requestId }, w.userA.id);
    const replay = await sessionsFor().closeSession(w.session.id, { requestId }, w.userA.id);
    assert.deepEqual(replay, json(first));
    assert.equal(await ledgerRows(w.vendor, "SESSION_DUE"), 1);
    assert.equal(await vendorBalance(w.vendor), 250);
  });

  // T11 ------------------------------------------------------------------------------------
  await t.test("T11 legacy records never replay, never re-execute and never disclose their response", async () => {
    const w = await world();
    const secret = "LEGACY-SECRET-RESPONSE";
    const requestId = uuid();
    const incompleteId = uuid();
    await db.prisma.idempotencyRecord.createMany({
      data: [
        { requestId, operation: "ISSUE_ITEMS", response: { sessionId: w.session.id, secret } },
        { requestId: incompleteId, operation: "ISSUE_ITEMS" },
      ],
    });
    for (const id of [requestId, incompleteId]) {
      let failure;
      await assert.rejects(issueTo(w, 5, id, w.plant, w.session, w.userB), (error) => ((failure = error), reused(error)));
      assert.ok(!JSON.stringify(failure.getResponse()).includes(secret));
      await assert.rejects(issueTo(w, 5, id), reused);
    }
    assert.equal(await stockOf(w.plant), 100, "a legacy conflict must not execute the operation");
    assert.equal(await db.prisma.issueItem.count(), 0);
    const kept = await db.prisma.idempotencyRecord.findUnique({ where: { requestId } });
    assert.deepEqual([kept.actorId, kept.payloadHash, kept.response.secret], [null, null, secret], "history must be preserved untouched");
  });

  // T12 ------------------------------------------------------------------------------------
  async function paymentVersusClose(t2, { first, amount }) {
    const w = await world({ balance: 100 });
    await issueTo(w, 10); // closing will charge 250
    const hold = createHold(first === "close" ? "close paused holding the session lock" : "payment paused holding the vendor row");
    const closeSvc = first === "close" ? hooked(sessionsFor, "ledgerEntry", "create", () => hold.pass()) : sessionsFor();
    const paySvc = first === "payment" ? hooked(paymentsFor, "payment", "create", () => hold.pass()) : paymentsFor();
    const run = {
      close: () => closeSvc.closeSession(w.session.id, {}, w.userA.id),
      payment: () => pay(w, amount, uuid(), w.userB, w.vendor, paySvc),
    };
    const a = settle(run[first]());
    await waitUntil(() => hold.arrivals >= 1, { label: "first operation paused" });
    const b = settle(run[first === "close" ? "payment" : "close"]());
    await waitUntil(async () => b.done || (await rowLockWaiters(db.prisma)) >= 1, { label: "second operation finished or blocked on a row lock" });
    t2.diagnostic(b.done ? "second finished while the first was open" : "second blocked on a row lock");
    hold.release();
    const outcomes = { first: await a.promise, second: await b.promise };
    const result = (name) => (first === name ? outcomes.first : outcomes.second);
    assert.equal(result("close").status, "fulfilled");
    const paid = result("payment");
    const payments = await paymentRows(w.vendor);
    const balance = await vendorBalance(w.vendor);
    const ledgerSum = (await db.prisma.ledgerEntry.findMany({ where: { vendorId: w.vendor.id } })).reduce((total, e) => total + Number(e.amount), 0);
    assert.equal(balance, 100 + ledgerSum, "vendor balance must equal opening balance plus ledger");
    assert.equal(await ledgerRows(w.vendor, "SESSION_DUE"), 1);
    if (paid.status === "fulfilled") {
      assert.equal(payments, 1);
      assert.equal(balance, 100 + 250 - amount);
    } else {
      assert.equal(paid.reason.code, "OVERPAYMENT_NOT_ALLOWED");
      assert.equal(payments, 0);
      assert.equal(balance, 350);
    }
    return paid.status;
  }

  await t.test("T12 a payment racing a close that holds the session lock keeps balance and ledger consistent", async (t2) => {
    assert.equal(await paymentVersusClose(t2, { first: "close", amount: 80 }), "fulfilled");
    assert.equal(await paymentVersusClose(t2, { first: "close", amount: 200 }), "rejected", "overpayment protection must still apply");
  });

  await t.test("T12 a close racing a payment that holds the vendor row waits and both commit", async (t2) => {
    assert.equal(await paymentVersusClose(t2, { first: "payment", amount: 80 }), "fulfilled");
  });

  // T13 / T14 ------------------------------------------------------------------------------
  await t.test("T13 fields excluded from the identity do not change it; material fields do", async () => {
    const w = await world();
    const requestId = uuid();
    const call = (extra, quantity = 5, id = requestId) =>
      sessionsFor().issueItems(w.session.id, { requestId: id, items: [{ plantId: w.plant.id, quantity, ...extra }] }, w.userA.id);
    await call({ expectedStock: 5 });
    await call({ expectedStock: 999 }); // expectedStock is ignored on issuance, so it is not part of the identity
    assert.equal(await stockOf(w.plant), 95);
    await assert.rejects(call({}, 6), reused);
    assert.equal(await stockOf(w.plant), 95);
  });

  await t.test("T14 callers without request ids keep working by default, and the strict switch makes them mandatory", async () => {
    const w = await world();
    delete process.env.IDEMPOTENCY_REQUIRE_REQUEST_ID;
    await pay(w, 10);
    await issueTo(w, 1);
    await sessionsFor().startSession({ vendorId: w.vendor.id }, w.userA.id);
    assert.equal(await db.prisma.idempotencyRecord.count(), 0, "no record without a request id");
    process.env.IDEMPOTENCY_REQUIRE_REQUEST_ID = "false";
    await pay(w, 10);
    process.env.IDEMPOTENCY_REQUIRE_REQUEST_ID = "true";
    try {
      const rejected = (error) => error.code === "REQUEST_ID_REQUIRED" && error.getStatus() === 400;
      await assert.rejects(pay(w, 10), rejected);
      await assert.rejects(issueTo(w, 1), rejected);
      await assert.rejects(sessionsFor().closeSession(w.session.id, {}, w.userA.id), rejected);
      await assert.rejects(sessionsFor().startSession({ vendorId: w.vendor.id }, w.userA.id), rejected);
      await assert.rejects(plantsFor().adjustStock(w.plant.id, { quantity: 1, reason: "x" }, w.userA.id), rejected);
      assert.equal(await vendorBalance(w.vendor), 980, "strict rejections must have no effect");
      await pay(w, 10, uuid());
      assert.equal(await vendorBalance(w.vendor), 970);
    } finally {
      delete process.env.IDEMPOTENCY_REQUIRE_REQUEST_ID;
    }
  });
});
