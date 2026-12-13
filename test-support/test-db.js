"use strict";
// Fail-closed harness for tests that need a real PostgreSQL.
//
// The only database it will ever touch is the disposable container created by
// scripts/test-db/up.ps1. Localhost alone is not trusted: the URL must match
// exactly, the Docker container must carry this project's ownership label and
// token hash, and the database must hold the provisioning marker with the
// matching token. DATABASE_URL and .env files are never read for the choice.
//
// PostgreSQL major: 17 by default. 18 only when the session explicitly selects it through TEST_DB_PG_MAJOR
// (scripts/test-db/up.* set it from the image tag). The container image and the live server version must both
// match the selected major; any other value fails closed.
//
// CLI (used by `npm run test:db:migrate`): node test-support/test-db.js migrate

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

const EXPECTED = Object.freeze({
  protocol: "postgresql:",
  host: "127.0.0.1",
  publishedPort: "55432", // host side of -p 127.0.0.1:55432:5432
  serverPort: 5432, // what the server itself reports
  user: "nursery_test_user",
  databasePattern: /^nursery_test_[a-z0-9_]+$/,
  container: "nursery-test-pg",
  labelKey: "nursery.shivraj.test-db",
  labelValue: "owner",
  hashLabelKey: "nursery.shivraj.test-db.token-sha256",
  supportedMajors: Object.freeze([17, 18]),
  defaultMajor: 17,
  allowedParams: Object.freeze(["connection_limit"]),
});

const FILE_LOCK_KEY = 7406021; // serialises DB test files across processes
const HEX64 = /^[0-9a-f]{64}$/;

class TestDbSafetyError extends Error {
  constructor(reason) {
    super(`unsafe test database: ${reason}`);
    this.name = "TestDbSafetyError";
  }
}

/** PostgreSQL major the disposable container must run: 17 unless explicitly set to another supported major. */
function selectedMajor(env = process.env) {
  const raw = env.TEST_DB_PG_MAJOR;
  if (raw === undefined || raw === "") return EXPECTED.defaultMajor;
  const major = /^\d{2}$/.test(raw) ? Number(raw) : NaN;
  if (!EXPECTED.supportedMajors.includes(major)) {
    throw new TestDbSafetyError(`TEST_DB_PG_MAJOR must be one of ${EXPECTED.supportedMajors.join(", ")}`);
  }
  return major;
}

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

/** Pure validation of TEST_DATABASE_URL. Messages never contain the URL. */
function parseTestDatabaseUrl(raw) {
  if (typeof raw !== "string" || raw.trim() === "") throw new TestDbSafetyError("TEST_DATABASE_URL is required");
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new TestDbSafetyError("TEST_DATABASE_URL is not a valid URL");
  }
  if (url.protocol !== EXPECTED.protocol) throw new TestDbSafetyError("protocol must be postgresql://");
  if (url.hostname !== EXPECTED.host) throw new TestDbSafetyError(`host must be exactly ${EXPECTED.host}`);
  if (url.port !== EXPECTED.publishedPort) throw new TestDbSafetyError(`port must be exactly ${EXPECTED.publishedPort}`);
  if (url.username !== EXPECTED.user) throw new TestDbSafetyError("user is not the dedicated test user");
  if (!url.password) throw new TestDbSafetyError("password is required");
  if (url.hash) throw new TestDbSafetyError("URL fragments are not allowed");
  const database = url.pathname.slice(1);
  if (!EXPECTED.databasePattern.test(database)) throw new TestDbSafetyError("database name must match nursery_test_*");

  const seen = new Set();
  for (const [key, value] of url.searchParams) {
    if (!EXPECTED.allowedParams.includes(key)) throw new TestDbSafetyError(`URL parameter "${key}" is not allowed`);
    if (seen.has(key)) throw new TestDbSafetyError(`URL parameter "${key}" is repeated`);
    seen.add(key);
    if (key === "connection_limit" && !/^\d{1,2}$/.test(value)) throw new TestDbSafetyError("connection_limit must be a small integer");
  }
  return { url: raw, database, user: url.username, password: decodeURIComponent(url.password) };
}

/** Provisioning evidence that only scripts/test-db/up.ps1 produces. */
function validateProvisioningEnv(env) {
  if (!HEX64.test(env.TEST_DB_TOKEN ?? "")) throw new TestDbSafetyError("TEST_DB_TOKEN is missing or malformed");
  if (!HEX64.test(env.TEST_DB_CONTAINER_ID ?? "")) throw new TestDbSafetyError("TEST_DB_CONTAINER_ID is missing or malformed");
  return { token: env.TEST_DB_TOKEN, containerId: env.TEST_DB_CONTAINER_ID };
}

