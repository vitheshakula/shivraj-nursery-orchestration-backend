// Owner-operated logical PostgreSQL backup: encrypted, checksummed, test-restorable. Nothing here is scheduled,
// uploads anything, or runs by itself; it only acts on the database you name, when you run it.
//
//   dump          BACKUP_DATABASE_URL=... BACKUP_ENCRYPTION_KEY=<64 hex> \
//                 node scripts/backup/pg-backup.mjs dump --out <dir> --confirm-host=<db host>
//   verify        BACKUP_ENCRYPTION_KEY=... node scripts/backup/pg-backup.mjs verify --file <file.dump.enc>
//   restore-test  BACKUP_ENCRYPTION_KEY=... TEST_DATABASE_URL/TEST_DB_* (scripts/test-db) \
//                 node scripts/backup/pg-backup.mjs restore-test --file <file.dump.enc>
//
// Design rules
//  * The source is only ever BACKUP_DATABASE_URL. DATABASE_URL and .env files are never read.
//  * --confirm-host must equal the URL's host, so a wrong environment variable cannot back up the wrong server.
//  * Credentials travel in environment variables (never on a command line, in a file, or in output).
//  * pg_dump/pg_restore run in a pinned postgres alpine image, so no local PostgreSQL client is needed. The image is
//    postgres:17.12-alpine unless BACKUP_PG_IMAGE names another 17.x or 18.x alpine tag (for a PostgreSQL 18 server use
//    BACKUP_PG_IMAGE=postgres:18.7-alpine). The tool asks the server for its major version and refuses a client older
//    than the server, and refuses to restore into a server of a different major than the one that was dumped.
//  * The dump is AES-256-GCM encrypted while it streams; no plaintext dump ever touches the disk.
//  * Every step failure exits non-zero and removes the partial output.
//  * restore-test refuses any destination except the verified disposable test database (test-support/test-db.js).
import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const MAGIC = Buffer.from("SRNBK1\n");
const IV_BYTES = 12;
const TAG_BYTES = 16;
const DEFAULT_IMAGE = "postgres:17.12-alpine";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export class BackupError extends Error {}

export function readKey(env = process.env) {
  const hex = env.BACKUP_ENCRYPTION_KEY ?? "";
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new BackupError("BACKUP_ENCRYPTION_KEY must be 64 hex characters (generate one with: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"). Keep it somewhere separate from the backups.");
  }
  return Buffer.from(hex, "hex");
}

export function parseSource(raw) {
  if (!raw) throw new BackupError("BACKUP_DATABASE_URL is not set");
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new BackupError("BACKUP_DATABASE_URL is not a valid URL");
  }
  if (!["postgresql:", "postgres:"].includes(url.protocol)) throw new BackupError("BACKUP_DATABASE_URL must be a postgresql:// URL");
  const database = decodeURIComponent(url.pathname.slice(1));
  if (!url.username || !url.password || !database) throw new BackupError("BACKUP_DATABASE_URL needs a user, password and database name");
  return {
    host: url.hostname,
    port: url.port || "5432",
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database,
    sslmode: url.searchParams.get("sslmode") ?? (LOCAL_HOSTS.has(url.hostname) ? "prefer" : "require"),
  };
}

export function checkTarget(conn, { confirmHost, allowTestDatabase }) {
  if (confirmHost !== conn.host) throw new BackupError("--confirm-host does not match the database host in BACKUP_DATABASE_URL");
  const isTest = /^nursery_test_/.test(conn.database);
  if (isTest && !allowTestDatabase) throw new BackupError("The target is a test database; pass --allow-test-database only for a demonstration");
  if (!isTest && LOCAL_HOSTS.has(conn.host)) throw new BackupError("Refusing a non-test database on this machine through the local-host path");
}

const redactor = (secrets) => (text) => secrets.filter(Boolean).reduce((t, s) => t.split(s).join("[redacted]"), String(text));

/**
 * How the throwaway client container reaches the database.
 *  - Remote host (Neon): ordinary outbound connection, unchanged.
 *  - Loopback host: only the verified disposable container, by joining ITS network namespace (`--network container:<id>`)
 *    and using its own 127.0.0.1:5432. `host.docker.internal` is never used: on native Linux it is the docker0 bridge,
 *    which cannot reach a port published only on 127.0.0.1. The id is the one the harness verified (label, token hash,
 *    127.0.0.1:55432 binding, image, running), so no other local database can be targeted.
 *  - connect: false (decrypt/list only): no network at all.
 */
