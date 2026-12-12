// SRN-IMP-09: media deletion consistency between PostgreSQL and (mock) object storage, on the guarded test database.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");
const { ConflictException, NotFoundException, ServiceUnavailableException } = require("@nestjs/common");
require("reflect-metadata");
require("ts-node/register/transpile-only");
const { skipReason, openTestDatabase } = require("../test-support/test-db.js");

test("Media deletion consistency on real PostgreSQL", { skip: skipReason() }, async (t) => {
  const db = await openTestDatabase();
  t.after(() => db.close());
  const { MediaService } = require("../src/modules/media/media.service.ts");
  const key = () => `media/2026/09/${crypto.randomUUID()}.webp`;
  const asset = async (extra = {}) => db.prisma.mediaAsset.create({ data: { url: `https://media.example.test/${crypto.randomUUID()}.webp`, altText: "Rows of plants", storageKey: key(), ...extra } });
  const storage = (impl) => ({ calls: [], async deleteObject(k) { this.calls.push(k); return impl ? impl(k) : undefined; } });
  const exists = async (id) => (await db.prisma.mediaAsset.count({ where: { id } })) === 1;

  await t.test("a storage failure keeps the record, reports the failure, and a retry completes the delete", async () => {
    await db.reset();
    const m = await asset();
    let fail = true;
    const s = storage(() => { if (fail) throw new ServiceUnavailableException("Unable to delete media object"); });
    const svc = new MediaService(db.prisma, s);
    await assert.rejects(svc.delete(m.id), ServiceUnavailableException);
    assert.ok(await exists(m.id), "the row must remain so the delete can be retried");
    fail = false;
    assert.deepEqual(await svc.delete(m.id), { id: m.id, deleted: true });
    assert.equal(await exists(m.id), false);
    assert.deepEqual(s.calls, [m.storageKey, m.storageKey]);
  });

  await t.test("every kind of reference blocks deletion and storage is never touched", async () => {
    await db.reset();
    const category = await db.prisma.category.create({ data: { name: "C" } });
    const plant = await db.prisma.plant.create({ data: { name: "P", categoryId: category.id, vendorPrice: 1 } });
    const refs = {
      gallery: async (m) => db.prisma.galleryItem.create({ data: { title: "g", category: "NURSERY", mediaAssetId: m.id } }),
      product: async (m) => db.prisma.product.create({ data: { slug: "p-" + crypto.randomUUID(), name: "p", type: "OTHER", media: { connect: [{ id: m.id }] } } }),
      service: async (m) => db.prisma.gardeningService.create({ data: { slug: "s-" + crypto.randomUUID(), name: "s", media: { connect: [{ id: m.id }] } } }),
      profile: async (m) => db.prisma.publicPlantProfile.create({ data: { plantId: plant.id, slug: "pl-" + crypto.randomUUID(), media: { connect: [{ id: m.id }] } } }),
      hero: async (m) => db.prisma.heroSlide.create({ data: { mediaAssetId: m.id, sortOrder: 0 } }),
    };
    for (const [name, attach] of Object.entries(refs)) {
      const m = await asset();
      await attach(m).catch((e) => { throw new Error(`${name} fixture: ${e.message.slice(0, 300)}`); });
      const s = storage();
      await assert.rejects(new MediaService(db.prisma, s).delete(m.id), ConflictException, name);
      assert.deepEqual(s.calls, [], name);
      assert.ok(await exists(m.id), name);
    }
  });

  await t.test("a reference added while the delete is in flight cannot publish content pointing at a removed object", async () => {
    await db.reset();
    const m = await asset();
    let release;
    const gate = new Promise((r) => (release = r));
    const s = storage(() => gate);
    const deleting = new MediaService(db.prisma, s).delete(m.id);
    for (let i = 0; i < 100 && s.calls.length === 0; i += 1) await new Promise((r) => setTimeout(r, 20));
    assert.equal(s.calls.length, 1, "storage delete is in progress");
    const other = db.createPrisma();
    const attaching = other.galleryItem.create({ data: { title: "late", category: "NURSERY", mediaAssetId: m.id } }).then(() => "created", (e) => e.code);
    await new Promise((r) => setTimeout(r, 300));
    release();
    assert.deepEqual(await deleting, { id: m.id, deleted: true });
    assert.equal(await attaching, "P2003", "the late reference must fail, not succeed against a deleted object");
    assert.equal(await db.prisma.galleryItem.count(), 0);
  });

  await t.test("deleting unknown media is a 404 and legacy rows without an object key skip storage", async () => {
    await db.reset();
    await assert.rejects(new MediaService(db.prisma, storage()).delete(crypto.randomUUID()), NotFoundException);
    const legacy = await asset({ storageKey: null });
    const s = storage();
    assert.deepEqual(await new MediaService(db.prisma, s).delete(legacy.id), { id: legacy.id, deleted: true });
    assert.deepEqual(s.calls, []);
  });
});
