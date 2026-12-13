// SRN-IMP-10: encrypted backup, integrity verification and restore, on the guarded disposable PostgreSQL only.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const { skipReason, openTestDatabase, selectedMajor } = require("../test-support/test-db.js");

// The backup client image must be at least as new as the server, so the test names it from the selected major.
const IMAGE_FOR_MAJOR = { 17: "postgres:17.12-alpine", 18: "postgres:18.7-alpine" };

test("Backup and restore on the disposable database", { skip: skipReason() }, async (t) => {
  const lib = await import("../scripts/backup/pg-backup.mjs");
  const db = await openTestDatabase();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "srn-backup-"));
  t.after(async () => {
    await db.close();
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  const previousImage = process.env.BACKUP_PG_IMAGE;
  process.env.BACKUP_PG_IMAGE = IMAGE_FOR_MAJOR[selectedMajor()];
  t.after(() => {
    if (previousImage === undefined) delete process.env.BACKUP_PG_IMAGE;
    else process.env.BACKUP_PG_IMAGE = previousImage;
  });
  const realToken = process.env.TEST_DB_TOKEN;
  const key = crypto.randomBytes(32);
  const conn = lib.parseSource(process.env.TEST_DATABASE_URL);
  const password = conn.password;
  const tableCounts = async () =>
    JSON.stringify(
      await db.prisma.$queryRawUnsafe(
        `SELECT 'Vendor' t, count(*)::int n, coalesce(sum(balance),0)::text s FROM "Vendor"
         UNION ALL SELECT 'LedgerEntry', count(*)::int, coalesce(sum(amount),0)::text FROM "LedgerEntry"
         UNION ALL SELECT 'Plant', count(*)::int, coalesce(sum("vendorPrice"),0)::text FROM "Plant"
         UNION ALL SELECT 'Migrations', count(*)::int, '' FROM _prisma_migrations ORDER BY 1`,
      ),
    );

  await db.reset();
  const vendor = await db.fixtures.vendor({ balance: "125.50" });
  const category = await db.prisma.category.create({ data: { name: "Backup category" } });
  await db.prisma.plant.create({ data: { name: "Backed up plant", categoryId: category.id, vendorPrice: "12.34" } });
  await db.prisma.ledgerEntry.createMany({
    data: [
      { vendorId: vendor.id, type: "OPENING_BALANCE", amount: "100.25" },
      { vendorId: vendor.id, type: "BALANCE_ADJUSTMENT", amount: "25.25" },
    ],
  });
  const before = await tableCounts();

  let backup;
  // Later tests depend on the first one; say so instead of failing with "cannot read properties of undefined".
  const needBackup = () => assert.ok(backup?.file, "no backup exists: the first test (backup creation) failed, fix that failure first");
  await t.test("a backup is written encrypted, checksummed and self-verified", async () => {
    lib.checkTarget(conn, { confirmHost: "127.0.0.1", allowTestDatabase: true });
    backup = await lib.dumpBackup({ conn, key, outDir });
    assert.ok(backup.entries > 20, `entries: ${backup.entries}`);
    const bytes = fs.readFileSync(backup.file);
    assert.equal(bytes.subarray(0, 7).toString(), "SRNBK1\n");
    assert.ok(!bytes.includes(Buffer.from("PGDMP")), "no plaintext dump header");
    assert.ok(!bytes.includes(Buffer.from("Backed up plant")), "no plaintext row data");
    const manifestText = fs.readFileSync(`${backup.file}.manifest.json`, "utf8");
    const manifest = JSON.parse(manifestText);
    assert.equal(manifest.sha256, backup.sha256);
    assert.equal(manifest.bytes, bytes.length);
    for (const secret of [password, key.toString("hex")]) assert.ok(!manifestText.includes(secret), "manifest holds no credentials");
    assert.ok(process.platform === "win32" || (fs.statSync(backup.file).mode & 0o077) === 0, "file is owner-only");
  });

  await t.test("verification passes on the intact file and fails on wrong key, damage or truncation", async () => {
    needBackup();
    assert.equal((await lib.verifyBackup(backup.file, key, conn)).entries, backup.entries);
    await assert.rejects(lib.verifyBackup(backup.file, crypto.randomBytes(32), conn), /authentication/i);

    const copy = path.join(outDir, "damaged.dump.enc");
    const original = fs.readFileSync(backup.file);
    const damaged = Buffer.from(original);
    damaged[Math.floor(damaged.length / 2)] ^= 0xff;
    fs.writeFileSync(copy, damaged);
    fs.copyFileSync(`${backup.file}.manifest.json`, `${copy}.manifest.json`);
    await assert.rejects(lib.verifyBackup(copy, key, conn), /Checksum does not match/);

    // The checksum is not the only defence: re-sign the damaged file and the encryption still catches it.
    const manifest = JSON.parse(fs.readFileSync(`${copy}.manifest.json`, "utf8"));
    manifest.sha256 = crypto.createHash("sha256").update(damaged).digest("hex");
    fs.writeFileSync(`${copy}.manifest.json`, JSON.stringify(manifest));
    await assert.rejects(lib.verifyBackup(copy, key, conn), /authentication|could not read/i);

    const cut = original.subarray(0, original.length - 40);
    fs.writeFileSync(copy, cut);
    manifest.sha256 = crypto.createHash("sha256").update(cut).digest("hex");
    fs.writeFileSync(`${copy}.manifest.json`, JSON.stringify(manifest));
    await assert.rejects(lib.verifyBackup(copy, key, conn), /authentication|truncated|could not read/i);
  });

  await t.test("restoring into the disposable database reproduces every row and amount exactly", async () => {
    needBackup();
    await db.prisma.$executeRawUnsafe(`TRUNCATE TABLE "LedgerEntry"`); // row triggers do not fire for TRUNCATE (documented limit)
    await db.prisma.$executeRawUnsafe(`UPDATE "Vendor" SET balance = 0`);
    await db.prisma.$executeRawUnsafe(`DELETE FROM "Plant"`);
    assert.notEqual(await tableCounts(), before);
    const result = await lib.restoreIntoDisposable(backup.file, key);
    assert.equal(result.entries, backup.entries);
    assert.equal(await tableCounts(), before);
    const [row] = await db.prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'IssueItem_require_unit_price'`);
    assert.equal(row.n, 1, "triggers are restored too");
    const [ledger] = await db.prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'LedgerEntry_append_only' AND tgenabled = 'O'`);
    assert.equal(ledger.n, 1, "the ledger append-only trigger is restored and enabled");
    await assert.rejects(db.prisma.$executeRawUnsafe(`UPDATE "LedgerEntry" SET amount = amount + 1`), /append-only/);
    const [checks] = await db.prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM pg_constraint WHERE conname IN ('LedgerEntry_opening_balance_check','LedgerEntry_payment_reversal_check','LedgerEntry_charge_correction_check')`);
    assert.equal(checks.n, 3, "ledger check constraints are restored");
    const [uniq] = await db.prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM pg_indexes WHERE indexname IN ('Session_vendorId_active_key','LedgerEntry_vendorId_opening_balance_key')`);
    assert.equal(uniq.n, 2, "partial unique indexes are restored");
  });

  await t.test("the destination guard refuses anything that is not the verified disposable database", async () => {
    needBackup();
    const real = process.env.TEST_DATABASE_URL;
    try {
      for (const bad of [
        real.replace(":55432/", ":5432/"),
        real.replace("127.0.0.1", "db.example.com"),
        real.replace("/nursery_test_main", "/nursery"),
      ]) {
        process.env.TEST_DATABASE_URL = bad;
        await assert.rejects(lib.restoreIntoDisposable(backup.file, key), /unsafe test database/);
      }
      process.env.TEST_DB_TOKEN = "0".repeat(64);
      process.env.TEST_DATABASE_URL = real;
      await assert.rejects(lib.restoreIntoDisposable(backup.file, key), /unsafe test database/);
    } finally {
      process.env.TEST_DATABASE_URL = real;
      process.env.TEST_DB_TOKEN = realToken;
    }
    assert.equal(await tableCounts(), before, "a refused restore changes nothing");
  });
  await t.test("the source must be named and confirmed, and a failing dump leaves no file and leaks nothing", async () => {
    assert.throws(() => lib.checkTarget(conn, { confirmHost: "other.example.com", allowTestDatabase: true }), /confirm-host/);
    assert.throws(() => lib.checkTarget(conn, { confirmHost: "127.0.0.1", allowTestDatabase: false }), /test database/);
    assert.throws(() => lib.checkTarget({ ...conn, database: "nursery" }, { confirmHost: "127.0.0.1", allowTestDatabase: true }), /Refusing/);
    assert.throws(() => lib.parseSource(undefined), /BACKUP_DATABASE_URL is not set/);
    assert.throws(() => lib.readKey({ BACKUP_ENCRYPTION_KEY: "short" }), /64 hex/);

    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "srn-backup-fail-"));
    try {
      const wrong = { ...conn, password: "WRONG-PASSWORD-VALUE" };
      await assert.rejects(lib.dumpBackup({ conn: wrong, key, outDir: emptyDir }), (error) => {
        assert.ok(!error.message.includes("WRONG-PASSWORD-VALUE"), "password never appears in errors");
        // A local database is reachable only if it is exactly the verified disposable one, so wrong credentials are refused first.
        return /not the verified disposable test database/.test(error.message);
      });
      assert.deepEqual(fs.readdirSync(emptyDir), [], "a failed backup removes its partial output");
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  await t.test("a client image older than the running server is refused before anything is written", { skip: selectedMajor() < 18 && "needs a PostgreSQL 18 server" }, async () => {
    const previous = process.env.BACKUP_PG_IMAGE;
    process.env.BACKUP_PG_IMAGE = IMAGE_FOR_MAJOR[17];
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "srn-backup-old-client-"));
    try {
      await assert.rejects(lib.dumpBackup({ conn, key, outDir: emptyDir }), /server is PostgreSQL 18 but the client image is PostgreSQL 17/);
      assert.deepEqual(fs.readdirSync(emptyDir), [], "a refused dump leaves no file");
    } finally {
      process.env.BACKUP_PG_IMAGE = previous;
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  await t.test("the command line exits non-zero when a precondition fails", () => {
    const script = path.join(__dirname, "../scripts/backup/pg-backup.mjs");
    const run = (args, env) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env } });
    const noKey = run(["dump", "--out", outDir], { BACKUP_DATABASE_URL: process.env.TEST_DATABASE_URL });
    assert.equal(noKey.status, 1);
    assert.match(noKey.stderr, /BACKUP_ENCRYPTION_KEY/);
    const noConfirm = run(["dump", "--out", outDir, "--allow-test-database"], { BACKUP_DATABASE_URL: process.env.TEST_DATABASE_URL, BACKUP_ENCRYPTION_KEY: key.toString("hex") });
    assert.equal(noConfirm.status, 1);
    assert.match(noConfirm.stderr, /confirm-host/);
    assert.ok(!(noConfirm.stderr + noConfirm.stdout).includes(password));
    assert.equal(run(["nonsense"], { BACKUP_ENCRYPTION_KEY: key.toString("hex") }).status, 1);
  });
});
