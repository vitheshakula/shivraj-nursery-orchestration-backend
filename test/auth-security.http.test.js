// SRN-IMP-06: HTTP-level security regression tests for authentication, throttling, client identity,
// request validation and error safety. The real AppModule and `configureApp` run over an in-memory
// user store (no database). Every credential and secret below is generated test data.
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const Module = require("node:module");
require("reflect-metadata");
require("ts-node/register/transpile-only");

const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");

const ROOT = path.resolve(__dirname, "..");
const originalCwd = process.cwd();
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "auth-security-"));
const SECRET = crypto.randomBytes(32).toString("hex");

const BASE_ENV = {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://unused:unused@127.0.0.1:9/never_connected",
  JWT_SECRET: SECRET,
  JWT_EXPIRES_IN: "1h",
  CORS_ORIGINS: "http://localhost:3000",
  MEDIA_STORAGE_PROVIDER: "r2",
  MEDIA_R2_ACCOUNT_ID: "0".repeat(32),
  MEDIA_R2_ACCESS_KEY_ID: "test-only",
  MEDIA_R2_SECRET_ACCESS_KEY: "test-only",
  MEDIA_R2_BUCKET: "test-only",
  MEDIA_R2_PUBLIC_BASE_URL: "https://media.example.test",
};
Object.assign(process.env, BASE_ENV);

const PASSWORD = crypto.randomBytes(12).toString("hex");
const HASH = bcrypt.hashSync(PASSWORD, 4);
const ID = { admin: crypto.randomUUID(), staff: crypto.randomUUID(), gone: crypto.randomUUID() };
const db = {
  users: [
    { id: ID.admin, name: "Admin", email: "admin@example.test", password: HASH, role: "ADMIN", status: "ACTIVE", lastActiveAt: null },
    { id: ID.staff, name: "Staff", email: "staff@example.test", password: HASH, role: "STAFF", status: "ACTIVE", lastActiveAt: null },
    { id: ID.gone, name: "Gone", email: "gone@example.test", password: HASH, role: "ADMIN", status: "DISABLED", lastActiveAt: null },
  ],
  lookups: 0,
};
class FakePrismaService {
  constructor() {
    this.user = {
      findUnique: async ({ where }) => {
        db.lookups += 1;
        const user = db.users.find((u) => (where.email !== undefined ? u.email === where.email : u.id === where.id));
        return user ? { ...user } : null;
      },
      update: async ({ where, data }) => Object.assign(db.users.find((u) => u.id === where.id), data),
    };
  }
}
{
  const filename = require.resolve(path.join(ROOT, "src", "config", "prisma.service.ts"));
  const fake = new Module(filename);
  fake.filename = filename;
  fake.loaded = true;
  fake.exports = { PrismaService: FakePrismaService };
  require.cache[filename] = fake;
}
process.chdir(sandbox); // keeps @nestjs/config away from the repository's .env
const { NestFactory } = require("@nestjs/core");
const { AppModule } = require(path.join(ROOT, "src", "app.module.ts"));
const { configureApp } = require(path.join(ROOT, "src", "app.setup.ts"));
process.chdir(originalCwd);