export function planDocker(conn, image, extra, { containerId, connect = true } = {}) {
  const base = ["run", "--rm"];
  const tail = ["-e", "PGHOST", "-e", "PGPORT", "-e", "PGUSER", "-e", "PGPASSWORD", "-e", "PGDATABASE", "-e", "PGSSLMODE", image];
  const pgEnv = (host, port) => ({ ...process.env, PGHOST: host, PGPORT: port, PGUSER: conn.user, PGPASSWORD: conn.password, PGDATABASE: conn.database, PGSSLMODE: conn.sslmode });
  if (!connect) return { args: [...base, "--network", "none", ...extra, ...tail], env: pgEnv("none.invalid", "5432") };
  if (!LOCAL_HOSTS.has(conn.host)) return { args: [...base, ...extra, ...tail], env: pgEnv(conn.host, conn.port) };
  if (!/^[0-9a-f]{64}$/.test(containerId ?? "")) throw new BackupError("A local database is reachable only through the verified disposable test container");
  return { args: [...base, "--network", `container:${containerId}`, ...extra, ...tail], env: pgEnv("127.0.0.1", "5432") };
}

/** Returns the id of the harness-verified disposable container if `conn` is exactly its database; otherwise throws. */
function verifiedContainerFor(conn) {
  const { parsed, provisioning } = verifiedHarness();
  const target = parseSource(parsed.url);
  for (const k of ["host", "port", "user", "database", "password"]) {
    if (String(conn[k]) !== String(target[k])) throw new BackupError("This local database is not the verified disposable test database");
  }
  return provisioning.containerId;
}

function verifiedHarness() {
  // Reuse the project's own safety harness: exact URL shape, project container label and token, port binding.
  if (!process.env.TEST_DATABASE_URL) throw new BackupError("A local database needs the disposable test database session (scripts/test-db/up.*)");
  const harness = createRequire(import.meta.url)("../../test-support/test-db.js");
  const parsed = harness.parseTestDatabaseUrl(process.env.TEST_DATABASE_URL);
  const provisioning = harness.validateProvisioningEnv(process.env);
  const inspect = JSON.parse(execFileSync("docker", ["inspect", provisioning.containerId], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }))[0];
  harness.verifyContainerInspect(inspect, provisioning);
  return { parsed, provisioning, harness };
}

const SUPPORTED_MAJORS = [17, 18];
const IMAGE_PATTERN = /^postgres:(17|18)(\.\d+)?-alpine$/;

/** The postgres image whose pg_dump/pg_restore are used. Only 17.x and 18.x alpine tags are accepted. */
export function resolveImage(env = process.env) {
  const value = env.BACKUP_PG_IMAGE ?? DEFAULT_IMAGE;
  if (!IMAGE_PATTERN.test(value)) {
    throw new BackupError("BACKUP_PG_IMAGE must be a postgres:17.x-alpine or postgres:18.x-alpine tag (for example postgres:18.7-alpine)");
  }
  return value;
}

export function imageMajor(imageName) {
  const match = IMAGE_PATTERN.exec(imageName);
  if (!match) throw new BackupError("not a supported postgres image");
  return Number(match[1]);
}

function image() {
  return resolveImage();
}

/** pg_dump refuses a server newer than itself. Fail before connecting any further, with the fix named. */
export function assertClientCanDump(serverMajor, clientMajor) {
  if (!SUPPORTED_MAJORS.includes(serverMajor)) throw new BackupError(`The database server is PostgreSQL ${serverMajor}, which this tool does not support (17 or 18)`);
  if (clientMajor < serverMajor) {
    throw new BackupError(`The database server is PostgreSQL ${serverMajor} but the client image is PostgreSQL ${clientMajor}. Set BACKUP_PG_IMAGE=postgres:${serverMajor}.x-alpine (for example postgres:18.7-alpine).`);
  }
}

/** A dump is restored only into a server of the same major, with a client at least that new. */
export function assertRestoreCompatible({ dumpedMajor, destinationMajor, clientMajor }) {
  if (dumpedMajor !== undefined && dumpedMajor !== destinationMajor) {
    throw new BackupError(`The backup came from PostgreSQL ${dumpedMajor} but the destination is PostgreSQL ${destinationMajor}. Provision the matching disposable database (scripts/test-db/up.ps1 -ImageTag ${dumpedMajor}.x-alpine).`);
  }
  if (clientMajor < destinationMajor) {
    throw new BackupError(`The client image is PostgreSQL ${clientMajor}, older than the destination server (${destinationMajor}). Set BACKUP_PG_IMAGE accordingly.`);
  }
}

