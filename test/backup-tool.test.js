// Version rules of the backup tool. Pure logic: no database, no Docker.
const assert = require("node:assert/strict");
const test = require("node:test");

const load = () => import("../scripts/backup/pg-backup.mjs");

test("the default backup image is PostgreSQL 17 and 18 needs an explicit image", async () => {
  const lib = await load();
  assert.equal(lib.resolveImage({}), "postgres:17.12-alpine");
  assert.equal(lib.resolveImage({ BACKUP_PG_IMAGE: "postgres:18.7-alpine" }), "postgres:18.7-alpine");
  assert.equal(lib.imageMajor("postgres:18.7-alpine"), 18);
  assert.equal(lib.imageMajor("postgres:17-alpine"), 17);
});

test("only 17.x and 18.x alpine tags are accepted as the backup image", async () => {
  const lib = await load();
  for (const bad of ["postgres:16-alpine", "postgres:19-alpine", "postgres:18", "postgres:18.7", "postgres:latest", "postgres:18.7-alpine-x", "other/postgres:18.7-alpine", "postgres:18.7-alpine@sha256:abc", "postgres:180-alpine", ""]) {
    assert.throws(() => lib.resolveImage({ BACKUP_PG_IMAGE: bad }), /BACKUP_PG_IMAGE/, bad);
  }
});

test("a client older than the server is refused before any dump", async () => {
  const lib = await load();
  assert.throws(() => lib.assertClientCanDump(18, 17), /PostgreSQL 18 but the client image is PostgreSQL 17/);
  assert.throws(() => lib.assertClientCanDump(16, 18), /does not support/);
  assert.throws(() => lib.assertClientCanDump(19, 18), /does not support/);
  assert.doesNotThrow(() => lib.assertClientCanDump(17, 17));
  assert.doesNotThrow(() => lib.assertClientCanDump(18, 18));
  assert.doesNotThrow(() => lib.assertClientCanDump(17, 18)); // a newer client may dump an older server
});

test("a backup restores only into a server of the same major, with a client at least that new", async () => {
  const lib = await load();
  assert.doesNotThrow(() => lib.assertRestoreCompatible({ dumpedMajor: 18, destinationMajor: 18, clientMajor: 18 }));
  assert.throws(() => lib.assertRestoreCompatible({ dumpedMajor: 18, destinationMajor: 17, clientMajor: 18 }), /came from PostgreSQL 18 but the destination is PostgreSQL 17/);
  assert.throws(() => lib.assertRestoreCompatible({ dumpedMajor: 17, destinationMajor: 18, clientMajor: 18 }), /came from PostgreSQL 17/);
  assert.throws(() => lib.assertRestoreCompatible({ dumpedMajor: 18, destinationMajor: 18, clientMajor: 17 }), /older than the destination/);
});

const ID = "a".repeat(64);
const local = (lib) => lib.parseSource("postgresql://nursery_test_user:pw@127.0.0.1:55432/nursery_test_main");
const remote = (lib) => lib.parseSource("postgresql://u:pw@ep-example.neon.tech/neondb?sslmode=require");

test("a loopback database is reached only by joining the verified container's network", async () => {
  const lib = await load();
  const { args, env } = lib.planDocker(local(lib), "postgres:18.7-alpine", ["-i"], { containerId: ID });
  assert.deepEqual(args.slice(0, 4), ["run", "--rm", "--network", `container:${ID}`]);
  assert.equal(env.PGHOST, "127.0.0.1");
  assert.equal(env.PGPORT, "5432");
  const text = args.join(" ");
  assert.ok(!/host\.docker\.internal|host-gateway|--add-host|--network host|-p |--publish/.test(text), text);
  assert.ok(!text.includes("pw"), "the password goes through the environment only");
});

test("a loopback database without a verified container id, or with a malformed one, is refused", async () => {
  const lib = await load();
  for (const bad of [undefined, "", "abc", "A".repeat(64), `${"a".repeat(63)};`, "a".repeat(65)]) {
    assert.throws(() => lib.planDocker(local(lib), "postgres:18.7-alpine", [], { containerId: bad }), /verified disposable test container/, String(bad));
  }
});

test("a remote database keeps the ordinary outbound path and ignores any container id", async () => {
  const lib = await load();
  const { args, env } = lib.planDocker(remote(lib), "postgres:18.7-alpine", [], { containerId: ID });
  assert.ok(!args.includes("--network"), args.join(" "));
  assert.equal(env.PGHOST, "ep-example.neon.tech");
  assert.equal(env.PGSSLMODE, "require");
});

test("decrypt-and-list runs with no network at all", async () => {
  const lib = await load();
  for (const conn of [local(lib), remote(lib)]) {
    const { args } = lib.planDocker(conn, "postgres:18.7-alpine", ["-i"], { connect: false });
    assert.deepEqual(args.slice(2, 4), ["--network", "none"]);
  }
});
