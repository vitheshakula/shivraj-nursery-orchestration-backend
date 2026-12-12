// SRN-IMP-07: HTTP contracts, roles and validation of the vendor lifecycle and financial correction routes.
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

test("Vendor lifecycle and financial correction routes (HTTP, PostgreSQL)", { skip }, async (t) => {
  const db = await openTestDatabase();
  const bcrypt = require("bcrypt");
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "vendor-finance-http-"));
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
    const users = { admin: await make("ADMIN"), manager: await make("MANAGER"), staff: await make("STAFF") };
    const login = async (user) => (await call("POST", "/api/auth/login", { body: { email: user.email, password } })).json.data.accessToken;
    const tokens = { admin: await login(users.admin), manager: await login(users.manager), staff: await login(users.staff) };
    const category = await db.prisma.category.create({ data: { name: `Cat ${uuid()}` } });
    const plant = await db.prisma.plant.create({ data: { name: "Plant", categoryId: category.id, vendorPrice: 25, currentStock: 1000 } });
    const vendor = await db.fixtures.vendor();
    return { users, tokens, plant, vendor };
  }
  const ledgerCount = async (type) => (await db.prisma.ledgerEntry.count({ where: type ? { type } : {} }));
  const balance = async (vendor) => Number((await db.prisma.vendor.findUnique({ where: { id: vendor.id } })).balance);

  await t.test("opening balance: ADMIN only, requestId and reason mandatory, exact amounts, replay-safe", async () => {
    const w = await world();
    const route = `/api/vendors/${w.vendor.id}/opening-balance`;
    const body = { amount: 1500.5, reason: "Carried forward from the paper ledger", requestId: uuid() };
    assert.equal((await call("POST", route, { body })).status, 401);
    for (const role of ["staff", "manager"]) assert.equal((await call("POST", route, { token: w.tokens[role], body })).status, 403, role);
    assert.equal(await ledgerCount(), 0);

    for (const bad of [{ ...body, requestId: undefined }, { ...body, reason: undefined }, { ...body, reason: "" }, { ...body, amount: "12.345" }, { ...body, amount: 0 }, { ...body, amount: -4 }, { ...body, balance: 5 }, { ...body, amount: 10000000000 }]) {
      const res = await call("POST", route, { token: w.tokens.admin, body: bad });
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.equal(res.json.success, false);
    }
    assert.equal(await ledgerCount(), 0);

    const ok = await call("POST", route, { token: w.tokens.admin, body });
    assert.equal(ok.status, 201);
    assert.equal(ok.json.data.vendorBalance, 1500.5);
    assert.equal(await balance(w.vendor), 1500.5);
    const replay = await call("POST", route, { token: w.tokens.admin, body });
    assert.equal(replay.status, 201);
    assert.deepEqual(replay.json.data, ok.json.data);
    assert.equal(await ledgerCount("OPENING_BALANCE"), 1);
    const second = await call("POST", route, { token: w.tokens.admin, body: { ...body, requestId: uuid() } });
    assert.equal(second.status, 409);
    assert.equal(second.json.code, "OPENING_BALANCE_NOT_ALLOWED");
  });

  await t.test("payment reversal: ADMIN only, requestId and reason mandatory, and a replay after a role downgrade is refused", async () => {
    const w = await world();
    await db.prisma.vendor.update({ where: { id: w.vendor.id }, data: { balance: 100 } });
    await db.prisma.ledgerEntry.create({ data: { vendorId: w.vendor.id, type: "BALANCE_ADJUSTMENT", amount: 100 } });
    const paid = await call("POST", "/api/payments", { token: w.tokens.staff, body: { vendorId: w.vendor.id, amount: 60.25, mode: "CASH", requestId: uuid() } });
    assert.equal(paid.status, 201, "staff keep ordinary payments");
    const route = `/api/payments/${paid.json.data.id}/reverse`;
    const body = { reason: "Recorded against the wrong vendor", requestId: uuid() };
    for (const role of ["staff", "manager"]) assert.equal((await call("POST", route, { token: w.tokens[role], body })).status, 403, role);
    assert.equal((await call("POST", route, { body })).status, 401);
    for (const bad of [{ ...body, requestId: undefined }, { ...body, reason: undefined }, { ...body, reason: "  " }, { ...body, amount: 1 }]) {
      assert.equal((await call("POST", route, { token: w.tokens.admin, body: bad })).status, 400, JSON.stringify(bad));
    }
    assert.equal(await ledgerCount("PAYMENT_REVERSAL"), 0);

    const ok = await call("POST", route, { token: w.tokens.admin, body });
    assert.equal(ok.status, 201);
    assert.equal(ok.json.data.vendorBalance, 100);
    assert.equal(await balance(w.vendor), 100);
    const again = await call("POST", route, { token: w.tokens.admin, body: { ...body, requestId: uuid() } });
    assert.equal(again.status, 409);
    assert.equal(again.json.code, "PAYMENT_ALREADY_REVERSED");
    assert.equal((await call("POST", `/api/payments/${uuid()}/reverse`, { token: w.tokens.admin, body: { ...body, requestId: uuid() } })).status, 404);

    await db.prisma.user.update({ where: { id: w.users.admin.id }, data: { role: "MANAGER" } });
    const replay = await call("POST", route, { token: w.tokens.admin, body });
    assert.equal(replay.status, 403, "a replay is authorised afresh");
    assert.ok(!replay.text.includes("vendorBalance"));
    await db.prisma.user.update({ where: { id: w.users.admin.id }, data: { role: "ADMIN" } });
    assert.deepEqual((await call("POST", route, { token: w.tokens.admin, body })).json.data, ok.json.data);
    assert.equal(await ledgerCount("PAYMENT_REVERSAL"), 1);
  });

  await t.test("session charge correction: ADMIN only, mandatory request id and reason, original charge preserved", async () => {
    const w = await world();
    const started = await call("POST", "/api/sessions/start", { token: w.tokens.staff, body: { vendorId: w.vendor.id } });
    await call("POST", `/api/sessions/${started.json.data.id}/issue`, { token: w.tokens.staff, body: { items: [{ plantId: w.plant.id, quantity: 10 }] } });
    const closed = await call("POST", `/api/sessions/${started.json.data.id}/close`, { token: w.tokens.staff, body: {} });
    assert.equal(closed.status, 201, "staff keep session closure");
    const due = await db.prisma.ledgerEntry.findFirst({ where: { type: "SESSION_DUE" } });
    const route = `/api/vendors/${w.vendor.id}/session-charge-corrections`;
    const body = { ledgerEntryId: due.id, correctedAmount: 200, reason: "Wrong unit price", requestId: uuid() };
    for (const role of ["staff", "manager"]) assert.equal((await call("POST", route, { token: w.tokens[role], body })).status, 403, role);
    for (const bad of [{ ...body, requestId: undefined }, { ...body, reason: undefined }, { ...body, ledgerEntryId: undefined }, { ...body, correctedAmount: -1 }, { ...body, correctedAmount: "2e2x" }]) {
      assert.equal((await call("POST", route, { token: w.tokens.admin, body: bad })).status, 400, JSON.stringify(bad));
    }
    const ok = await call("POST", route, { token: w.tokens.admin, body });
    assert.equal(ok.status, 201);
    assert.equal(ok.json.data.vendorBalance, 200);
    assert.equal(ok.json.data.originalCharge, 250);
    assert.equal(Number((await db.prisma.ledgerEntry.findUnique({ where: { id: due.id } })).amount), 250, "SESSION_DUE untouched");
    // Paid in full, then a further reduction is refused with a clear domain error.
    await call("POST", "/api/payments", { token: w.tokens.staff, body: { vendorId: w.vendor.id, amount: 200, mode: "CASH" } });
    const refused = await call("POST", route, { token: w.tokens.admin, body: { ...body, correctedAmount: 100, requestId: uuid() } });
    assert.equal(refused.status, 422);
    assert.equal(refused.json.code, "CORRECTION_NOT_ALLOWED");
    assert.equal(await balance(w.vendor), 0);
  });

  await t.test("vendor status: ADMIN and MANAGER; inactive vendors can be paid but cannot start sessions; profile updates cannot touch balance", async () => {
    const w = await world();
    await db.prisma.vendor.update({ where: { id: w.vendor.id }, data: { balance: 90 } });
    await db.prisma.ledgerEntry.create({ data: { vendorId: w.vendor.id, type: "BALANCE_ADJUSTMENT", amount: 90 } });
    const route = `/api/vendors/${w.vendor.id}/status`;
    assert.equal((await call("PATCH", route, { token: w.tokens.staff, body: { isActive: false } })).status, 403);
    assert.equal((await call("PATCH", route, { body: { isActive: false } })).status, 401);
    for (const bad of [{}, { isActive: "no" }, { isActive: false, balance: 0 }]) assert.equal((await call("PATCH", route, { token: w.tokens.manager, body: bad })).status, 400, JSON.stringify(bad));
    const off = await call("PATCH", route, { token: w.tokens.manager, body: { isActive: false } });
    assert.equal(off.status, 200);
    assert.equal(off.json.data.isActive, false);
    assert.equal(off.json.data.balance, 90);

    const blocked = await call("POST", "/api/sessions/start", { token: w.tokens.staff, body: { vendorId: w.vendor.id } });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.code, "VENDOR_INACTIVE");
    assert.equal((await call("POST", "/api/payments", { token: w.tokens.staff, body: { vendorId: w.vendor.id, amount: 30, mode: "CASH" } })).status, 201);
    const list = await call("GET", "/api/vendors", { token: w.tokens.staff });
    assert.equal(list.json.data.find((v) => v.id === w.vendor.id).isActive, false);

    for (const bad of [{ name: "X", phone: "1", balance: 0 }, { name: "X", phone: "1", isActive: true }]) {
      assert.equal((await call("PUT", `/api/vendors/${w.vendor.id}`, { token: w.tokens.manager, body: bad })).status, 400, JSON.stringify(bad));
    }
    assert.equal(await balance(w.vendor), 60);
    const on = await call("PATCH", route, { token: w.tokens.admin, body: { isActive: true } });
    assert.equal(on.json.data.isActive, true);
    assert.equal((await call("POST", "/api/sessions/start", { token: w.tokens.staff, body: { vendorId: w.vendor.id } })).status, 201);
    const refuse = await call("PATCH", route, { token: w.tokens.admin, body: { isActive: false } });
    assert.equal(refuse.status, 409);
    assert.equal(refuse.json.code, "VENDOR_HAS_ACTIVE_SESSION");
  });
});
