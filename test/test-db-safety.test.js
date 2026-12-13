// Safety rules of the real-database harness. Pure logic: no database, no Docker.
const assert = require("node:assert/strict");
const test = require("node:test");
const crypto = require("node:crypto");
const {
  parseTestDatabaseUrl,
  validateProvisioningEnv,
  verifyContainerInspect,
  selectedMajor,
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
// The default-environment helper ignores any TEST_DB_PG_MAJOR in the shell, so it always asserts the 17 default.
const verify = (value) => verifyContainerInspect(value, { containerId: CONTAINER_ID, token: TOKEN }, {});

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
  assert.throws(() => verify(wrongImage), /PostgreSQL 17/); // the default environment still requires 17
});

const PG18 = { TEST_DB_PG_MAJOR: "18" };
const withImage = (image) => {
  const value = inspect();
  value.Config.Image = image;
  return value;
};
const verifyWith = (value, env) => verifyContainerInspect(value, { containerId: CONTAINER_ID, token: TOKEN }, env);

test("PostgreSQL 17 is the default and needs no selection", () => {
  assert.equal(selectedMajor({}), 17);
  assert.equal(selectedMajor({ TEST_DB_PG_MAJOR: "" }), 17);
  assert.equal(selectedMajor({ TEST_DB_PG_MAJOR: "17" }), 17);
  assert.doesNotThrow(() => verifyWith(withImage("postgres:17.12-alpine"), {}));
  assert.doesNotThrow(() => verifyWith(withImage("postgres:17-alpine"), {}));
});

test("PostgreSQL 18 must be selected explicitly and then accepts only an 18 image", () => {
  assert.equal(selectedMajor(PG18), 18);
  assert.doesNotThrow(() => verifyWith(withImage("postgres:18.7-alpine"), PG18));
  assert.throws(() => verifyWith(withImage("postgres:18.7-alpine"), {}), /PostgreSQL 17/, "no silent switch to 18");
});

test("an image of the other major is rejected in both directions", () => {
  assert.throws(() => verifyWith(withImage("postgres:17.12-alpine"), PG18), /PostgreSQL 18/);
  assert.throws(() => verifyWith(withImage("postgres:18-alpine"), { TEST_DB_PG_MAJOR: "17" }), /PostgreSQL 17/);
});

test("unsupported majors and malformed selections fail closed", () => {
  for (const bad of ["16", "19", "180", "1", "x", "17.1", " 17", "018", "17;"]) {
    assert.throws(() => selectedMajor({ TEST_DB_PG_MAJOR: bad }), (error) => error instanceof TestDbSafetyError && /TEST_DB_PG_MAJOR/.test(error.message), bad);
    assert.throws(() => verifyWith(inspect(), { TEST_DB_PG_MAJOR: bad }), TestDbSafetyError, bad);
  }
});

test("image tags stay strictly validated", () => {
  for (const image of ["postgres:18", "postgres:18.7", "postgres:180-alpine", "postgres:18.7-alpine-extra", "postgres:18.7-bookworm", "evil/postgres:18.7-alpine", "postgres:18.7-alpine@sha256:x", "postgres:latest"]) {
    assert.throws(() => verifyWith(withImage(image), PG18), /PostgreSQL 18/, image);
  }
});

test("container identity is still enforced when PostgreSQL 18 is selected", () => {
  const good = () => withImage("postgres:18.7-alpine");
  assert.throws(() => verifyWith({ ...good(), Id: "c".repeat(64) }, PG18), /id does not match/);
  assert.throws(() => verifyWith({ ...good(), Name: "/nursery-test-pg-18" }, PG18), /name does not match/);
  const noLabel = good();
  delete noLabel.Config.Labels["nursery.shivraj.test-db"];
  assert.throws(() => verifyWith(noLabel, PG18), /ownership label/);
  const badToken = good();
  badToken.Config.Labels["nursery.shivraj.test-db.token-sha256"] = "0".repeat(64);
  assert.throws(() => verifyWith(badToken, PG18), /token label/);
  const wrongPort = good();
  wrongPort.HostConfig.PortBindings["5432/tcp"][0].HostPort = "55433";
  assert.throws(() => verifyWith(wrongPort, PG18), /port binding/);
  const exposed = good();
  exposed.HostConfig.PortBindings["5432/tcp"][0].HostIp = "0.0.0.0";
  assert.throws(() => verifyWith(exposed, PG18), /port binding/);
  assert.throws(() => verifyWith(Object.assign(good(), { State: { Running: false } }), PG18), /not running/);
});

test("a missing or wrong marker token cannot be a valid provisioning", () => {
  assert.throws(() => validateProvisioningEnv({ TEST_DB_CONTAINER_ID: CONTAINER_ID }), /TEST_DB_TOKEN/);
  assert.throws(() => validateProvisioningEnv({ TEST_DB_TOKEN: "z".repeat(64), TEST_DB_CONTAINER_ID: CONTAINER_ID }), /TEST_DB_TOKEN/);
});

test("production-shaped destinations are rejected as test databases", () => {
  for (const url of [
    "postgresql://neondb_owner:pw@ep-example-123456.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
    "postgresql://neondb_owner:pw@ep-example-123456-pooler.ap-southeast-1.aws.neon.tech/neondb",
    "postgresql://nursery_test_user:pw@ep-example-123456.ap-southeast-1.aws.neon.tech:5432/nursery_test_main",
    "postgresql://nursery_test_user:pw@127.0.0.1:5432/nursery_test_main",
    "postgresql://nursery_test_user:pw@127.0.0.1:55432/neondb",
  ]) {
    assert.throws(() => parseTestDatabaseUrl(url), TestDbSafetyError, url.replace(/:[^:@/]*@/, ":***@"));
  }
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
