// SRN-IMP-10: production configuration validation and health/readiness behaviour. No external services.
const assert = require("node:assert/strict");
const test = require("node:test");
const { ServiceUnavailableException } = require("@nestjs/common");
require("reflect-metadata");
require("ts-node/register/transpile-only");
const { productionConfigProblems, assertProductionConfig } = require("../src/common/config/production-config.ts");
const { HealthController } = require("../src/health.controller.ts");

const GOOD = {
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://app:SECRET-DB-PASSWORD@db.example.com/nursery?sslmode=require",
  JWT_SECRET: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
  CORS_ORIGINS: "https://shivrajnursery.com,https://www.shivrajnursery.com",
  CLIENT_IP_SOURCE: "cf-connecting-ip",
};

test("a valid production configuration passes, and nothing is enforced outside production", () => {
  assert.deepEqual(productionConfigProblems(GOOD), []);
  assert.deepEqual(productionConfigProblems({}), []);
  assert.deepEqual(productionConfigProblems({ NODE_ENV: "development", JWT_SECRET: "x" }), []);
});

test("each unsafe production setting is rejected by name", () => {
  const cases = [
    [{ DATABASE_URL: undefined }, /DATABASE_URL is not configured/],
    [{ DATABASE_URL: "mysql://u:p@h/db" }, /postgresql/],
    [{ DATABASE_URL: "postgresql://u:p@127.0.0.1:55432/nursery_test_main" }, /test database/],
    [{ JWT_SECRET: undefined }, /JWT_SECRET is not configured/],
    [{ JWT_SECRET: "short" }, /too weak/],
    [{ JWT_SECRET: "a".repeat(40) }, /too weak/],
    [{ CORS_ORIGINS: undefined }, /CORS_ORIGINS must list/],
    [{ CORS_ORIGINS: "*" }, /CORS_ORIGINS/],
    [{ CORS_ORIGINS: "http://shivrajnursery.com" }, /https origins/],
    [{ CORS_ORIGINS: "https://shivrajnursery.com/admin" }, /https origins/],
    [{ CORS_ORIGINS: "https://localhost" }, /localhost/],
    [{ CLIENT_IP_SOURCE: "x-forwarded-for" }, /CLIENT_IP_SOURCE/],
    [{ TRUST_PROXY_HOPS: "9" }, /TRUST_PROXY_HOPS/],
    [{ IDEMPOTENCY_REQUIRE_REQUEST_ID: "yes" }, /IDEMPOTENCY_REQUIRE_REQUEST_ID/],
  ];
  for (const [override, pattern] of cases) {
    const problems = productionConfigProblems({ ...GOOD, ...override });
    assert.ok(problems.some((p) => pattern.test(p)), `${JSON.stringify(override)} -> ${problems.join("|")}`);
  }
});

test("problems never contain secret values", () => {
  const env = { ...GOOD, JWT_SECRET: "weak-SECRETVALUE", DATABASE_URL: "mysql://user:SECRET-DB-PASSWORD@h/db" };
  const text = productionConfigProblems(env).join("\n");
  assert.ok(text.length > 0);
  for (const secret of ["SECRETVALUE", "SECRET-DB-PASSWORD", "user:"]) assert.ok(!text.includes(secret), secret);
  assert.throws(() => assertProductionConfig(env), (e) => /Invalid production configuration/.test(e.message) && !e.message.includes("SECRETVALUE"));
});

test("liveness never touches the database; readiness reflects it without leaking why", async () => {
  let touched = 0;
  const ok = new HealthController({ $queryRaw: async () => { touched += 1; return [{ "?column?": 1 }]; } });
  assert.deepEqual(ok.getHealth(), { status: "ok" });
  assert.equal(touched, 0);
  assert.deepEqual(await ok.getReadiness(), { status: "ready" });
  assert.equal(touched, 1);

  const failing = new HealthController({ $queryRaw: async () => { throw new Error("connect ECONNREFUSED postgresql://u:SECRET-DB-PASSWORD@10.0.0.5:5432"); } });
  await assert.rejects(failing.getReadiness(), (e) => {
    assert.ok(e instanceof ServiceUnavailableException);
    const body = JSON.stringify(e.getResponse());
    assert.ok(!/SECRET|10\.0\.0\.5|ECONNREFUSED/.test(body), body);
    return true;
  });
  assert.deepEqual(failing.getHealth(), { status: "ok" }, "liveness is unaffected by a database outage");
});

test("a hanging database is cut off by the readiness deadline", async () => {
  const hung = new HealthController({ $queryRaw: () => new Promise(() => {}) });
  const started = Date.now();
  await assert.rejects(hung.getReadiness(), ServiceUnavailableException);
  const took = Date.now() - started;
  assert.ok(took >= 1500 && took < 4000, `took ${took}ms`);
});

test("a real Prisma client with an unreachable database reports not ready", async () => {
  const { PrismaService } = require("../src/config/prisma.service.ts");
  const prisma = new PrismaService({ datasources: { db: { url: "postgresql://u:p@127.0.0.1:9/none?connect_timeout=1" } } });
  try {
    await assert.rejects(new HealthController(prisma).getReadiness(), ServiceUnavailableException);
  } finally {
    await prisma.$disconnect();
  }
});
