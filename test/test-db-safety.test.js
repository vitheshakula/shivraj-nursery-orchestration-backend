// Safety rules of the real-database harness. Pure logic: no database, no Docker.
const assert = require("node:assert/strict");
const test = require("node:test");
const crypto = require("node:crypto");
const {
  parseTestDatabaseUrl,
  validateProvisioningEnv,
  verifyContainerInspect,
  isolatedEnv,
  redact,
  skipReason,
  TestDbSafetyError,
} = require("../test-support/test-db.js");

const GOOD = "postgresql://nursery_test_user:s3cretpw@127.0.0.1:55432/nursery_test_main";
const TOKEN = "a".repeat(64);
const CONTAINER_ID = "b".repeat(64);

const rejects = (url, pattern) =>
  assert.throws(() => parseTestDatabaseUrl(url), (error) => error instanceof TestDbSafetyError && pattern.test(error.message));

test("the exact approved URL is accepted", () => {
  const parsed = parseTestDatabaseUrl(GOOD);
  assert.equal(parsed.database, "nursery_test_main");
  assert.equal(parsed.user, "nursery_test_user");
});

test("a missing or empty URL is rejected", () => {
  rejects(undefined, /required/);
  rejects("", /required/);
  rejects("not a url", /valid URL/);
});

test("only the exact IPv4 loopback host is accepted", () => {
  for (const host of ["localhost", "127.0.0.2", "0.0.0.0", "[::1]", "db.example.com", "127.0.0.1.evil.test"]) {
    rejects(GOOD.replace("127.0.0.1", host), /host must be/);
  }
});

test("only the published test port is accepted", () => {
  for (const port of ["5432", "55433", "5433"]) rejects(GOOD.replace(":55432", `:${port}`), /port must be/);
  rejects(GOOD.replace(":55432", ""), /port must be/);
});

test("only the dedicated test user is accepted", () => {
  rejects(GOOD.replace("nursery_test_user", "postgres"), /user is not/);
  rejects(GOOD.replace("nursery_test_user:s3cretpw", "nursery_test_user"), /password is required/);
});

test("database names must match nursery_test_*", () => {
  for (const name of ["postgres", "nursery", "nursery_prod", "nursery_test_", "Nursery_test_x", "nursery_test_x-y", "nursery_test_x/y"]) {
    rejects(GOOD.replace("nursery_test_main", name), /database name/);
  }
});

test("URL options that could redirect the connection are rejected", () => {
  for (const query of ["host=db.example.com", "options=-c%20search_path%3Dx", "sslmode=require", "schema=public", "connect_timeout=1", "application_name=x"]) {
    rejects(`${GOOD}?${query}`, /not allowed/);
  }
  rejects(`${GOOD}?connection_limit=abc`, /connection_limit/);
  rejects(`${GOOD}?connection_limit=2&connection_limit=3`, /repeated/);
  rejects(`${GOOD}#x`, /fragment/);
  assert.doesNotThrow(() => parseTestDatabaseUrl(`${GOOD}?connection_limit=5`));
});

test("other protocols are rejected", () => {
  rejects(GOOD.replace("postgresql:", "postgres:"), /protocol/);
  rejects(GOOD.replace("postgresql:", "mysql:"), /protocol/);
});

test("error messages never contain the URL or password", () => {
  try {
    parseTestDatabaseUrl(GOOD.replace("127.0.0.1", "db.example.com"));
    assert.fail("should have thrown");
  } catch (error) {
    assert.ok(!error.message.includes("s3cretpw"));
    assert.ok(!error.message.includes("db.example.com"));
  }
});

test("provisioning information is mandatory and well-formed", () => {
  assert.deepEqual(validateProvisioningEnv({ TEST_DB_TOKEN: TOKEN, TEST_DB_CONTAINER_ID: CONTAINER_ID }), { token: TOKEN, containerId: CONTAINER_ID });
  assert.throws(() => validateProvisioningEnv({ TEST_DB_CONTAINER_ID: CONTAINER_ID }), /TEST_DB_TOKEN/);
  assert.throws(() => validateProvisioningEnv({ TEST_DB_TOKEN: TOKEN }), /TEST_DB_CONTAINER_ID/);
  assert.throws(() => validateProvisioningEnv({ TEST_DB_TOKEN: "short", TEST_DB_CONTAINER_ID: CONTAINER_ID }), /TEST_DB_TOKEN/);
  assert.throws(() => validateProvisioningEnv({ TEST_DB_TOKEN: TOKEN, TEST_DB_CONTAINER_ID: "xyz" }), /TEST_DB_CONTAINER_ID/);
});

const inspect = (overrides = {}) => {
  const base = {
    Id: CONTAINER_ID,
    Name: "/nursery-test-pg",
    State: { Running: true },
    Config: {
      Image: "postgres:17.12-alpine",
      Labels: {
        "nursery.shivraj.test-db": "owner",
        "nursery.shivraj.test-db.token-sha256": crypto.createHash("sha256").update(TOKEN).digest("hex"),
      },
    },
    HostConfig: { PortBindings: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "55432" }] } },
  };
  return structuredClone(Object.assign(base, overrides));
};
const verify = (value) => verifyContainerInspect(value, { containerId: CONTAINER_ID, token: TOKEN });

test("the project's own container passes identity verification", () => {
  assert.doesNotThrow(() => verify(inspect()));
});

test("a container with the wrong id, name, label, token, port, state or image is rejected", () => {
  assert.throws(() => verify(inspect({ Id: "c".repeat(64) })), /id does not match/);
  assert.throws(() => verify(inspect({ Name: "/other" })), /name does not match/);
  assert.throws(() => verify(inspect({ State: { Running: false } })), /not running/);
  const noLabel = inspect();
  delete noLabel.Config.Labels["nursery.shivraj.test-db"];
  assert.throws(() => verify(noLabel), /ownership label/);
  const badToken = inspect();
  badToken.Config.Labels["nursery.shivraj.test-db.token-sha256"] = "0".repeat(64);
  assert.throws(() => verify(badToken), /token label/);
  const exposed = inspect();
  exposed.HostConfig.PortBindings["5432/tcp"][0].HostIp = "0.0.0.0";
  assert.throws(() => verify(exposed), /port binding/);
  const wrongImage = inspect();
  wrongImage.Config.Image = "postgres:18-alpine";
  assert.throws(() => verify(wrongImage), /PostgreSQL 17/);
});

test("the harness never falls back to DATABASE_URL", () => {
  assert.match(skipReason({ DATABASE_URL: GOOD }), /TEST_DATABASE_URL/);
  assert.equal(skipReason({ TEST_DATABASE_URL: GOOD }), false);
});

test("subprocess environment carries the test URL and none of the application's configuration", () => {
  const env = isolatedEnv(GOOD, {
    PATH: "p",
    JWT_SECRET: "prod-secret",
    DATABASE_URL: "postgresql://prod.example/db",
    MEDIA_R2_SECRET_ACCESS_KEY: "r2",
    SEED_ADMIN_PASSWORD: "seed",
  });
  assert.equal(env.DATABASE_URL, GOOD);
  assert.equal(env.PATH, "p");
  for (const key of ["JWT_SECRET", "MEDIA_R2_SECRET_ACCESS_KEY", "SEED_ADMIN_PASSWORD"]) assert.equal(env[key], undefined);
});

test("secrets are redacted from subprocess output", () => {
  assert.equal(redact("pw=s3cretpw token=abc123", ["s3cretpw", "abc123"]), "pw=[redacted] token=[redacted]");
});
