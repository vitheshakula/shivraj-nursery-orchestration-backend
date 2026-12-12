const assert = require("node:assert/strict");
const test = require("node:test");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
require("ts-node/register/transpile-only");
const { passwordPolicyViolation } = require("../src/common/security/password-policy.ts");

test("password policy accepts a strong password and rejects weak or oversized ones", () => {
  assert.equal(passwordPolicyViolation(crypto.randomBytes(12).toString("hex")), null);
  assert.equal(passwordPolicyViolation("correct horse battery"), null);
  for (const bad of ["short", "aaaaaaaaaaaaaaaa", "password1234", "x".repeat(73), "é".repeat(40), 12345678901234, null]) {
    assert.notEqual(passwordPolicyViolation(bad), null, String(bad).slice(0, 10));
  }
});

// The seed must fail loudly, and before any database access, on bad input.
function runSeed(env) {
  const result = spawnSync(process.execPath, ["-r", "ts-node/register/transpile-only", "prisma/seed.ts"], {
    cwd: path.resolve(__dirname, ".."),
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, DATABASE_URL: "postgresql://unused:unused@127.0.0.1:9/never_connected", ...env },
    encoding: "utf8",
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

test("seed: an incomplete or weak admin configuration exits non-zero without touching a database", () => {
  const weak = runSeed({ SEED_ADMIN_EMAIL: "a@example.test", SEED_ADMIN_NAME: "A", SEED_ADMIN_PASSWORD: "short" });
  assert.equal(weak.status, 1);
  assert.match(weak.output, /at least 12 characters/);
  assert.ok(!weak.output.includes("short\n") || !/SEED_ADMIN_PASSWORD=short/.test(weak.output));
  const partial = runSeed({ SEED_ADMIN_EMAIL: "a@example.test" });
  assert.equal(partial.status, 1);
  assert.match(partial.output, /must all be set/);
});

test("seed: with nothing configured it skips cleanly", () => {
  const skipped = runSeed({});
  assert.equal(skipped.status, 0);
  assert.match(skipped.output, /skipped/);
});