/** Asks the server itself which major it runs (through psql in the same pinned image). */
export async function serverMajorOf(conn) {
  const tool = runTool(conn, "psql", ["-X", "-tAc", "SHOW server_version_num"], { stdout: true });
  let out = "";
  tool.child.stdout.on("data", (d) => (out += d));
  const { code, stderr } = await tool.done;
  const num = Number(out.trim());
  if (code !== 0 || !Number.isInteger(num) || num < 100000) {
    throw new BackupError(`Could not read the server version${stderr ? `: ${stderr.slice(0, 300)}` : ""}`);
  }
  return Math.floor(num / 10000);
}

/** Spawn a postgres client tool in a throwaway container. Resolves with its exit code and stderr. */
function runTool(conn, tool, toolArgs, { stdin, stdout, interactive, connect = true }) {
  const containerId = connect && LOCAL_HOSTS.has(conn.host) ? verifiedContainerFor(conn) : undefined;
  const { args, env } = planDocker(conn, image(), interactive ? ["-i"] : [], { containerId, connect });
  const child = spawn("docker", [...args, tool, ...toolArgs], { env, stdio: [stdin ? "pipe" : "ignore", stdout ? "pipe" : "ignore", "pipe"] });
  const redact = redactor([conn.password]);
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr: redact(stderr).trim() }));
  });
  return { child, done };
}

class Encrypt extends Transform {
  constructor(key) {
    super();
    const iv = crypto.randomBytes(IV_BYTES);
    this.cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    this.push(Buffer.concat([MAGIC, iv]));
  }
  _transform(chunk, _enc, cb) {
    cb(null, this.cipher.update(chunk));
  }
  _flush(cb) {
    this.cipher.final();
    this.push(this.cipher.getAuthTag());
    cb();
  }
}

class Decrypt extends Transform {
  constructor(key) {
    super();
    this.key = key;
    this.buffer = Buffer.alloc(0);
    this.decipher = null;
  }
  _transform(chunk, _enc, cb) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const headerLength = MAGIC.length + IV_BYTES;
    if (!this.decipher) {
      if (this.buffer.length < headerLength) return cb();
      if (!this.buffer.subarray(0, MAGIC.length).equals(MAGIC)) return cb(new BackupError("Not a backup file made by this tool"));
      this.decipher = crypto.createDecipheriv("aes-256-gcm", this.key, this.buffer.subarray(MAGIC.length, headerLength));
      this.buffer = this.buffer.subarray(headerLength);
    }
    // Hold back the last 16 bytes: they are the authentication tag, not ciphertext.
    if (this.buffer.length > TAG_BYTES) {
      const body = this.buffer.subarray(0, this.buffer.length - TAG_BYTES);
      this.buffer = this.buffer.subarray(this.buffer.length - TAG_BYTES);
      return cb(null, this.decipher.update(body));
    }
    cb();
  }
  _flush(cb) {
    try {
      if (!this.decipher || this.buffer.length !== TAG_BYTES) throw new BackupError("Backup file is truncated");
      this.decipher.setAuthTag(this.buffer);
      this.push(this.decipher.final());
      cb();
    } catch (error) {
      cb(error instanceof BackupError ? error : new BackupError("Backup failed authentication: wrong key, or the file was altered or corrupted"));
    }
  }
}

export function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** Decrypts `file` (authenticating all of it) and lists its contents with pg_restore --list. Returns entry count. */
export async function verifyBackup(file, key, conn) {
  const manifestPath = `${file}.manifest.json`;
  if (!fs.existsSync(manifestPath)) throw new BackupError("Manifest file is missing next to the backup");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (sha256File(file) !== manifest.sha256) throw new BackupError("Checksum does not match the manifest: the file changed after it was written");
  const tool = runTool(conn, "pg_restore", ["--list"], { stdin: true, stdout: true, interactive: true, connect: false });
  let listing = "";
  tool.child.stdout.on("data", (d) => (listing += d));
  try {
    await pipeline(fs.createReadStream(file), new Decrypt(key), tool.child.stdin);
  } catch (error) {
    tool.child.kill();
    throw error;
  }
  const { code, stderr } = await tool.done;
  const entries = listing.split("\n").filter((line) => line && !line.startsWith(";")).length;
  if (code !== 0 || entries === 0) throw new BackupError(`pg_restore could not read the dump${stderr ? `: ${stderr.slice(0, 300)}` : ""}`);
  return { entries, manifest };
}

