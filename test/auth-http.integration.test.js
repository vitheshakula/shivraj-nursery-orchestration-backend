// HTTP integration test for login, using the real AppModule and the same
// `configureApp` wiring as `main.ts`.
//
// Isolation:
// - PrismaService is replaced by an in-memory fake before any module loads, so
//   no Prisma client is constructed and no database is contacted.
// - The process runs from an empty temp directory while the app module loads,
//   so @nestjs/config cannot read the repository's .env file.
// - All configuration below is placeholder test data.
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
require("reflect-metadata");
require("ts-node/register/transpile-only"); // registers with the repo tsconfig

const bcrypt = require("bcrypt");

const ROOT = path.resolve(__dirname, "..");
const originalCwd = process.cwd();
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "auth-http-"));

Object.assign(process.env, {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://unused:unused@127.0.0.1:9/never_connected",
  JWT_SECRET: "integration-test-only-secret",
  JWT_EXPIRES_IN: "1h",
  CORS_ORIGINS: "http://localhost:3000",
  MEDIA_STORAGE_PROVIDER: "r2",
  MEDIA_R2_ACCOUNT_ID: "0".repeat(32),
  MEDIA_R2_ACCESS_KEY_ID: "test-only",
  MEDIA_R2_SECRET_ACCESS_KEY: "test-only",
  MEDIA_R2_BUCKET: "test-only",
  MEDIA_R2_PUBLIC_BASE_URL: "https://media.example.test",
});

// ---- in-memory user store ---------------------------------------------------

const PASSWORD = "integration-correct-password";
const HASH = bcrypt.hashSync(PASSWORD, 10);
const db = {
  users: [
    { id: "6d1f8c1e-1111-4111-8111-111111111111", name: "Owner", email: "admin@example.test", password: HASH, role: "ADMIN", status: "ACTIVE", lastActiveAt: null, lastLoginAt: null },
    { id: "6d1f8c1e-2222-4222-8222-222222222222", name: "Former", email: "former@example.test", password: HASH, role: "ADMIN", status: "DISABLED", lastActiveAt: null, lastLoginAt: null },
  ],
  lookups: 0,
  failNextLookup: null,
};

