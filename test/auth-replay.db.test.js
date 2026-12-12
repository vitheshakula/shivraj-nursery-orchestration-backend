// SRN-IMP-06: authorization is evaluated on every request, including replays of idempotent operations.
// Real AppModule, real guards and validation, real PostgreSQL (disposable container). All credentials are
// generated for this run.
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
require("reflect-metadata");
require("ts-node/register/transpile-only");
const { skipReason, openTestDatabase } = require("../test-support/test-db.js");

const skip = skipReason();
const ROOT = path.resolve(__dirname, "..");
const uuid = () => crypto.randomUUID();

test("Authorization on idempotent replay (HTTP, PostgreSQL)", { skip }, async (t) => {
  const db = await openTestDatabase();
  const bcrypt = require("bcrypt");
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "auth-replay-"));
  const saved = { ...process.env };
  Object.assign(process.env, {
    NODE_ENV: "test",
    DATABASE_URL: process.env.TEST_DATABASE_URL,
    JWT_SECRET: crypto.randomBytes(32).toString("hex"),
    JWT_EXPIRES_IN: "1h",
    CORS_ORIGINS: "http://localhost:3000",
    CLIENT_IP_SOURCE: "cf-connecting-ip",
    MEDIA_STORAGE_PROVIDER: "r2",
    MEDIA_R2_ACCOUNT_ID: "0".repeat(32),
    MEDIA_R2_ACCESS_KEY_ID: "test-only",
    MEDIA_R2_SECRET_ACCESS_KEY: "test-only",
    MEDIA_R2_BUCKET: "test-only",
    MEDIA_R2_PUBLIC_BASE_URL: "https://media.example.test",
  });
  const cwd = process.cwd();
  process.chdir(sandbox);
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require(path.join(ROOT, "src", "app.module.ts"));
  const { configureApp } = require(path.join(ROOT, "src", "app.setup.ts"));
  process.chdir(cwd);
  const app = await NestFactory.create(AppModule, { logger: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  const url = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
    fs.rmSync(sandbox, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });

  const password = crypto.randomBytes(12).toString("hex");
  const hash = await bcrypt.hash(password, 4);
  let clientN = 0;
  const call = async (method, route, { body, token } = {}) => {
    const headers = { "cf-connecting-ip": `198.51.100.${(clientN += 1)}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (token) headers.authorization = `Bearer ${token}`;
    const response = await fetch(`${url}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: response.status, text, json };
  };

  async function world() {
    await db.reset();
    const make = (role) => db.prisma.user.create({ data: { name: role, email: `${role.toLowerCase()}-${uuid().slice(0, 8)}@example.test`, password: hash, role } });
    const manager = await make("MANAGER");
    const staff = await make("STAFF");
    const login = async (user) => (await call("POST", "/api/auth/login", { body: { email: user.email, password } })).json.data.accessToken;
    const category = await db.prisma.category.create({ data: { name: `Cat ${uuid()}` } });
    const plant = await db.prisma.plant.create({ data: { name: "Plant", categoryId: category.id, vendorPrice: 25, currentStock: 0 } });
    const vendor = await db.fixtures.vendor({ balance: 100 });
    return { manager, staff, plant, vendor, managerToken: await login(manager), staffToken: await login(staff) };
  }
  const count = (w, requestId, token = w.managerToken) =>
    call("POST", `/api/plants/${w.plant.id}/stock-count`, { token, body: { countedQuantity: 5, expectedStock: 0, requestId } });

  await t.test("a replay by a user whose role was downgraded is rejected before the stored response is disclosed", async () => {
    const w = await world();
    const requestId = uuid();
    const first = await count(w, requestId);
    assert.equal(first.status, 201);
    assert.equal(first.json.data.countedQuantity, 5);

    await db.prisma.user.update({ where: { id: w.manager.id }, data: { role: "STAFF" } }); // the old token still claims MANAGER
    const replay = await count(w, requestId);
    assert.equal(replay.status, 403);
    assert.ok(!replay.text.includes("countedQuantity") && !replay.text.includes(w.plant.id), "no part of the stored response is disclosed");
    assert.equal(await db.prisma.inventoryMovement.count({ where: { type: "PHYSICAL_COUNT" } }), 1, "and nothing was executed again");

    await db.prisma.user.update({ where: { id: w.manager.id }, data: { role: "MANAGER" } });
    const restored = await count(w, requestId);
    assert.equal(restored.status, 201, "the same authorised user can still replay");
    assert.deepEqual(restored.json.data, first.json.data);
  });

  await t.test("a replay by a disabled user is rejected with 401 and discloses nothing", async () => {
    const w = await world();
    const requestId = uuid();
    assert.equal((await count(w, requestId)).status, 201);
    await db.prisma.user.update({ where: { id: w.manager.id }, data: { status: "DISABLED" } });
    const replay = await count(w, requestId);
    assert.equal(replay.status, 401);
    assert.ok(!replay.text.includes("countedQuantity"));
    const login = await call("POST", "/api/auth/login", { body: { email: w.manager.email, password } });
    assert.equal(login.status, 401, "and a disabled user cannot sign in again");
  });

  await t.test("another authorised user cannot replay someone else's request id", async () => {
    const w = await world();
    const requestId = uuid();
    const payment = (token) => call("POST", "/api/payments", { token, body: { vendorId: w.vendor.id, amount: 10, mode: "CASH", requestId } });
    const first = await payment(w.staffToken);
    assert.equal(first.status, 201);
    const other = await payment(w.managerToken);
    assert.equal(other.status, 409);
    assert.equal(other.json.code, "REQUEST_ID_REUSED");
    assert.ok(!other.text.includes(String(first.json.data.id)), "the original response is not disclosed");
    assert.equal(await db.prisma.payment.count(), 1);
  });

  await t.test("strict request ids are enforced through HTTP, and an identical replay returns the original", async () => {
    const w = await world();
    process.env.IDEMPOTENCY_REQUIRE_REQUEST_ID = "true";
    try {
      const missing = await call("POST", "/api/payments", { token: w.staffToken, body: { vendorId: w.vendor.id, amount: 10, mode: "CASH" } });
      assert.equal(missing.status, 400);
      assert.equal(missing.json.code, "REQUEST_ID_REQUIRED");
      assert.equal(await db.prisma.payment.count(), 0);
      const requestId = uuid();
      const body = { vendorId: w.vendor.id, amount: 10, mode: "CASH", requestId };
      const first = await call("POST", "/api/payments", { token: w.staffToken, body });
      const replay = await call("POST", "/api/payments", { token: w.staffToken, body });
      assert.equal(first.status, 201);
      assert.deepEqual(replay.json, first.json);
      assert.equal(await db.prisma.payment.count(), 1);
      const changed = await call("POST", "/api/payments", { token: w.staffToken, body: { ...body, amount: 11 } });
      assert.equal(changed.status, 409);
    } finally {
      delete process.env.IDEMPOTENCY_REQUIRE_REQUEST_ID;
    }
  });

  await t.test("staff keep dispatch, close and payment access; stock counts stay with admins and managers", async () => {
    const w = await world();
    const staff = w.staffToken;
    const started = await call("POST", "/api/sessions/start", { token: staff, body: { vendorId: w.vendor.id } });
    assert.equal(started.status, 201);
    const sessionId = started.json.data.id;
    assert.equal((await call("POST", `/api/sessions/${sessionId}/issue`, { token: staff, body: { items: [{ plantId: w.plant.id, quantity: 2 }] } })).status, 201);
    const closed = await call("POST", `/api/sessions/${sessionId}/close`, { token: staff, body: {} });
    assert.equal(closed.status, 201);
    assert.equal(closed.json.data.totalBill, 50);
    assert.equal((await call("POST", "/api/payments", { token: staff, body: { vendorId: w.vendor.id, amount: 20, mode: "CASH" } })).status, 201);
    assert.equal((await count(w, uuid(), staff)).status, 403);
  });
});