/** Pure check of `docker inspect` output against this project's container. */
function verifyContainerInspect(inspect, { containerId, token }, env = process.env) {
  const major = selectedMajor(env);
  const labels = inspect?.Config?.Labels ?? {};
  const binding = inspect?.HostConfig?.PortBindings?.["5432/tcp"];
  if (inspect?.Id !== containerId) throw new TestDbSafetyError("container id does not match");
  if (inspect.Name !== `/${EXPECTED.container}`) throw new TestDbSafetyError("container name does not match");
  if (inspect.State?.Running !== true) throw new TestDbSafetyError("container is not running");
  if (labels[EXPECTED.labelKey] !== EXPECTED.labelValue) throw new TestDbSafetyError("container lacks the project ownership label");
  if (labels[EXPECTED.hashLabelKey] !== sha256(token)) throw new TestDbSafetyError("container token label does not match");
  if (!Array.isArray(binding) || binding.length !== 1 || binding[0].HostIp !== EXPECTED.host || binding[0].HostPort !== EXPECTED.publishedPort) {
    throw new TestDbSafetyError("container port binding is not 127.0.0.1:55432");
  }
  const image = String(inspect.Config?.Image ?? "");
  if (!new RegExp(`^postgres:${major}(\\.\\d+)?-alpine$`).test(image)) {
    throw new TestDbSafetyError(`container image is not PostgreSQL ${major} (alpine)`);
  }
}

function verifyContainer(provisioning) {
  let output;
  try {
    output = execFileSync("docker", ["inspect", provisioning.containerId], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    throw new TestDbSafetyError("docker could not inspect the test container");
  }
  verifyContainerInspect(JSON.parse(output)[0], provisioning);
}

/** Environment for subprocesses: the approved test URL and nothing from the app's own config. */
function isolatedEnv(url, parent = process.env) {
  const keep = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "windir", "TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "COMSPEC", "PATHEXT"];
  const env = {};
  for (const key of keep) if (parent[key] !== undefined) env[key] = parent[key];
  return { ...env, DATABASE_URL: url, NODE_ENV: "test", CHECKPOINT_DISABLE: "1", PRISMA_HIDE_UPDATE_MESSAGE: "1" };
}

function redact(text, secrets) {
  let out = String(text);
  for (const secret of secrets.filter(Boolean)) out = out.split(secret).join("[redacted]");
  return out;
}

/** Mapped table names of the project's own Prisma models; the only tables cleanup may touch. */
function modelTables() {
  const { Prisma } = require("@prisma/client");
  return Prisma.dmmf.datamodel.models.map((m) => m.dbName ?? m.name);
}

const SAFE_IDENTIFIER = /^[A-Za-z0-9_]+$/;

function createPrismaService(url) {
  require("reflect-metadata");
  require("ts-node/register/transpile-only");
  const { PrismaService } = require("../src/config/prisma.service.ts");
  return new PrismaService({ datasources: { db: { url } } });
}

async function verifyDatabaseIdentity(prisma, parsed, provisioning, env = process.env) {
  const major = selectedMajor(env);
  const [row] = await prisma.$queryRaw`SELECT current_database() AS db, current_user AS usr, inet_server_port() AS port, current_setting('server_version_num')::int AS ver`;
  if (row.db !== parsed.database) throw new TestDbSafetyError("connected database name differs from the URL");
  if (row.usr !== EXPECTED.user) throw new TestDbSafetyError("connected user differs from the expected test user");
  if (Number(row.port) !== EXPECTED.serverPort) throw new TestDbSafetyError("server is not listening on the container's port 5432");
  if (Math.floor(Number(row.ver) / 10000) !== major) throw new TestDbSafetyError(`server is not PostgreSQL ${major}`);
  let marker;
  try {
    marker = await prisma.$queryRaw`SELECT token FROM test_harness.provision`;
  } catch {
    throw new TestDbSafetyError("provisioning marker is missing");
  }
  if (marker.length !== 1 || marker[0].token !== provisioning.token) throw new TestDbSafetyError("provisioning marker does not match");
}

async function publicTables(prisma) {
  const rows = await prisma.$queryRaw`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`;
  return rows.map((r) => r.table_name);
}

async function nonEmptyTables(prisma, tables) {
  const filled = [];
  for (const table of tables) {
    if (!SAFE_IDENTIFIER.test(table)) throw new TestDbSafetyError("unexpected table name");
    const [row] = await prisma.$queryRawUnsafe(`SELECT EXISTS (SELECT 1 FROM "public"."${table}") AS filled`);
    if (row.filled) filled.push(table);
  }
  return filled;
}

/** Everything that must hold before the first connection is used for anything. */
async function establishSafeTarget() {
  const parsed = parseTestDatabaseUrl(process.env.TEST_DATABASE_URL);
  const provisioning = validateProvisioningEnv(process.env);
  verifyContainer(provisioning);
  process.env.DATABASE_URL = parsed.url; // isolated execution context only
  return { parsed, provisioning };
}

/** Returns a string to pass to node:test `skip`, or false when the harness is opted in. */
function skipReason(env = process.env) {
  return env.TEST_DATABASE_URL
    ? false
    : "set TEST_DATABASE_URL via scripts/test-db/up.ps1 (or run scripts/test-db/run.ps1)";
}

async function openTestDatabase() {
  const { parsed, provisioning } = await establishSafeTarget();
  const clients = [];
  const createPrisma = () => {
    const client = createPrismaService(parsed.url);
    clients.push(client);
    return client;
  };
  const prisma = createPrisma();
  await prisma.$connect();
  await verifyDatabaseIdentity(prisma, parsed, provisioning);

  // Serialise DB test files: only one file at a time may use the shared database.
  let releaseLock;
  const held = new Promise((resolve) => (releaseLock = resolve));
  let lockAcquired;
  let lockFailed;
  const acquired = new Promise((resolve, reject) => ((lockAcquired = resolve), (lockFailed = reject)));
  const lockTx = prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '120s'`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${FILE_LOCK_KEY}::bigint)`;
      lockAcquired();
      await held;
    },
    { maxWait: 150000, timeout: 900000 },
  );
  lockTx.catch(lockFailed);
  await acquired;

  const models = modelTables();
  const present = await publicTables(prisma);
  const missing = models.filter((t) => !present.includes(t));
  if (missing.length) throw new TestDbSafetyError("schema is not migrated (run npm run test:db:migrate)");
  const [migrations] = await prisma.$queryRaw`SELECT count(*)::int AS bad FROM _prisma_migrations WHERE finished_at IS NULL OR rolled_back_at IS NOT NULL`;
  if (migrations.bad !== 0) throw new TestDbSafetyError("a migration is unfinished or rolled back");
  const filled = await nonEmptyTables(prisma, models);
  if (filled.length) throw new TestDbSafetyError("database already contains business rows");

  async function reset() {
    await verifyDatabaseIdentity(prisma, parsed, provisioning);
    const list = models.filter((t) => SAFE_IDENTIFIER.test(t)).map((t) => `"public"."${t}"`).join(", ");
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
  }

  const id = () => crypto.randomUUID();
  const fixtures = {
    user: (data = {}) =>
      prisma.user.create({
        data: { name: "Test Staff", email: `${id()}@example.test`, password: "not-a-real-hash", role: "STAFF", ...data },
      }),
    vendor: (data = {}) => prisma.vendor.create({ data: { name: `Vendor ${id().slice(0, 8)}`, phone: "9000000000", ...data } }),
  };

  return {
    prisma,
    createPrisma,
    fixtures,
    reset,
    async close() {
      try {
        await reset();
      } finally {
        releaseLock();
        await lockTx.catch(() => {});
        await Promise.all(clients.map((c) => c.$disconnect()));
      }
    },
  };
}

