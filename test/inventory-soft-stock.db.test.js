// Soft inventory enforcement and physical stock counts, against a real PostgreSQL
// (disposable container). Opt-in: skipped unless scripts/test-db/up.ps1 has provisioned it.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");
const { skipReason, openTestDatabase } = require("../test-support/test-db.js");
const { createHold, waitUntil, rowLockWaiters, withHook } = require("../test-support/concurrency.js");
const { createBarrier } = require("../test-support/barrier.js");

const skip = skipReason();
const uuid = () => crypto.randomUUID();

test("Soft inventory enforcement on real PostgreSQL", { skip }, async (t) => {
  const db = await openTestDatabase();
  t.after(() => db.close());
  require("reflect-metadata");
  const { SessionsService } = require("../src/modules/sessions/sessions.service.ts");
  const { PlantsService } = require("../src/modules/plants/plants.service.ts");
  const { PlantsController } = require("../src/modules/plants/plants.controller.ts");
  const { ReconciliationService } = require("../src/modules/reconciliation/reconciliation.service.ts");
  const { AnalyticsService } = require("../src/modules/analytics/analytics.service.ts");
  const { ROLES_KEY } = require("../src/modules/auth/decorators/roles.decorator.ts");

  const sessionsFor = (client = db.createPrisma()) => new SessionsService(client);
  const plantsFor = (client = db.createPrisma()) => new PlantsService(client);
  const hooked = (make, model, operation, before) => make(withHook(db.createPrisma(), model, operation, before));

  /** A user, a vendor with an ACTIVE session, and one plant with the given recorded stock. */
  async function world({ stock = 10, status } = {}) {
    await db.reset();
    const user = await db.fixtures.user();
    const vendor = await db.fixtures.vendor();
    const category = await db.prisma.category.create({ data: { name: `Category ${uuid()}` } });
    const plant = await db.prisma.plant.create({
      data: { name: "Test plant", categoryId: category.id, vendorPrice: 25, currentStock: stock, ...(status ? { stockStatus: status } : {}) },
    });
    const session = await db.prisma.session.create({ data: { vendorId: vendor.id, status: "ACTIVE", createdBy: user.id } });
    return { user, vendor, category, plant, session };
  }
  const issue = (w, quantity, extra = {}, service = sessionsFor(), sessionId = w.session.id) =>
    service.issueItems(sessionId, { items: [{ plantId: w.plant.id, quantity, ...extra }] }, w.user.id);
  const stockOf = async (plantId) => (await db.prisma.plant.findUnique({ where: { id: plantId } })).currentStock;
  const movements = (plantId) => db.prisma.inventoryMovement.findMany({ where: { itemId: plantId }, orderBy: { createdAt: "asc" } });
  const movementSum = async (plantId) => (await movements(plantId)).reduce((total, m) => total + m.quantity, 0);
  const settle = (promise) => {
    const box = { done: false };
    box.promise = promise.then(
      (value) => ((box.done = true), { status: "fulfilled", value }),
      (reason) => ((box.done = true), { status: "rejected", reason }),
    );
    return box;
  };

  // T1 - T4 -----------------------------------------------------------------------------
  await t.test("T1 issue with sufficient stock decreases stock and writes the issue row and movement", async () => {
    const w = await world({ stock: 50 });
    const result = await issue(w, 10);
    assert.equal(await stockOf(w.plant.id), 40);
    assert.equal(await db.prisma.issueItem.count({ where: { sessionId: w.session.id } }), 1);
    const [movement] = await movements(w.plant.id);
    assert.deepEqual([movement.type, movement.quantity, movement.sessionId], ["ISSUE_OUT", -10, w.session.id]);
    assert.deepEqual(result.stockWarnings, []);
  });

  await t.test("T2 issuing more than recorded stock succeeds and records negative stock once", async () => {
    const w = await world({ stock: 10 });
    await issue(w, 20);
    assert.equal(await stockOf(w.plant.id), -10);
    const all = await movements(w.plant.id);
    assert.equal(all.length, 1);
    assert.equal(all[0].quantity, -20);
    assert.equal((await sessionsFor().getSessionSummary(w.session.id)).totalIssued, 20);
  });

  await t.test("T3 issuing with zero recorded stock succeeds", async () => {
    const w = await world({ stock: 0 });
    await issue(w, 30);
    assert.equal(await stockOf(w.plant.id), -30);
    assert.deepEqual((await movements(w.plant.id)).map((m) => [m.type, m.quantity]), [["ISSUE_OUT", -30]]);
  });

  await t.test("T4 issuing against already-negative stock succeeds", async () => {
    const w = await world({ stock: -20 });
    await issue(w, 10);
    assert.equal(await stockOf(w.plant.id), -30);
    assert.deepEqual((await movements(w.plant.id)).map((m) => m.quantity), [-10]);
  });

  // Warnings ------------------------------------------------------------------------------
  await t.test("warnings: only TRACKED plants that end below zero are reported, from actual database values", async () => {
    const tracked = await world({ stock: 5, status: "TRACKED" });
    const result = await issue(tracked, 8);
    assert.deepEqual(result.stockWarnings, [
      { plantId: tracked.plant.id, stockStatus: "TRACKED", recordedStockBefore: 5, recordedStockAfter: -3 },
    ]);
    const unverified = await world({ stock: 5, status: "UNVERIFIED" });
    assert.deepEqual((await issue(unverified, 8)).stockWarnings, [], "unverified stock must not claim a shortage");
    const fine = await world({ stock: 5, status: "TRACKED" });
    assert.deepEqual((await issue(fine, 5)).stockWarnings, [], "reaching exactly zero is not negative");
  });

  // T5 ------------------------------------------------------------------------------------
  await t.test("T5 concurrent issues of one plant from two vendors both succeed and no update is lost", async () => {
    const w = await world({ stock: 10, status: "TRACKED" });
    const otherVendor = await db.fixtures.vendor();
    const other = await db.prisma.session.create({ data: { vendorId: otherVendor.id, status: "ACTIVE" } });
    // Both callers are held after their plant-existence check, then race into the stock update.
    const barrier = createBarrier(2, { timeoutMs: 10000, label: "plant check" });
    const service = () => hooked(sessionsFor, "plant", "findMany", () => barrier.arrive());
    const results = await Promise.all([
      issue(w, 8, {}, service(), w.session.id),
      issue(w, 8, {}, service(), other.id),
    ]);
    assert.equal(await stockOf(w.plant.id), -6);
    assert.deepEqual((await movements(w.plant.id)).map((m) => m.quantity), [-8, -8]);
    const warnings = results.flatMap((r) => r.stockWarnings);
    assert.equal(warnings.length, 1, "only the issue that crossed below zero warns");
    assert.deepEqual([warnings[0].recordedStockBefore, warnings[0].recordedStockAfter], [2, -6]);
  });

  // T6 ------------------------------------------------------------------------------------
  await t.test("T6 returns still cannot exceed issued quantity, including concurrent returns, with soft stock", async () => {
    const w = await world({ stock: 5 }); // issuing 20 drives recorded stock to -15
    await issue(w, 20);
    const sessions = sessionsFor();
    await assert.rejects(
      sessions.returnItems(w.session.id, { items: [{ plantId: w.plant.id, quantity: 21, condition: "GOOD" }] }, w.user.id),
      { code: "INVALID_RETURN_QUANTITY" },
    );
    const hold = createHold("returnItem.createMany");
    const run = () =>
      hooked(sessionsFor, "returnItem", "createMany", () => hold.pass()).returnItems(
        w.session.id,
        { items: [{ plantId: w.plant.id, quantity: 15, condition: "GOOD" }] },
        w.user.id,
      );
    const a = settle(run());
    await waitUntil(() => hold.arrivals >= 1, { label: "first return paused" });
    const b = settle(run());
    await waitUntil(async () => hold.arrivals >= 2 || b.done || (await rowLockWaiters(db.prisma)) >= 1, { label: "second return placed" });
    hold.release();
    const outcomes = [await a.promise, await b.promise];
    assert.deepEqual(outcomes.map((o) => o.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(outcomes.find((o) => o.status === "rejected").reason.code, "INVALID_RETURN_QUANTITY");
    assert.equal(await stockOf(w.plant.id), 0); // 5 - 20 + 15
    assert.equal(await movementSum(w.plant.id), -5);
  });

  // T7 ------------------------------------------------------------------------------------
  await t.test("T7 a failure during issuance rolls back stock, issue rows and movements together", async () => {
    const w = await world({ stock: 10 });
    const failing = hooked(sessionsFor, "inventoryMovement", "createMany", () => {
      throw new Error("forced failure");
    });
    await assert.rejects(issue(w, 20, {}, failing), /forced failure/);
    assert.equal(await stockOf(w.plant.id), 10);
    assert.equal(await db.prisma.issueItem.count(), 0);
    assert.equal((await movements(w.plant.id)).length, 0);
  });

  // T8 ------------------------------------------------------------------------------------
  await t.test("T8 replaying an issue with the same request id changes stock once", async () => {
    const w = await world({ stock: 10 });
    const sessions = sessionsFor();
    const requestId = uuid();
    const body = { requestId, items: [{ plantId: w.plant.id, quantity: 4 }] };
    const first = await sessions.issueItems(w.session.id, body, w.user.id);
    const replay = await sessions.issueItems(w.session.id, body, w.user.id);
    assert.deepEqual(replay, first);
    assert.equal(await stockOf(w.plant.id), 6);
    assert.equal(await db.prisma.issueItem.count(), 1);
    assert.equal((await movements(w.plant.id)).length, 1);
  });

  // T9 ------------------------------------------------------------------------------------
  await t.test("T9 a missing plant is rejected as PLANT_NOT_FOUND with nothing mutated", async () => {
    const w = await world({ stock: 10 });
    const missing = uuid();
    await assert.rejects(
      sessionsFor().issueItems(
        w.session.id,
        { items: [{ plantId: w.plant.id, quantity: 3 }, { plantId: missing, quantity: 1 }] },
        w.user.id,
      ),
      (error) => error.code === "PLANT_NOT_FOUND" && error.getStatus() === 404 && error.getResponse().message.includes(missing),
    );
    assert.equal(await stockOf(w.plant.id), 10);
    assert.equal(await db.prisma.issueItem.count(), 0);
    assert.equal(await db.prisma.inventoryMovement.count(), 0);
  });

  // T10 -----------------------------------------------------------------------------------
  await t.test("T10 a stale expectedStock on issuance no longer blocks dispatch", async () => {
    const w = await world({ stock: 10 });
    await issue(w, 3, { expectedStock: 99 });
    await issue(w, 3, { expectedStock: -4 });
    assert.equal(await stockOf(w.plant.id), 4);
  });

  // Adjustments ---------------------------------------------------------------------------
  await t.test("adjustments: negative corrections may go below zero and are ADJUSTMENT unless explicitly DAMAGE", async () => {
    const w = await world({ stock: 3 });
    const plants = plantsFor();
    await plants.adjustStock(w.plant.id, { quantity: -5, reason: "recount" }, w.user.id);
    await plants.adjustStock(w.plant.id, { quantity: -2, reason: "broken pots", movementType: "DAMAGE" }, w.user.id);
    assert.equal(await stockOf(w.plant.id), -4);
    assert.deepEqual((await movements(w.plant.id)).map((m) => [m.type, m.quantity]), [["ADJUSTMENT", -5], ["DAMAGE", -2]]);
    await assert.rejects(
      plants.adjustStock(w.plant.id, { quantity: 2, reason: "x", movementType: "DAMAGE" }, w.user.id),
      { code: "INVALID_STOCK_OPERATION" },
    );
    await assert.rejects(
      plants.adjustStock(w.plant.id, { quantity: 1, reason: "x", expectedStock: 100 }, w.user.id),
      { code: "STALE_INVENTORY_STATE" },
    );
    assert.equal(await stockOf(w.plant.id), -4);
  });

  await t.test("adjustments: reserved movement types are not accepted by the ordinary adjustment contract", async () => {
    require("reflect-metadata");
    const { validate } = require("class-validator");
    const { plainToInstance } = require("class-transformer");
    const { AdjustStockDto } = require("../src/modules/plants/dto/adjust-stock.dto.ts");
    const errors = async (body) => (await validate(plainToInstance(AdjustStockDto, { quantity: -1, reason: "r", ...body }))).length;
    assert.equal(await errors({}), 0);
    assert.equal(await errors({ movementType: "ADJUSTMENT" }), 0);
    assert.equal(await errors({ movementType: "DAMAGE" }), 0);
    for (const reserved of ["ISSUE_OUT", "RETURN_IN", "PURCHASE", "PHYSICAL_COUNT"]) {
      assert.equal(await errors({ movementType: reserved }), 1, `${reserved} must be rejected`);
    }
  });

  // T11 -----------------------------------------------------------------------------------
  async function countWorld(stock) {
    const w = await world({ stock: 0 });
    const plants = plantsFor();
    const plant = await plants.create({ name: "Counted plant", categoryId: w.category.id, vendorPrice: 10, initialStock: Math.max(stock, 0) }, w.user.id);
    if (stock < 0) await issue({ ...w, plant }, -stock); // drive recorded stock negative through real issues
    return { ...w, plant, plants };
  }
  const count = (w, countedQuantity, extra = {}, service = w.plants) =>
    service.stockCount(w.plant.id, { countedQuantity, requestId: uuid(), expectedStock: undefined, ...extra }, w.user.id);

  await t.test("T11 an initial count sets the baseline, records the audit movement and marks the plant TRACKED", async () => {
    const w = await countWorld(7);
    assert.equal((await db.prisma.plant.findUnique({ where: { id: w.plant.id } })).stockStatus, "UNVERIFIED");
    const result = await count(w, 12, { expectedStock: 7, reason: "opening count" });
    const plant = await db.prisma.plant.findUnique({ where: { id: w.plant.id } });
    assert.deepEqual([plant.currentStock, plant.stockStatus], [12, "TRACKED"]);
    const last = (await movements(w.plant.id)).at(-1);
    assert.deepEqual([last.type, last.quantity, last.countedQuantity, last.createdBy, last.notes], ["PHYSICAL_COUNT", 5, 12, w.user.id, "opening count"]);
    assert.equal(result.difference, 5);
    assert.equal(await movementSum(w.plant.id), 12, "recorded stock must still equal the movement journal");
    assert.ok((await movements(w.plant.id)).slice(0, -1).every((m) => m.countedQuantity === null));
  });

  await t.test("T11 a count corrects negative recorded stock", async () => {
    const w = await countWorld(-30);
    assert.equal(await stockOf(w.plant.id), -30);
    await count(w, 4, { expectedStock: -30 });
    assert.equal(await stockOf(w.plant.id), 4);
    assert.equal(await movementSum(w.plant.id), 4);
  });

  await t.test("T11 a count corrects positive recorded stock downwards, and an equal count still sets the baseline", async () => {
    const w = await countWorld(20);
    await count(w, 15, { expectedStock: 20 });
    assert.equal(await stockOf(w.plant.id), 15);
    const same = await countWorld(9);
    await count(same, 9, { expectedStock: 9 });
    const last = (await movements(same.plant.id)).at(-1);
    assert.deepEqual([last.type, last.quantity, last.countedQuantity], ["PHYSICAL_COUNT", 0, 9]);
    assert.equal((await db.prisma.plant.findUnique({ where: { id: same.plant.id } })).stockStatus, "TRACKED");
  });

  await t.test("T11 a stale count is rejected without a movement or status change", async () => {
    const w = await countWorld(10);
    await issue(w, 3); // recorded stock is now 7; the counter looked at 10
    const before = (await movements(w.plant.id)).length;
    await assert.rejects(count(w, 10, { expectedStock: 10 }), { code: "STALE_INVENTORY_STATE" });
    assert.equal((await movements(w.plant.id)).length, before);
    const plant = await db.prisma.plant.findUnique({ where: { id: w.plant.id } });
    assert.deepEqual([plant.currentStock, plant.stockStatus], [7, "UNVERIFIED"]);
  });

  await t.test("T11 an issue racing a count is serialised and never lost", async (t2) => {
    const w = await countWorld(10);
    const hold = createHold("count paused after its writes");
    const counting = hooked(plantsFor, "inventoryMovement", "create", () => hold.pass());
    const a = settle(count(w, 12, { expectedStock: 10 }, counting));
    await waitUntil(() => hold.arrivals >= 1, { label: "count paused" });
    const b = settle(issue(w, 5));
    await waitUntil(async () => b.done || (await rowLockWaiters(db.prisma)) >= 1, { label: "issue blocked on the plant row" });
    t2.diagnostic(b.done ? "issue finished before count committed (not serialised)" : "issue blocked on the plant row (serialised)");
    hold.release();
    assert.equal((await a.promise).status, "fulfilled");
    assert.equal((await b.promise).status, "fulfilled");
    assert.equal(await stockOf(w.plant.id), 7, "count baseline 12 minus the issue of 5");
    assert.equal(await movementSum(w.plant.id), 7);
  });

  await t.test("T11 replaying a count request changes nothing and does not reset the baseline", async () => {
    const w = await countWorld(10);
    const requestId = uuid();
    const first = await count(w, 12, { requestId, expectedStock: 10 });
    await issue(w, 2);
    const replay = await count(w, 12, { requestId, expectedStock: 10 });
    assert.deepEqual(replay, first);
    assert.equal(await stockOf(w.plant.id), 10, "replay must not re-apply the count");
    assert.equal((await movements(w.plant.id)).filter((m) => m.type === "PHYSICAL_COUNT").length, 1);
  });

  await t.test("T11 count input is validated and the route is limited to ADMIN and MANAGER", async () => {
    const { validate } = require("class-validator");
    const { plainToInstance } = require("class-transformer");
    const { StockCountDto } = require("../src/modules/plants/dto/stock-count.dto.ts");
    const errors = async (body) => (await validate(plainToInstance(StockCountDto, body))).length;
    const good = { countedQuantity: 3, expectedStock: -2, requestId: "r1" };
    assert.equal(await errors(good), 0);
    assert.equal(await errors({ ...good, countedQuantity: 0 }), 0);
    for (const bad of [{ countedQuantity: -1 }, { countedQuantity: 1.5 }, { countedQuantity: undefined }, { expectedStock: undefined }, { requestId: undefined }, { requestId: "" }]) {
      assert.ok((await errors({ ...good, ...bad })) > 0, `${JSON.stringify(bad)} must be rejected`);
    }
    assert.deepEqual(Reflect.getMetadata(ROLES_KEY, PlantsController.prototype.stockCount), ["ADMIN", "MANAGER"]);
    const w = await world({ stock: 1 });
    await assert.rejects(
      plantsFor().stockCount(uuid(), { countedQuantity: 1, expectedStock: 1, requestId: uuid() }, w.user.id),
      { code: "PLANT_NOT_FOUND" },
    );
  });

  // Reconciliation and low stock ------------------------------------------------------------
  await t.test("reconciliation and low stock: negative stock is not drift, and unverified plants are not confirmed shortages", async () => {
    const w = await countWorld(0);
    await issue(w, 6); // recorded -6, journal -6
    const category = w.category;
    const tracked = await db.prisma.plant.create({ data: { name: "Tracked low", categoryId: category.id, vendorPrice: 1, currentStock: 0, stockStatus: "TRACKED" } });
    const rows = await new ReconciliationService(db.createPrisma()).getStockReconciliation();
    const row = rows.find((r) => r.itemId === w.plant.id);
    assert.deepEqual([row.storedStock, row.movementDerivedStock, row.hasDrift, row.stockStatus], [-6, -6, false, "UNVERIFIED"]);
    const low = await plantsFor().getLowStockItems(5);
    assert.deepEqual(low.map((p) => p.id), [tracked.id]);
    const insights = await new AnalyticsService(db.createPrisma()).getOperationalInsights(7, 5, 1000);
    assert.deepEqual(insights.inventory.lowStockItems.map((p) => p.id), [tracked.id]);
    assert.equal(insights.inventory.unverifiedPlantCount, 2); // the world plant and the counted plant
  });
});
