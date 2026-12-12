// The exact-money migration, run for real against a scratch database inside the disposable test container.
// The scratch database is created at the previous migration's state, seeded, migrated and dropped again.
// Opt-in: skipped unless scripts/test-db/up.ps1 has provisioned the database.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const { skipReason, openTestDatabase, parseTestDatabaseUrl, isolatedEnv, redact } = require("../test-support/test-db.js");

const skip = skipReason();
const ROOT = path.resolve(__dirname, "..");
const MIGRATION = "20261212000400_exact_money_and_issue_price_snapshots";
const MIGRATION_SQL = path.join(ROOT, "prisma", "migrations", MIGRATION, "migration.sql");
const PREFLIGHT_SQL = path.join(ROOT, "prisma", "preflight", "exact_money_preflight.sql");
const MONEY_COLUMNS = [
  ["Vendor", "balance"],
  ["Plant", "vendorPrice"],
  ["Plant", "retailPrice"],
  ["Payment", "amount"],
  ["LedgerEntry", "amount"],
];

test("Exact-money migration on PostgreSQL 17", { skip }, async (t) => {
  const db = await openTestDatabase();
  const scratchName = `nursery_test_mig_${crypto.randomBytes(4).toString("hex")}`;
  const scratchUrl = (() => {
    const url = new URL(process.env.TEST_DATABASE_URL);
    url.pathname = `/${scratchName}`;
    return url.toString();
  })();
  const parsed = parseTestDatabaseUrl(scratchUrl); // same host, port, user, nursery_test_* name
  assert.equal(fs.existsSync(MIGRATION_SQL), true, `missing ${MIGRATION}/migration.sql`);

  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "nursery-money-mig-"));
  const cli = require.resolve("prisma/build/index.js", { paths: [ROOT] });
  const env = isolatedEnv(scratchUrl);
  const run = (args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: sandbox, env, encoding: "utf8" });
    return { status: result.status, output: redact(`${result.stdout ?? ""}${result.stderr ?? ""}`, [parsed.password]) };
  };

  // Scratch copy of the prisma folder holding every migration except the one under test.
  const copyRoot = path.join(sandbox, "prisma");
  fs.mkdirSync(copyRoot);
  fs.copyFileSync(path.join(ROOT, "prisma", "schema.prisma"), path.join(copyRoot, "schema.prisma"));
  fs.cpSync(path.join(ROOT, "prisma", "migrations"), path.join(copyRoot, "migrations"), {
    recursive: true,
    filter: (source) => !source.includes(MIGRATION),
  });
  const schema = path.join(copyRoot, "schema.prisma");

  await db.prisma.$executeRawUnsafe(`CREATE DATABASE "${scratchName}"`);
  const { PrismaClient } = require("@prisma/client");
  const scratch = new PrismaClient({ datasources: { db: { url: scratchUrl } } });
  t.after(async () => {
    await scratch.$disconnect();
    await db.prisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${scratchName}" WITH (FORCE)`);
    fs.rmSync(sandbox, { recursive: true, force: true });
    await db.close();
  });

  const deploy = run(["migrate", "deploy", "--schema", schema]);
  assert.equal(deploy.status, 0, deploy.output);

  const q = (sql, ...params) => scratch.$queryRawUnsafe(sql, ...params);
  const x = (sql, ...params) => scratch.$executeRawUnsafe(sql, ...params);
  // This scratch database simulates the state before the exact-money migration and plants deliberately corrupt ledger
  // values, which the later append-only trigger (20261213000100) rightly refuses. Disabled in this scratch database only.
  await x(`ALTER TABLE "LedgerEntry" DISABLE TRIGGER "LedgerEntry_append_only"`);
  const typeOf = async (table, column) => {
    const [row] = await q(
      `SELECT data_type, numeric_precision::int AS p, numeric_scale::int AS s, is_nullable FROM information_schema.columns WHERE table_name = $1 AND column_name = $2`,
      table,
      column,
    );
    return row;
  };
  const text = async (table, column, id) => (await q(`SELECT "${column}"::text AS v FROM "${table}" WHERE id = $1`, id))[0]?.v ?? null;
  const migrate = () => run(["db", "execute", "--file", MIGRATION_SQL, "--schema", schema]);
  const preflight = () => q(fs.readFileSync(PREFLIGHT_SQL, "utf8"));
  const assertStillFloat = async (label) => {
    for (const [table, column] of MONEY_COLUMNS) {
      assert.equal((await typeOf(table, column)).data_type, "double precision", `${label}: ${table}.${column} must be untouched`);
    }
    assert.equal((await typeOf("IssueItem", "unitPrice")), undefined, `${label}: no partial migration (unitPrice)`);
    assert.equal((await typeOf("IssueItem", "lotSeq")), undefined, `${label}: no partial migration (lotSeq)`);
  };

  // ---- seed: ordinary floating-point residue, the supported maximum and a price above the operational limit ----
  const id = () => crypto.randomUUID();
  const ids = { vendor: id(), vendorMax: id(), category: id(), plant: id(), plantHigh: id(), payment: id(), ledger: id(), ledgerDue: id(), session: id(), issue: id() };
  await x(`INSERT INTO "Category" (id, name, "updatedAt") VALUES ($1, 'c', now())`, ids.category);
  await x(`INSERT INTO "Vendor" (id, name, phone, balance, "updatedAt") VALUES ($1, 'residue', '1', 0.1::float8 + 0.2::float8, now())`, ids.vendor);
  await x(`INSERT INTO "Vendor" (id, name, phone, balance, "updatedAt") VALUES ($1, 'max', '1', 9999999999.99::float8, now())`, ids.vendorMax);
  await x(`INSERT INTO "Plant" (id, name, "categoryId", "vendorPrice", "retailPrice", "updatedAt") VALUES ($1, 'p', $2, 25::float8 * 1.1, NULL, now())`, ids.plant, ids.category);
  await x(`INSERT INTO "Plant" (id, name, "categoryId", "vendorPrice", "retailPrice", "updatedAt") VALUES ($1, 'high', $2, 150000, 2.5, now())`, ids.plantHigh, ids.category);
  await x(`INSERT INTO "Payment" (id, "vendorId", amount, mode, "updatedAt") VALUES ($1, $2, 0.1::float8 + 0.2::float8, 'CASH', now())`, ids.payment, ids.vendor);
  await x(`INSERT INTO "LedgerEntry" (id, "vendorId", type, amount) VALUES ($1, $2, 'PAYMENT_RECEIVED', -(0.1::float8 + 0.2::float8))`, ids.ledger, ids.vendor);
  await x(`INSERT INTO "Session" (id, "vendorId", "updatedAt") VALUES ($1, $2, now())`, ids.session, ids.vendor);
  await x(`INSERT INTO "LedgerEntry" (id, "vendorId", "sessionId", type, amount) VALUES ($1, $2, $3, 'SESSION_DUE', 321.5)`, ids.ledgerDue, ids.vendor, ids.session);
  await x(`INSERT INTO "IssueItem" (id, "sessionId", "plantId", quantity, "updatedAt") VALUES ($1, $2, $3, 4, now())`, ids.issue, ids.session, ids.plant);
  assert.equal((await typeOf("Vendor", "balance")).data_type, "double precision", "scratch database starts with float money");
  assert.notEqual(await text("Vendor", "balance", ids.vendor), "0.3", "seed really carries float residue");

  await t.test("preflight: residue is harmless, the high price is only informational", async () => {
    const rows = await preflight();
    const blockers = rows.filter((r) => String(r.finding).startsWith("BLOCKER"));
    assert.deepEqual(blockers, [], "ordinary residue and the supported maximum must not block");
    const info = rows.find((r) => String(r.finding).includes("Plant.vendorPrice above the 99,999.99"));
    assert.equal(Number(info.rows), 1);
    assert.equal(info.subject, "Plant.vendorPrice");
    const active = rows.find((r) => String(r.finding).includes("ACTIVE sessions that hold issued items"));
    assert.equal(Number(active.rows), 1);
  });

  const hostile = [
    ["genuine sub-cent payment", "Payment", "amount", ids.payment, "10.005::float8"],
    ["sub-cent that only looks like cents", "Plant", "vendorPrice", ids.plant, "2.675::float8"],
    ["near-maximum sub-cent", "Vendor", "balance", ids.vendorMax, "9999999999.995::float8"],
    ["NaN", "LedgerEntry", "amount", ids.ledger, "'NaN'::float8"],
    ["Infinity", "LedgerEntry", "amount", ids.ledgerDue, "'Infinity'::float8"],
    ["out of range", "Plant", "retailPrice", ids.plantHigh, "10000000000::float8"],
  ];
  for (const [label, table, column, rowId, bad] of hostile) {
    await t.test(`guard aborts the whole migration on ${label}, converting nothing`, async () => {
      const [{ v: original }] = await q(`SELECT "${column}"::text AS v FROM "${table}" WHERE id = $1`, rowId);
      await x(`UPDATE "${table}" SET "${column}" = ${bad} WHERE id = $1`, rowId);
      const flagged = (await preflight()).filter((r) => String(r.finding).startsWith("BLOCKER")).map((r) => r.subject);
      assert.deepEqual(flagged, [`${table}.${column}`], "the read-only preflight finds the same problem");
      const result = migrate();
      assert.notEqual(result.status, 0, "migration must fail");
      assert.ok(result.output.includes(`${table}.${column}`), `message names ${table}.${column}`);
      await assertStillFloat(label);
      await x(`UPDATE "${table}" SET "${column}" = $2::float8 WHERE id = $1`, rowId, original); // restore the exact float
    });
  }

  await t.test("with clean data the migration completes and every amount is exact", async () => {
    await assertStillFloat("before the real run");
    const before = await q(`SELECT (SELECT sum(amount) FROM "LedgerEntry")::numeric(14,2)::text AS ledger`);
    const result = migrate();
    assert.equal(result.status, 0, result.output);
    for (const [table, column] of MONEY_COLUMNS) {
      const type = await typeOf(table, column);
      assert.deepEqual([type.data_type, type.p, type.s], ["numeric", 12, 2], `${table}.${column}`);
    }
    assert.equal((await typeOf("Plant", "retailPrice")).is_nullable, "YES", "retailPrice stays nullable");
    assert.equal((await typeOf("Vendor", "balance")).is_nullable, "NO");
    const issueType = await typeOf("IssueItem", "unitPrice");
    assert.deepEqual([issueType.data_type, issueType.p, issueType.s, issueType.is_nullable], ["numeric", 12, 2, "YES"]);
    assert.equal(await text("Vendor", "balance", ids.vendor), "0.30", "0.30000000000000004 is residue, not history");
    assert.equal(await text("Vendor", "balance", ids.vendorMax), "9999999999.99");
    assert.equal(await text("Plant", "vendorPrice", ids.plant), "27.50");
    assert.equal(await text("Plant", "retailPrice", ids.plant), null);
    assert.equal(await text("Plant", "vendorPrice", ids.plantHigh), "150000.00", "a price above the operational limit is reported, never modified");
    assert.equal(await text("Payment", "amount", ids.payment), "0.30");
    assert.equal(await text("LedgerEntry", "amount", ids.ledger), "-0.30");
    assert.equal(await text("LedgerEntry", "amount", ids.ledgerDue), "321.50");
    const [{ ledger }] = await q(`SELECT (SELECT sum(amount) FROM "LedgerEntry")::text AS ledger`);
    assert.equal(ledger, "321.20");
    assert.ok(before[0].ledger);
    assert.equal(await text("IssueItem", "unitPrice", ids.issue), null, "legacy issue prices stay unknown");
    assert.equal(await text("IssueItem", "lotSeq", ids.issue), "1");
    const [def] = await q(`SELECT column_default AS d, is_nullable AS n FROM information_schema.columns WHERE table_name = 'IssueItem' AND column_name = 'lotSeq'`);
    assert.match(def.d, /nextval/);
    assert.equal(def.n, "NO");
  });

  const rejection = async (sql, ...params) => {
    try {
      await x(sql, ...params);
    } catch (error) {
      return String(error.message);
    }
    return null;
  };
  const insertIssue = (extra, unitPrice) =>
    x(`INSERT INTO "IssueItem" (id, "sessionId", "plantId", quantity, "unitPrice", "updatedAt") VALUES ($1, $2, $3, 1, ${unitPrice}, now())`, extra, ids.session, ids.plant);

  await t.test("new issue rows need a price, and a recorded price can never change", async () => {
    // Prisma masks the server message for raw queries, so the SQLSTATE code is the reliable signal.
    assert.match((await rejection(`INSERT INTO "IssueItem" (id, "sessionId", "plantId", quantity, "updatedAt") VALUES ($1, $2, $3, 1, now())`, id(), ids.session, ids.plant)) ?? "", /23502/, "not_null_violation");
    const priced = id();
    await insertIssue(priced, "25.00");
    // A rejected insert still consumes a sequence value (sequences are not transactional), so only order is asserted.
    assert.ok(Number(await text("IssueItem", "lotSeq", priced)) > Number(await text("IssueItem", "lotSeq", ids.issue)), "lotSeq continues after the migrated rows");
    assert.match((await rejection(`UPDATE "IssueItem" SET "unitPrice" = 26 WHERE id = $1`, priced)) ?? "", /23514/);
    assert.match((await rejection(`UPDATE "IssueItem" SET "unitPrice" = NULL WHERE id = $1`, priced)) ?? "", /23514/);
    assert.equal(await rejection(`UPDATE "IssueItem" SET "unitPrice" = 25 WHERE id = $1`, priced), null, "rewriting the same value is not a change");
    assert.equal(await text("IssueItem", "unitPrice", priced), "25.00");
    assert.match((await rejection(`INSERT INTO "IssueItem" (id, "sessionId", "plantId", quantity, "unitPrice", "updatedAt") VALUES ($1, $2, $3, 1, -1, now())`, id(), ids.session, ids.plant)) ?? "", /23514/);
  });

  await t.test("legacy rows stay editable for unrelated reasons, and only null can become a verified price", async () => {
    assert.equal(await rejection(`UPDATE "IssueItem" SET notes = 'checked by owner' WHERE id = $1`, ids.issue), null, "unrelated update of a legacy row");
    assert.equal(await text("IssueItem", "notes", ids.issue), "checked by owner");
    assert.equal(await rejection(`UPDATE "IssueItem" SET "unitPrice" = 24.5 WHERE id = $1`, ids.issue), null, "null to a verified price is the one allowed transition");
    assert.equal(await text("IssueItem", "unitPrice", ids.issue), "24.50");
    assert.match((await rejection(`UPDATE "IssueItem" SET "unitPrice" = 30 WHERE id = $1`, ids.issue)) ?? "", /23514/);
  });

  await t.test("evidence: a NOT VALID check would block unrelated updates of legacy rows, which is why an insert trigger is used", async () => {
    const probe = async (...statements) => {
      try {
        await scratch.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`CREATE TEMP TABLE probe (a numeric, note text) ON COMMIT DROP`);
          await tx.$executeRawUnsafe(`INSERT INTO probe VALUES (NULL, 'legacy')`);
          await tx.$executeRawUnsafe(`ALTER TABLE probe ADD CONSTRAINT probe_a_required CHECK (a IS NOT NULL) NOT VALID`);
          for (const statement of statements) await tx.$executeRawUnsafe(statement);
        });
        return null;
      } catch (error) {
        return String(error.message);
      }
    };
    assert.match((await probe(`INSERT INTO probe VALUES (NULL, 'new')`)) ?? "", /probe_a_required/, "new rows are checked");
    assert.match((await probe(`UPDATE probe SET note = 'touched'`)) ?? "", /probe_a_required/, "an unrelated UPDATE of a legacy row is blocked");
    assert.equal(await probe(`UPDATE probe SET a = 1, note = 'resolved'`), null, "an update that supplies the value passes");
  });
});
