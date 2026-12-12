// SRN-IMP-10: every deployment refusal, tested without version control, Prisma, Wrangler or any network.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { spawnSync } = require("node:child_process");

const load = () => import("../scripts/deploy-guard.mjs");
const GOOD = () => ({
  command: "release",
  flags: { confirm: "production:shivraj-nursery-api" },
  secrets: { DATABASE_URL: "postgresql://app:HUSH-PASSWORD@ep-example.neon.tech/nursery?sslmode=require" },
  gitPorcelain: "",
  workerName: "shivraj-nursery-api",
  route: "api.shivrajnursery.com",
});

test("a clean tree, the right worker, a remote database and an explicit confirmation pass", async () => {
  const { evaluateGuards } = await load();
  assert.deepEqual(evaluateGuards(GOOD()), []);
});

test("a dirty or unreadable working tree blocks every command", async () => {
  const { evaluateGuards } = await load();
  for (const command of ["check", "migrate", "release"]) {
    const base = { ...GOOD(), command, flags: { confirm: "production:shivraj-nursery-api", "confirm-migrate": "ep-example.neon.tech" } };
    assert.ok(evaluateGuards({ ...base, gitPorcelain: " M src/main.ts\n" }).some((p) => /uncommitted/.test(p)), command);
    assert.ok(evaluateGuards({ ...base, gitPorcelain: "?? stray.txt\n" }).some((p) => /uncommitted/.test(p)), command);
    assert.ok(evaluateGuards({ ...base, gitPorcelain: null }).some((p) => /repository status/.test(p)), command);
  }
});

test("production actions need the exact confirmation; check does not", async () => {
  const { evaluateGuards } = await load();
  assert.deepEqual(evaluateGuards({ ...GOOD(), command: "check", flags: {} }), []);
  for (const flags of [{}, { confirm: "yes" }, { confirm: "production:other" }]) {
    assert.ok(evaluateGuards({ ...GOOD(), flags }).some((p) => /--confirm/.test(p)), JSON.stringify(flags));
  }
});

test("migrating additionally requires the database host to be typed, and release never migrates", async () => {
  const { evaluateGuards } = await load();
  const migrate = { ...GOOD(), command: "migrate" };
  assert.ok(evaluateGuards(migrate).some((p) => /--confirm-migrate/.test(p)));
  assert.ok(evaluateGuards({ ...migrate, flags: { ...migrate.flags, "confirm-migrate": "wrong.example.com" } }).some((p) => /--confirm-migrate/.test(p)));
  assert.deepEqual(evaluateGuards({ ...migrate, flags: { ...migrate.flags, "confirm-migrate": "ep-example.neon.tech" } }), []);
  const src = fs.readFileSync(path.join(__dirname, "../scripts/deploy.mjs"), "utf8");
  const releaseBranch = src.slice(src.indexOf("} else {"));
  assert.ok(!/"migrate", "deploy"/.test(releaseBranch), "the release path must not run migrate deploy");
  assert.ok(/"migrate", "status"/.test(releaseBranch), "the release path must verify migrations are applied");
});

test("a database that is not production is refused", async () => {
  const { evaluateGuards } = await load();
  for (const url of [undefined, "not a url", "mysql://u:p@h/db", "postgresql://u:p@localhost:5432/n", "postgresql://u:p@127.0.0.1:55432/nursery_test_main", "postgresql://u:p@db.example.com/nursery_test_x"]) {
    const secrets = url === undefined ? {} : { DATABASE_URL: url };
    assert.ok(evaluateGuards({ ...GOOD(), secrets }).length > 0, String(url));
  }
});

test("the wrong worker or route, or a weak JWT secret, is refused", async () => {
  const { evaluateGuards } = await load();
  assert.ok(evaluateGuards({ ...GOOD(), workerName: "something-else" }).some((p) => /production Worker/.test(p)));
  assert.ok(evaluateGuards({ ...GOOD(), route: "staging.example.com" }).some((p) => /production Worker/.test(p)));
  const weak = { ...GOOD(), secrets: { ...GOOD().secrets, JWT_SECRET: "tooshort" } };
  assert.ok(evaluateGuards(weak).some((p) => /JWT_SECRET/.test(p)));
});

test("refusal messages never contain secret values", async () => {
  const { evaluateGuards } = await load();
  const input = { ...GOOD(), gitPorcelain: " M x", flags: {}, secrets: { DATABASE_URL: "postgresql://app:HUSH-PASSWORD@localhost/n", JWT_SECRET: "WEAK-VALUE" } };
  const text = evaluateGuards(input).join("\n");
  assert.ok(text.length > 0);
  for (const secret of ["HUSH-PASSWORD", "WEAK-VALUE", "app:"]) assert.ok(!text.includes(secret), secret);
});

test("argument parsing rejects unknown commands and flags", async () => {
  const { parseArgs } = await load();
  assert.ok(parseArgs([]).problems.length > 0);
  assert.ok(parseArgs(["deploy"]).problems.length > 0);
  assert.ok(parseArgs(["release", "--force"]).problems.length > 0);
  assert.deepEqual(parseArgs(["release", "--confirm=production:x"]).flags, { confirm: "production:x" });
});

test("the real script refuses before doing anything external when its guards fail", () => {
  // No production secrets are read by this test: the secrets file may or may not exist on this machine, and
  // without --confirm the run must stop at the guards either way.
  const run = spawnSync(process.execPath, ["scripts/deploy.mjs", "release"], {
    cwd: path.join(__dirname, ".."),
    encoding: "utf8",
    timeout: 30000,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Refusing to continue/);
  assert.match(run.stderr, /--confirm/);
  assert.ok(!/postgresql:\/\//.test(run.stderr + run.stdout));
});

test("a failing step stops everything after it, and the release order ends with the deploy", () => {
  const source = fs.readFileSync(path.join(__dirname, "../scripts/deploy.mjs"), "utf8");
  assert.match(source, /if \(result\.error \|\| result\.status !== 0\) \{[\s\S]*?process\.exit\(result\.status \|\| 1\);/, "run() exits non-zero on any failure");
  assert.ok(!/spawnSync\("npx"|spawnSync\("npm"/.test(source), "no step bypasses run()");
  const release = source.slice(source.indexOf("} else {\n  run(\"build\""));
  const order = ["build", "worker typecheck", "default tests", "migrations are applied", "wrangler deploy"].map((label) => release.indexOf(`run("${label}"`));
  assert.ok(order.every((index, i) => index > -1 && (i === 0 || index > order[i - 1])), `order: ${order}`);
  // The default suite skips the real-PostgreSQL tests; the release command must not claim otherwise.
  assert.ok(!/test:db/.test(source), "release does not run the database suite: that guarantee comes from CI on the same commit");
});