/**
 * Runs `prisma migrate deploy` + `status` against the verified disposable database.
 * Default: the database must be empty (fresh-schema run). With { restored: true } (CLI: `migrate --restored`) the
 * database may contain rows, but ONLY after the full identity proof (URL shape, project container label and token
 * hash, loopback port binding, live server identity and major, provisioning marker). The target is never taken from
 * DATABASE_URL or .env files, and the subprocess runs in an empty temporary directory with only the approved URL.
 */
async function migrate({ restored = false } = {}) {
  const { parsed, provisioning } = await establishSafeTarget();
  const prisma = createPrismaService(parsed.url);
  try {
    await prisma.$connect();
    await verifyDatabaseIdentity(prisma, parsed, provisioning);
    const existing = (await publicTables(prisma)).filter((t) => t !== "_prisma_migrations");
    if (!restored) {
      const filled = await nonEmptyTables(prisma, existing);
      if (filled.length) throw new TestDbSafetyError("refusing to migrate: database already contains rows (use --restored only for a restored backup)");
    } else if (existing.length === 0) {
      throw new TestDbSafetyError("--restored needs a database that was restored from a backup (no tables found)");
    }
  } finally {
    await prisma.$disconnect();
  }

  const root = path.resolve(__dirname, "..");
  const cli = require.resolve("prisma/build/index.js", { paths: [root] });
  const schema = path.join(root, "prisma", "schema.prisma");
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "nursery-migrate-")); // cwd with no .env
  const env = isolatedEnv(parsed.url);
  const run = (args) => {
    const result = spawnSync(process.execPath, [cli, ...args, "--schema", schema], { cwd: sandbox, env, encoding: "utf8" });
    const text = redact(`${result.stdout ?? ""}${result.stderr ?? ""}`, [parsed.password, provisioning.token]);
    process.stdout.write(text);
    return result.status;
  };
  try {
    const deploy = run(["migrate", "deploy"]);
    if (deploy !== 0) throw new Error(`prisma migrate deploy failed (exit ${deploy})`);
    const status = run(["migrate", "status"]);
    if (status !== 0) throw new Error(`prisma migrate status reports a problem (exit ${status})`);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

module.exports = {
  EXPECTED,
  selectedMajor,
  TestDbSafetyError,
  parseTestDatabaseUrl,
  validateProvisioningEnv,
  verifyContainerInspect,
  isolatedEnv,
  redact,
  skipReason,
  openTestDatabase,
  migrate,
};

if (require.main === module && process.argv[2] === "migrate") {
  migrate({ restored: process.argv.includes("--restored") }).catch((error) => {
    console.error(error instanceof Error ? error.message : "migration failed");
    process.exit(1);
  });
}