const apps = [];
/** Starts a fresh app (fresh in-memory throttle storage) with environment overrides applied during startup only. */
async function startApp(env = {}) {
  const saved = {};
  for (const [key, value] of Object.entries(env)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
    configureApp(app);
    await app.listen(0, "127.0.0.1");
    apps.push(app);
    return { app, url: await app.getUrl() };
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
test.after(async () => {
  for (const app of apps) await app.close();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

async function call(url, method, route, { body, headers = {}, token, raw } = {}) {
  const h = { ...headers };
  if (body !== undefined || raw !== undefined) h["content-type"] = "application/json";
  if (token) h.authorization = `Bearer ${token}`;
  const response = await fetch(`${url}${route}`, { method, headers: h, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: response.status, headers: response.headers, text, json };
}
const sign = (claims, options = {}, secret = SECRET) =>
  jwt.sign({ sub: ID.admin, email: "admin@example.test", role: "ADMIN", name: "Admin", ...claims }, secret, { expiresIn: "1h", ...options });
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const loginBody = (email, password = "wrong-password") => ({ email, password });

let shared;
test.before(async () => {
  shared = await startApp({ CLIENT_IP_SOURCE: "cf-connecting-ip" });
});
const me = (token) => call(shared.url, "GET", "/api/auth/me", { token });

// ---- JWT -----------------------------------------------------------------------------------

test("a valid token is accepted", async () => {
  assert.equal((await me(sign())).status, 200);
});

test("JWT: bad signature, wrong secret, malformed and empty tokens are rejected with 401", async () => {
  const good = sign();
  const tampered = good.slice(0, -4) + (good.endsWith("AAAA") ? "BBBB" : "AAAA");
  for (const token of [tampered, sign({}, {}, crypto.randomBytes(32).toString("hex")), "not.a.jwt", "x", good.split(".").slice(0, 2).join(".")]) {
    const res = await me(token);
    assert.equal(res.status, 401, token.slice(0, 20));
    assert.ok(!/jwt|secret|signature/i.test(res.text.replace(/Unauthorized/g, "")) || res.json.success === false);
  }
  assert.equal((await call(shared.url, "GET", "/api/auth/me", {})).status, 401);
  assert.equal((await call(shared.url, "GET", "/api/auth/me", { headers: { authorization: "Basic abc" } })).status, 401);
});

test("JWT: an expired token is rejected", async () => {
  assert.equal((await me(sign({}, { expiresIn: -10 }))).status, 401);
});

test("JWT: unexpected algorithms are rejected (alg none, and HS384/HS512 signed with the real secret)", async () => {
  const claims = { sub: ID.admin, email: "admin@example.test", role: "ADMIN", name: "Admin", exp: Math.floor(Date.now() / 1000) + 3600 };
  const none = `${b64({ alg: "none", typ: "JWT" })}.${b64(claims)}.`;
  assert.equal((await me(none)).status, 401, "alg none");
  assert.equal((await me(sign({}, { algorithm: "HS384" }))).status, 401, "HS384");
  assert.equal((await me(sign({}, { algorithm: "HS512" }))).status, 401, "HS512");
});

test("JWT: a token without a usable subject, email or role is rejected", async () => {
  for (const claims of [{ sub: undefined }, { role: undefined }, { email: undefined }, { sub: crypto.randomUUID() }]) {
    assert.equal((await me(sign(claims))).status, 401, JSON.stringify(Object.keys(claims)));
  }
});

test("JWT: the role comes from the database, not from the token", async () => {
  const staffTokenClaimingAdmin = sign({ sub: ID.staff, email: "staff@example.test", role: "ADMIN", name: "Staff" });
  const profile = await me(staffTokenClaimingAdmin);
  assert.equal(profile.status, 200);
  assert.equal(profile.json.data.role, "STAFF");
  assert.equal((await call(shared.url, "GET", "/api/admin/users", { token: staffTokenClaimingAdmin })).status, 403);
});

test("JWT: an inactive user's still-valid token is rejected, and so is a role downgrade", async () => {
  assert.equal((await me(sign({ sub: ID.gone, email: "gone@example.test" }))).status, 401);
  const manager = { id: crypto.randomUUID(), name: "M", email: "m@example.test", password: HASH, role: "ADMIN", status: "ACTIVE", lastActiveAt: null };
  db.users.push(manager);
  const token = sign({ sub: manager.id, email: manager.email });
  assert.equal((await call(shared.url, "GET", "/api/auth/me", { token })).json.data.role, "ADMIN");
  manager.role = "STAFF";
  assert.equal((await call(shared.url, "GET", "/api/admin/users", { token })).status, 403);
  manager.status = "DISABLED";
  assert.equal((await me(token)).status, 401);
});

test("login issues HS256 tokens that expire", async () => {
  const res = await call(shared.url, "POST", "/api/auth/login", { body: loginBody("admin@example.test", PASSWORD), headers: { "cf-connecting-ip": "198.51.100.200" } });
  assert.equal(res.status, 201);
  const decoded = jwt.decode(res.json.data.accessToken, { complete: true });
  assert.equal(decoded.header.alg, "HS256");
  assert.ok(decoded.payload.exp > decoded.payload.iat);
  assert.equal(res.json.data.user.password, undefined);
});

// ---- secret configuration -------------------------------------------------------------------

test("startup rejects a missing, short or low-entropy JWT secret", async () => {
  for (const secret of [undefined, "", "short-secret", "a".repeat(40), "x".repeat(31)]) {
    await assert.rejects(startApp({ JWT_SECRET: secret }), /JWT_SECRET/, String(secret));
  }
  await startApp({ JWT_SECRET: crypto.randomBytes(32).toString("hex") }); // a strong one still boots
});

// ---- login throttling and client identity ---------------------------------------------------

test("login: the sixth attempt for one account from one client in a minute gets 429, other accounts are unaffected", async () => {
  const { url } = await startApp({ CLIENT_IP_SOURCE: "cf-connecting-ip" });
  const headers = { "cf-connecting-ip": "203.0.113.10" };
  const statuses = [];
  for (let i = 0; i < 6; i += 1) statuses.push((await call(url, "POST", "/api/auth/login", { body: loginBody("admin@example.test"), headers })).status);
  assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429]);
  const blocked = await call(url, "POST", "/api/auth/login", { body: loginBody("admin@example.test", PASSWORD), headers });
  assert.equal(blocked.status, 429, "even the correct password is blocked while throttled");
  assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
  // A colleague on the same connection signing in as someone else is not locked out.
  assert.equal((await call(url, "POST", "/api/auth/login", { body: loginBody("staff@example.test", PASSWORD), headers })).status, 201);
});

test("login: the throttle response does not reveal whether the account exists", async () => {
  const { url } = await startApp({ CLIENT_IP_SOURCE: "cf-connecting-ip" });
  const headers = { "cf-connecting-ip": "203.0.113.11" };
  const run = async (email) => {
    let last;
    for (let i = 0; i < 6; i += 1) last = await call(url, "POST", "/api/auth/login", { body: loginBody(email), headers });
    return last;
  };
  const known = await run("admin@example.test");
  const unknown = await run("nobody@example.test");
  assert.equal(known.status, 429);
  assert.equal(unknown.status, 429);
  assert.deepEqual(known.json, unknown.json);
});

test("login: one client cannot exceed 20 attempts a minute across many accounts", async () => {
  const { url } = await startApp({ CLIENT_IP_SOURCE: "cf-connecting-ip" });
  const headers = { "cf-connecting-ip": "203.0.113.12" };
  const statuses = [];
  for (let i = 0; i < 22; i += 1) statuses.push((await call(url, "POST", "/api/auth/login", { body: loginBody(`user${i}@example.test`), headers })).status);
  assert.equal(statuses.filter((s) => s === 401).length, 20);
  assert.equal(statuses.filter((s) => s === 429).length, 2);
});

test("client identity: by default a forged cf-connecting-ip is ignored, so rotating it cannot evade the limit", async () => {
  const { url } = await startApp(); // CLIENT_IP_SOURCE unset: socket address only
  const statuses = [];
  for (let i = 0; i < 7; i += 1) {
    statuses.push((await call(url, "POST", "/api/auth/login", { body: loginBody("admin@example.test"), headers: { "cf-connecting-ip": `203.0.113.${50 + i}` } })).status);
  }
  assert.deepEqual(statuses.slice(0, 5), [401, 401, 401, 401, 401]);
  assert.deepEqual(statuses.slice(5), [429, 429]);
});

test("client identity: with the Cloudflare source configured, distinct clients get separate buckets and garbage falls back to the socket", async () => {
  const { url } = await startApp({ CLIENT_IP_SOURCE: "cf-connecting-ip" });
  for (let i = 0; i < 5; i += 1) await call(url, "POST", "/api/auth/login", { body: loginBody("admin@example.test"), headers: { "cf-connecting-ip": "203.0.113.70" } });
  assert.equal((await call(url, "POST", "/api/auth/login", { body: loginBody("admin@example.test"), headers: { "cf-connecting-ip": "203.0.113.70" } })).status, 429);
  assert.equal((await call(url, "POST", "/api/auth/login", { body: loginBody("admin@example.test"), headers: { "cf-connecting-ip": "203.0.113.71" } })).status, 401);
  // Not an IP address: ignored, the request is keyed on the socket instead (and the socket bucket is its own).
  for (let i = 0; i < 5; i += 1) await call(url, "POST", "/api/auth/login", { body: loginBody("admin@example.test"), headers: { "cf-connecting-ip": `rotating-${i}` } });
  assert.equal((await call(url, "POST", "/api/auth/login", { body: loginBody("admin@example.test"), headers: { "cf-connecting-ip": "rotating-x" } })).status, 429);
});

test("client identity: x-forwarded-for is ignored unless proxy hops are configured, and invalid hop settings stop startup", async () => {
  const plain = await startApp();
  const rotating = [];
  for (let i = 0; i < 7; i += 1) rotating.push((await call(plain.url, "POST", "/api/auth/login", { body: loginBody("admin@example.test"), headers: { "x-forwarded-for": `203.0.113.${100 + i}` } })).status);
  assert.deepEqual(rotating.slice(5), [429, 429]);

  const behind = await startApp({ TRUST_PROXY_HOPS: "1" });
  const a = [];
  for (let i = 0; i < 6; i += 1) a.push((await call(behind.url, "POST", "/api/auth/login", { body: loginBody("admin@example.test"), headers: { "x-forwarded-for": "203.0.113.200" } })).status);
  assert.equal(a[5], 429);
  assert.equal((await call(behind.url, "POST", "/api/auth/login", { body: loginBody("admin@example.test"), headers: { "x-forwarded-for": "203.0.113.201" } })).status, 401, "another forwarded client has its own bucket");

  for (const bad of ["-1", "abc", "1.5", "50"]) await assert.rejects(startApp({ TRUST_PROXY_HOPS: bad }), /TRUST_PROXY_HOPS/, bad);
  await assert.rejects(startApp({ CLIENT_IP_SOURCE: "x-real-ip" }), /CLIENT_IP_SOURCE/);
});

// ---- request validation ---------------------------------------------------------------------

test("validation: oversized login fields and bodies are rejected before any lookup", async () => {
  const before = db.lookups;
  const headers = { "cf-connecting-ip": "198.51.100.150" };
  const long = await call(shared.url, "POST", "/api/auth/login", { body: { email: `${"a".repeat(300)}@example.test`, password: "x" }, headers });
  assert.equal(long.status, 400);
  const longPassword = await call(shared.url, "POST", "/api/auth/login", { body: { email: "admin@example.test", password: "p".repeat(5000) }, headers });
  assert.equal(longPassword.status, 400);
  const huge = await call(shared.url, "POST", "/api/auth/login", { raw: JSON.stringify({ email: "a@example.test", password: "p".repeat(300_000) }), headers });
  assert.equal(huge.status, 413);
  assert.equal(db.lookups, before);
  assert.equal(huge.json.success, false);
});

test("validation: unknown properties and oversized item lists are rejected for an authorised caller", async () => {
  const token = sign();
  const plantId = crypto.randomUUID();
  const sessionRoute = `/api/sessions/${crypto.randomUUID()}/issue`;
  const tooMany = await call(shared.url, "POST", sessionRoute, { token, body: { items: Array.from({ length: 201 }, () => ({ plantId, quantity: 1 })) } });
  assert.equal(tooMany.status, 400);
  const extra = await call(shared.url, "POST", sessionRoute, { token, body: { items: [{ plantId, quantity: 1, price: 1 }] } });
  assert.equal(extra.status, 400);
  const excessive = await call(shared.url, "POST", sessionRoute, { token, body: { items: [{ plantId, quantity: 100001 }] } });
  assert.equal(excessive.status, 400);
  const payment = await call(shared.url, "POST", "/api/payments", { token, body: { vendorId: "v", amount: "1e2", mode: "CASH" } });
  assert.equal(payment.status, 400);
  const longId = await call(shared.url, "POST", "/api/payments", { token, body: { vendorId: "v".repeat(500), amount: 5, mode: "CASH" } });
  assert.equal(longId.status, 400);
});

// ---- authorization and error safety ---------------------------------------------------------

test("authorization: staff keep operational routes and are refused management routes; public routes need no token", async () => {
  const staff = sign({ sub: ID.staff, email: "staff@example.test", role: "STAFF" });
  for (const route of ["/api/admin/users", "/api/analytics/dashboard", "/api/reconciliation/summary", "/api/reconciliation/integrity", "/api/analytics/financial-summary?period=today", "/api/admin/media", "/api/admin/content/site-settings"]) {
    assert.equal((await call(shared.url, "GET", route, { token: staff })).status, 403, route);
  }
  assert.equal((await call(shared.url, "POST", `/api/plants/${crypto.randomUUID()}/stock-count`, { token: staff, body: { countedQuantity: 1, expectedStock: 0 } })).status, 403);
  assert.equal((await call(shared.url, "GET", "/api/analytics/dashboard")).status, 401);
  assert.equal((await call(shared.url, "GET", "/api/health")).status, 200);
});

test("errors: 401, 403 and 404 bodies use the envelope and carry no stack traces or internals", async () => {
  const staff = sign({ sub: ID.staff, email: "staff@example.test", role: "STAFF" });
  const cases = [
    await call(shared.url, "GET", "/api/auth/me"),
    await call(shared.url, "GET", "/api/admin/users", { token: staff }),
    await call(shared.url, "GET", "/api/definitely-missing"),
  ];
  for (const res of cases) {
    assert.equal(res.json.success, false);
    assert.deepEqual(Object.keys(res.json).sort(), ["code", "message", "success"]);
    assert.ok(!/node_modules|\bat .+:\d+:\d+|postgres|JWT_SECRET/.test(res.text));
  }
});