class FakePrismaService {
  constructor() {
    this.user = {
      findUnique: async ({ where }) => {
        db.lookups += 1;
        if (db.failNextLookup) {
          const error = db.failNextLookup;
          db.failNextLookup = null;
          throw error;
        }
        const user = db.users.find((u) => (where.email !== undefined ? u.email === where.email : u.id === where.id));
        return user ? { ...user } : null;
      },
      update: async ({ where, data }) => {
        const user = db.users.find((u) => u.id === where.id);
        Object.assign(user, data);
        return { ...user };
      },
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

process.chdir(sandbox);
const { NestFactory } = require("@nestjs/core");
const { AppModule } = require(path.join(ROOT, "src", "app.module.ts"));
const { configureApp } = require(path.join(ROOT, "src", "app.setup.ts"));
const { PrismaService } = require(path.join(ROOT, "src", "config", "prisma.service.ts"));
process.chdir(originalCwd);

let app;
let baseUrl;

test.before(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  baseUrl = await app.getUrl();
});

test.after(async () => {
  await app?.close();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

// Each test uses its own client key so per-IP buckets never interfere.
let nextClient = 1;
const newClient = () => `198.51.100.${nextClient++}`;

async function call(method, route, { body, client, token, raw } = {}) {
  const headers = { "cf-connecting-ip": client ?? newClient() };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: response.status, headers: response.headers, text, json };
}
const login = (body, client) => call("POST", "/api/auth/login", { body, client });

const INVALID = { success: false, code: "REQUEST_FAILED", message: "Invalid email or password" };
// Existing contract: POST /auth/login answers 201 (NestJS @Post default) on success.
const LOGIN_OK = 201;

// ---- startup and registration -----------------------------------------------

test("the real application boots with the fake data layer", async () => {
  assert.ok(app.get(PrismaService) instanceof FakePrismaService);
  const health = await call("GET", "/api/health");
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { success: true, code: "OK", message: "OK", data: { status: "ok" } });
});

test("startup fails clearly when the dummy password hash cannot be created", async () => {
  const realHash = bcrypt.hash;
  bcrypt.hash = async () => { throw new Error("simulated bcrypt failure"); };
  try {
    await assert.rejects(
      NestFactory.create(AppModule, { logger: false, abortOnError: false }),
      /Login timing protection could not be initialised.*simulated bcrypt failure/,
    );
  } finally {
    bcrypt.hash = realHash;
  }
});

test("the auth controller is registered under the global prefix and guarded", async () => {
  assert.equal((await call("POST", "/auth/login", { body: {} })).status, 404);
  const me = await call("GET", "/api/auth/me");
  assert.equal(me.status, 401);
  assert.equal(me.json.success, false);
});

// ---- outcomes -----------------------------------------------------------------

test("valid login returns a token and safe user, and the token authorises /auth/me", async () => {
  const res = await login({ email: "admin@example.test", password: PASSWORD });
  assert.equal(res.status, LOGIN_OK);
  assert.equal(res.json.success, true);
  assert.equal(typeof res.json.data.accessToken, "string");
  assert.deepEqual(Object.keys(res.json.data.user).sort(), ["email", "id", "name", "role"]);
  assert.ok(!res.text.includes(HASH) && !res.text.includes("password"));

  const me = await call("GET", "/api/auth/me", { token: res.json.data.accessToken });
  assert.equal(me.status, 200);
  assert.equal(me.json.data.role, "ADMIN");
});

test("mixed-case email signs in to the lowercase stored account", async () => {
  const res = await login({ email: "Admin@Example.TEST", password: PASSWORD });
  assert.equal(res.status, LOGIN_OK);
  assert.equal(res.json.data.user.email, "admin@example.test");
});

test("wrong password, unknown account and inactive account return an identical 401", async () => {
  const bodies = [
    await login({ email: "admin@example.test", password: "wrong-password" }),
    await login({ email: "nobody@example.test", password: PASSWORD }),
    await login({ email: "former@example.test", password: PASSWORD }),
  ];
  for (const res of bodies) {
    assert.equal(res.status, 401);
    assert.deepEqual(res.json, INVALID);
    assert.equal(res.headers.get("retry-after"), null);
  }
});

test("malformed input is rejected with 400 before any lookup and is never echoed", async () => {
  const before = db.lookups;
  const cases = [
    { email: "not-an-email", password: "secret-value-1" },
    { email: "admin@example.test" },
    { email: "admin@example.test", password: "secret-value-2", role: "ADMIN" },
  ];
  for (const body of cases) {
    const res = await login(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.json.success, false);
    assert.ok(!res.text.includes("secret-value"));
  }
  const invalidJson = await call("POST", "/api/auth/login", { raw: "{not json", body: {} });
  assert.equal(invalidJson.status, 400);
  assert.equal(invalidJson.json.success, false);
  assert.ok(!/node_modules|\bat .+:\d+:\d+/.test(invalidJson.text), "no stack trace");
  assert.equal(db.lookups, before);
});
// ---- per-IP limit -------------------------------------------------------------

const LOGIN_RATE_LIMIT = 50;

test("the 51st attempt in 60s from one client gets 429 + Retry-After without touching the database", async () => {
  const client = newClient();

  for (let i = 0; i < LOGIN_RATE_LIMIT; i += 1) {
    assert.equal(
      (await login({ email: "admin@example.test", password: "wrong" }, client)).status,
      401,
    );
  }

  const before = db.lookups;
  const res = await login(
    { email: "admin@example.test", password: PASSWORD },
    client,
  );

  assert.equal(res.status, 429);

  const retryAfter = Number(res.headers.get("retry-after"));
  assert.ok(
    Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60,
    `Retry-After ${retryAfter}`,
  );

  assert.equal(res.json.success, false);
  assert.equal(db.lookups, before);
});

test("a successful login does not reset or bypass the per-IP limit", async () => {
  const client = newClient();

  assert.equal(
    (await login({ email: "admin@example.test", password: PASSWORD }, client)).status,
    LOGIN_OK,
  );

  for (let i = 0; i < LOGIN_RATE_LIMIT - 1; i += 1) {
    assert.equal(
      (await login({ email: "admin@example.test", password: "wrong" }, client)).status,
      401,
    );
  }

  assert.equal(
    (await login({ email: "admin@example.test", password: PASSWORD }, client)).status,
    429,
  );
});

test("concurrent requests cannot exceed the per-IP capacity", async () => {
  const client = newClient();
  const before = db.lookups;

  const results = await Promise.all(
    Array.from(
      { length: LOGIN_RATE_LIMIT + 7 },
      () => login({ email: "admin@example.test", password: "wrong" }, client),
    ),
  );

  const statuses = results.map((r) => r.status);

  assert.equal(
    statuses.filter((status) => status === 401).length,
    LOGIN_RATE_LIMIT,
    "exactly 50 requests must be admitted",
  );

  assert.equal(
    statuses.filter((status) => status === 429).length,
    7,
    "all excess requests must be throttled",
  );

  assert.equal(
    db.lookups - before,
    LOGIN_RATE_LIMIT,
    "only admitted requests reach the database",
  );
});

test("a blocked client does not affect a different client", async () => {
  const blocked = newClient();

  for (let i = 0; i < LOGIN_RATE_LIMIT; i += 1) {
    assert.equal(
      (await login({ email: "admin@example.test", password: "wrong" }, blocked)).status,
      401,
    );
  }

  assert.equal(
    (await login({ email: "admin@example.test", password: "wrong" }, blocked)).status,
    429,
  );

  assert.equal(
    (await login({ email: "admin@example.test", password: PASSWORD })).status,
    LOGIN_OK,
  );
});

test("KNOWN LIMITATION (Phase 2): rotating a forged cf-connecting-ip gets a fresh bucket each time", async () => {
  // Characterises today's trust boundary: the per-IP key is only as good as
  // the header. Direct origin requests can rotate it; see README "Login protection".
  const results = [];

  for (let i = 0; i < 8; i += 1) {
    results.push(
      (await login(
        { email: "admin@example.test", password: "wrong" },
        `203.0.113.${i + 1}`,
      )).status,
    );
  }

  assert.ok(results.every((status) => status === 401));
});
// ---- backend errors -----------------------------------------------------------

test("a backend failure returns a generic 500 without internal details", async () => {
  db.failNextLookup = new Error("simulated outage: host=db.internal password=hunter2");
  const res = await login({ email: "admin@example.test", password: PASSWORD });
  assert.equal(res.status, 500);
  assert.deepEqual(res.json, { success: false, code: "INTERNAL_SERVER_ERROR", message: "Internal server error" });
  assert.ok(!res.text.includes("simulated") && !res.text.includes("hunter2"));

  // The service recovers immediately; the error was not treated as a credential failure.
  assert.equal((await login({ email: "admin@example.test", password: PASSWORD })).status, LOGIN_OK);
});
