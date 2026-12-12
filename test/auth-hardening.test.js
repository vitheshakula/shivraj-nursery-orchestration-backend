const assert = require("node:assert/strict");
const test = require("node:test");
require("reflect-metadata");
require("ts-node/register/transpile-only");

const bcrypt = require("bcrypt");
const { UnauthorizedException } = require("@nestjs/common");

// Count bcrypt work done by the service (installed before the service loads).
const hashCalls = [];
const compareCalls = [];
{
  const realHash = bcrypt.hash;
  const realCompare = bcrypt.compare;
  bcrypt.hash = (...args) => { hashCalls.push(args); return realHash(...args); };
  bcrypt.compare = (...args) => { compareCalls.push(args); return realCompare(...args); };
}

const { AuthController } = require("../src/modules/auth/auth.controller.ts");
const { AuthService } = require("../src/modules/auth/auth.service.ts");
const {
  BCRYPT_ROUNDS,
  createDummyPasswordHash,
  normalizeLoginEmail,
} = require("../src/modules/auth/password-hashing.ts");

const PASSWORD = "correct horse battery staple";
const STORED_HASH = bcrypt.hashSync(PASSWORD, 10);
const activeUser = {
  id: "u1", name: "Owner", email: "admin@example.com", password: STORED_HASH,
  role: "ADMIN", status: "ACTIVE",
};

let DUMMY_HASH;
test.before(async () => {
  DUMMY_HASH = await createDummyPasswordHash();
});

function makeService(user, { findUnique } = {}) {
  const calls = { lookups: [], updates: [] };
  const prisma = {
    user: {
      findUnique: findUnique ?? (async ({ where }) => {
        calls.lookups.push(where);
        return user && user.email === where.email ? user : null;
      }),
      update: async ({ data }) => { calls.updates.push(data); return { ...user, ...data }; },
    },
  };
  const jwt = { signAsync: async () => "signed-token" };
  return { service: new AuthService(prisma, jwt, DUMMY_HASH), calls };
}

async function rejection(promise) {
  try { await promise; } catch (error) { return error; }
  assert.fail("expected the login to be rejected");
}

// ---- email normalisation ----------------------------------------------------

test("login email normalisation lowercases ASCII letters only", () => {
  assert.equal(normalizeLoginEmail("Admin@ShivrajNursery.COM"), "admin@shivrajnursery.com");
  assert.equal(normalizeLoginEmail("admin@shivrajnursery.com"), "admin@shivrajnursery.com");
  // No Unicode case mapping or normalisation: these must not fold into ASCII.
  assert.equal(normalizeLoginEmail("Key@example.com"), "Key@example.com"); // Kelvin sign
  assert.equal(normalizeLoginEmail("ａdmin@example.com"), "ａdmin@example.com"); // full-width a
  assert.equal(normalizeLoginEmail("ÄDMIN@example.com"), "Ädmin@example.com"); // Ä kept
});

// ---- dummy hash ---------------------------------------------------------------

test("dummy hash uses the configured bcrypt cost and matches no real password", async () => {
  assert.equal(BCRYPT_ROUNDS, 10);
  assert.match(DUMMY_HASH, /^\$2[aby]\$10\$/);
  assert.equal(await bcrypt.compare(PASSWORD, DUMMY_HASH), false);
});

test("dummy hash initialisation failure is reported clearly", async () => {
  const error = await rejection(createDummyPasswordHash(async () => { throw new Error("thread pool unavailable"); }));
  assert.match(error.message, /Login timing protection could not be initialised/);
  assert.match(error.message, /thread pool unavailable/);
});

// ---- AuthService --------------------------------------------------------------

test("valid login succeeds and returns only safe user fields", async () => {
  const { service, calls } = makeService(activeUser);
  const result = await service.login({ email: "admin@example.com", password: PASSWORD });
  assert.equal(result.accessToken, "signed-token");
  assert.deepEqual(result.user, { id: "u1", name: "Owner", email: "admin@example.com", role: "ADMIN" });
  assert.equal(calls.updates.length, 1);
  assert.ok(calls.updates[0].lastLoginAt instanceof Date);
});

test("mixed-case email finds the lowercase stored account", async () => {
  const { service, calls } = makeService(activeUser);
  const result = await service.login({ email: "Admin@Example.COM", password: PASSWORD });
  assert.equal(result.user.id, "u1");
  assert.deepEqual(calls.lookups, [{ email: "admin@example.com" }]);
});

test("wrong password, unknown account and inactive account give one identical 401", async () => {
  const errors = [
    await rejection(makeService(activeUser).service.login({ email: "admin@example.com", password: "nope" })),
    await rejection(makeService(null).service.login({ email: "ghost@example.com", password: PASSWORD })),
    await rejection(makeService({ ...activeUser, status: "DISABLED" }).service.login({ email: "admin@example.com", password: PASSWORD })),
  ];
  for (const error of errors) {
    assert.ok(error instanceof UnauthorizedException);
    assert.equal(error.getStatus(), 401);
    assert.equal(error.message, "Invalid email or password");
  }
});

test("every path performs exactly one bcrypt compare and no per-request hashing", async () => {
  const cases = [
    { name: "valid", user: activeUser, password: PASSWORD, ok: true, hash: STORED_HASH },
    { name: "wrong", user: activeUser, password: "nope", ok: false, hash: STORED_HASH },
    { name: "inactive", user: { ...activeUser, status: "DISABLED" }, password: PASSWORD, ok: false, hash: STORED_HASH },
    { name: "unknown", user: null, password: PASSWORD, ok: false, hash: null },
  ];
  const hashesBefore = hashCalls.length;
  for (const c of cases) {
    const { service, calls } = makeService(c.user);
    compareCalls.length = 0;
    const attempt = service.login({ email: "admin@example.com", password: c.password });
    if (c.ok) await attempt; else await rejection(attempt);
    assert.equal(compareCalls.length, 1, `${c.name}: compare calls`);
    assert.equal(compareCalls[0][1], c.hash ?? DUMMY_HASH, `${c.name}: compared hash`);
    assert.equal(calls.updates.length, c.ok ? 1 : 0, `${c.name}: last-login update`);
  }
  assert.equal(hashCalls.length, hashesBefore, "no bcrypt.hash during logins");
});

test("database errors propagate as errors, not as invalid credentials", async () => {
  const outage = new Error("connection refused");
  const { service } = makeService(activeUser, { findUnique: async () => { throw outage; } });
  compareCalls.length = 0;
  const error = await rejection(service.login({ email: "admin@example.com", password: PASSWORD }));
  assert.equal(error, outage);
  assert.ok(!(error instanceof UnauthorizedException));
  assert.equal(compareCalls.length, 0);
});
test("the per-IP login limit is 20 per 60s", () => {
  const handler = AuthController.prototype.login;

  assert.equal(Reflect.getMetadata("THROTTLER:LIMITdefault", handler), 20);
  assert.equal(Reflect.getMetadata("THROTTLER:TTLdefault", handler), 60_000);
  assert.equal(Reflect.getMetadata("loginAccountThrottle", handler), true);
});
