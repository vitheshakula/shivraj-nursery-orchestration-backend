// SessionsService.startSession against a real PostgreSQL (disposable container).
// Opt-in: skipped unless scripts/test-db/up.ps1 has provisioned the database.
const assert = require("node:assert/strict");
const test = require("node:test");
const { skipReason, openTestDatabase } = require("../test-support/test-db.js");
const { createBarrier } = require("../test-support/barrier.js");

const skip = skipReason();

test("SessionsService.startSession on real PostgreSQL", { skip }, async (t) => {
  const db = await openTestDatabase();
  t.after(() => db.close());
  require("reflect-metadata");
  const { SessionsService } = require("../src/modules/sessions/sessions.service.ts");

  // Two services on two separate connection pools, both asking to start a session
  // for the same vendor. With `barrier`, each call is held just before its
  // session INSERT until both have finished their own "is there an active
  // session?" check, which forces the exact interleaving instead of hoping for it.
  async function startTwice(vendorId, userId, barrier) {
    const services = [db.createPrisma(), db.createPrisma()].map((client) => {
      const prisma = barrier
        ? client.$extends({
            query: {
              session: {
                async create({ args, query }) {
                  await barrier.arrive();
                  return query(args);
                },
              },
            },
          })
        : client;
      return new SessionsService(prisma);
    });
    return Promise.all(services.map((service) => service.startSession({ vendorId }, userId)));
  }
  const activeFor = (vendorId) => db.prisma.session.findMany({ where: { vendorId, status: "ACTIVE" } });

  await t.test(
    "forced interleaving: two concurrent starts leave exactly one ACTIVE session (approved rule: one per vendor)",
    { todo: "AC-09: startSession is check-then-create with no unique constraint. Expected to fail until fixed." },
    async () => {
      await db.reset();
      const user = await db.fixtures.user();
      const vendor = await db.fixtures.vendor();
      assert.equal((await activeFor(vendor.id)).length, 0, "fixture must start with no active session");

      const barrier = createBarrier(2, { timeoutMs: 10000, label: "session.create" });
      const [first, second] = await startTwice(vendor.id, user.id, barrier);

      const active = await activeFor(vendor.id);
      assert.equal(active.length, 1, `expected one ACTIVE session, found ${active.length}`);
      assert.equal(first.id, second.id, "both calls must resolve to the same session");
    },
  );

  await t.test("unforced Promise.all: diagnostic only, how often the race shows up without help", async (t2) => {
    await db.reset();
    const user = await db.fixtures.user();
    const vendor = await db.fixtures.vendor();
    await startTwice(vendor.id, user.id, null);
    const count = (await activeFor(vendor.id)).length;
    t2.diagnostic(`unforced concurrent starts produced ${count} ACTIVE session(s); not asserted because it is timing dependent`);
    assert.ok(count >= 1 && count <= 2);
  });

  await t.test("a single start creates one ACTIVE session and a repeat start returns it (sanity)", async () => {
    await db.reset();
    const user = await db.fixtures.user();
    const vendor = await db.fixtures.vendor();
    const service = new SessionsService(db.createPrisma());
    const first = await service.startSession({ vendorId: vendor.id }, user.id);
    const again = await service.startSession({ vendorId: vendor.id }, user.id);
    assert.equal(first.id, again.id);
    assert.equal((await activeFor(vendor.id)).length, 1);
  });
});