export async function dumpBackup({ conn, key, outDir }) {
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const file = path.join(outDir, `nursery-${conn.database}-${stamp}.dump.enc`);
  const cleanup = () => {
    for (const f of [file, `${file}.manifest.json`]) fs.rmSync(f, { force: true });
  };
  try {
    const serverMajor = await serverMajorOf(conn);
    assertClientCanDump(serverMajor, imageMajor(image()));
    const tool = runTool(conn, "pg_dump",["--format=custom", "--schema=public", "--no-owner", "--no-privileges"], { stdout: true });
    await pipeline(tool.child.stdout, new Encrypt(key), fs.createWriteStream(file, { mode: 0o600 }));
    const { code, stderr } = await tool.done;
    if (code !== 0) throw new BackupError(`pg_dump failed (exit ${code})${stderr ? `: ${stderr.slice(0, 300)}` : ""}`);
    const manifest = {
      format: "SRNBK1 AES-256-GCM over pg_dump --format=custom --schema=public",
      database: conn.database,
      createdAtUtc: new Date().toISOString(),
      bytes: fs.statSync(file).size,
      sha256: sha256File(file),
      postgresImage: image(),
      serverMajor,
    };
    fs.writeFileSync(`${file}.manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    const { entries } = await verifyBackup(file, key, conn);
    return { file, bytes: manifest.bytes, sha256: manifest.sha256, entries };
  } catch (error) {
    cleanup();
    throw error;
  }
}

function disposableDestination() {
  return parseSource(verifiedHarness().parsed.url);
}

export async function restoreIntoDisposable(file, key) {
  const dest = disposableDestination();
  const { entries, manifest } = await verifyBackup(file, key, dest); // authenticates the whole file before any write
  const destinationMajor = await serverMajorOf(dest);
  const selected = createRequire(import.meta.url)("../../test-support/test-db.js").selectedMajor();
  if (destinationMajor !== selected) throw new BackupError(`The destination server is PostgreSQL ${destinationMajor}, not the selected ${selected}`);
  assertRestoreCompatible({ dumpedMajor: manifest.serverMajor, destinationMajor, clientMajor: imageMajor(image()) });
  const tool = runTool(dest, "pg_restore", ["--clean", "--if-exists", "--no-owner", "--no-privileges", "--exit-on-error", `--dbname=${dest.database}`], { stdin: true, interactive: true });
  try {
    await pipeline(fs.createReadStream(file), new Decrypt(key), tool.child.stdin);
  } catch (error) {
    tool.child.kill();
    throw error;
  }
  const { code, stderr } = await tool.done;
  if (code !== 0) throw new BackupError(`pg_restore failed (exit ${code})${stderr ? `: ${stderr.slice(0, 300)}` : ""}`);
  return { entries };
}

function flag(argv, name) {
  const prefix = `--${name}=`;
  const inline = argv.find((a) => a.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function main(argv) {
  const [command, ...rest] = argv;
  const key = readKey();
  if (command === "dump") {
    const conn = parseSource(process.env.BACKUP_DATABASE_URL);
    checkTarget(conn, { confirmHost: flag(rest, "confirm-host"), allowTestDatabase: rest.includes("--allow-test-database") });
    const outDir = flag(rest, "out");
    if (!outDir) throw new BackupError("--out <directory> is required (use a directory outside the repository)");
    const result = await dumpBackup({ conn, key, outDir: path.resolve(outDir) });
    console.log(`Backup written and verified: ${result.file}\n  ${result.bytes} bytes, sha256 ${result.sha256}, ${result.entries} archive entries\n  Keep the key separate from the file; copy the pair off this machine yourself.`);
  } else if (command === "verify") {
    const file = flag(rest, "file");
    if (!file) throw new BackupError("--file is required");
    const conn = parseSource(process.env.BACKUP_VERIFY_URL ?? "postgresql://verify:verify@localhost/verify");
    const { entries } = await verifyBackup(path.resolve(file), key, conn);
    console.log(`OK: checksum matches, decrypts and authenticates, ${entries} archive entries.`);
  } else if (command === "restore-test") {
    const file = flag(rest, "file");
    if (!file) throw new BackupError("--file is required");
    const { entries } = await restoreIntoDisposable(path.resolve(file), key);
    console.log(`Restored ${entries} archive entries into the verified disposable test database.`);
  } else {
    throw new BackupError("Usage: pg-backup.mjs <dump|verify|restore-test> ...");
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`Backup tool: ${error instanceof Error ? error.message : "failed"}`);
    process.exit(1);
  });
}
