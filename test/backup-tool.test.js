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
