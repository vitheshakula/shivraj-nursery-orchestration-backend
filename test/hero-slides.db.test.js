// Database rules and publishing behind HeroSlide, against a real PostgreSQL.
//
// Runs only on the guarded disposable database from test-support/test-db.js
// (verified container identity, provisioning marker, empty-database check and
// the cross-file advisory lock). No other database URL is accepted.
const assert = require("node:assert/strict");
const test = require("node:test");
require("reflect-metadata");
require("ts-node/register/transpile-only");
const { skipReason, openTestDatabase } = require("../test-support/test-db.js");

test("HeroSlide database rules", { skip: skipReason() }, async (t) => {
  const { randomUUID } = require("node:crypto");
  const { ConflictException } = require("@nestjs/common");
  const { ContentService } = require("../src/modules/content/content.service.ts");
  const { MediaService } = require("../src/modules/media/media.service.ts");

  const db = await openTestDatabase();
  t.after(() => db.close());
  await db.reset();
  const prisma = db.prisma;
  const mediaIds = [];
  const media = async (altText = "Rows of nursery plants") => {
    const id = randomUUID();
    mediaIds.push(id);
    await prisma.mediaAsset.create({
      data: { id, url: `https://media.example.test/${id}.webp`, altText },
    });
    return id;
  };
  const content = new ContentService(prisma);
  const revisionNow = async () => (await content.listHeroSlides()).revision;
  const publish = async (...slides) =>
    content.replaceHeroSlides({ revision: await revisionNow(), slides });
  const stored = async () =>
    (await content.listHeroSlides()).slides.map((s) => [s.mediaAssetId, s.sortOrder, s.enabled]);
  const slide = async (data = {}) =>
    prisma.heroSlide.create({
      data: { mediaAssetId: await media(), sortOrder: 0, ...data },
    });

  await t.test("a new slide is disabled and centred by default", async () => {
    const row = await slide();
    assert.deepEqual(
      [row.enabled, row.focalX, row.focalY],
      [false, 0.5, 0.5],
    );
  });

  await t.test("focal points accept both edges and reject anything outside", async () => {
    await slide({ focalX: 0, focalY: 1 });
    await slide({ focalX: 1, focalY: 0 });
    for (const bad of [
      { focalX: -0.01 },
      { focalX: 1.01 },
      { focalY: -1 },
      { focalY: 2 },
    ]) {
      await assert.rejects(slide(bad), /check constraint|23514/i, JSON.stringify(bad));
    }
  });

  await t.test("a negative display order is rejected", async () => {
    await assert.rejects(slide({ sortOrder: -1 }), /check constraint|23514/i);
  });

  await t.test("a slide cannot reference missing media", async () => {
    await assert.rejects(
      prisma.heroSlide.create({ data: { mediaAssetId: randomUUID(), sortOrder: 0 } }),
      { code: "P2003" },
    );
  });

  await t.test("one photograph can only be one slide", async () => {
    const { mediaAssetId } = await slide();
    await assert.rejects(
      prisma.heroSlide.create({ data: { mediaAssetId, sortOrder: 1 } }),
      { code: "P2002" },
    );
  });

  await t.test("referenced media survives a direct delete and the library delete", async () => {
    const { mediaAssetId } = await slide();
    await assert.rejects(prisma.mediaAsset.delete({ where: { id: mediaAssetId } }));
    const storage = { deleteObject: async () => assert.fail("storage was touched") };
    await assert.rejects(
      new MediaService(prisma, storage).delete(mediaAssetId),
      ConflictException,
    );
    assert.ok(await prisma.mediaAsset.findUnique({ where: { id: mediaAssetId } }));
  });

  await t.test("media with no references can still be deleted", async () => {
    const id = await media();
    const storage = { deleteObject: async () => {} };
    assert.deepEqual(await new MediaService(prisma, storage).delete(id), {
      id,
      deleted: true,
    });
  });

  await t.test("the public read returns enabled slides in order", async () => {
    await prisma.heroSlide.deleteMany({ where: { mediaAssetId: { in: mediaIds } } });
    const third = await slide({ enabled: true, sortOrder: 2 });
    await slide({ enabled: false, sortOrder: 0 });
    const first = await slide({ enabled: true, sortOrder: 1 });
    const second = await slide({ enabled: true, sortOrder: 1 });
    const result = await new ContentService(prisma).listPublicHeroSlides();
    assert.deepEqual(
      result.map((item) => item.id),
      [first.id, second.id, third.id],
    );
    assert.deepEqual(Object.keys(result[0]).sort(), [
      "alt",
      "caption",
      "focalPoint",
      "height",
      "id",
      "imageUrl",
      "width",
    ]);
  });

  await t.test("publishing replaces everything and keeps removed media", async () => {
    const [a, b, c] = [await media(), await media(), await media()];
    await publish({ mediaAssetId: a, enabled: true }, { mediaAssetId: b });
    assert.deepEqual(await stored(), [[a, 0, true], [b, 1, false]]);

    await publish({ mediaAssetId: c, enabled: true }, { mediaAssetId: a });
    assert.deepEqual(await stored(), [[c, 0, true], [a, 1, false]]);
    assert.equal(await prisma.mediaAsset.count({ where: { id: { in: [a, b, c] } } }), 3);

    await publish();
    assert.deepEqual(await stored(), []);
  });

  await t.test("a rejected request leaves the published carousel and media alone", async () => {
    const [a, b, weak] = [await media(), await media(), await media("photo")];
    await publish({ mediaAssetId: a, enabled: true });
    const before = await stored();
    const assetsBefore = await prisma.mediaAsset.findMany({ orderBy: { id: "asc" } });

    await assert.rejects(publish({ mediaAssetId: b }, { mediaAssetId: randomUUID() }), /slide 2/);
    await assert.rejects(publish({ mediaAssetId: weak, enabled: true }), /alternative text/);
    assert.deepEqual(await stored(), before);
    assert.deepEqual(await prisma.mediaAsset.findMany({ orderBy: { id: "asc" } }), assetsBefore);
  });

  await t.test("a database error after the old slides are deleted rolls everything back", async () => {
    const [a, b] = [await media(), await media()];
    await publish({ mediaAssetId: a, enabled: true });
    const before = await content.listHeroSlides();

    // Bypasses the DTO on purpose: the CHECK constraint fails during the insert,
    // which runs after the delete inside the same transaction.
    await assert.rejects(
      publish({ mediaAssetId: b }, { mediaAssetId: a, focalPoint: { x: 5, y: 0.5 } }),
      /check constraint|23514/i,
    );
    assert.deepEqual(await content.listHeroSlides(), before);
  });

  await t.test("the revision survives a round trip and ignores new slide ids", async () => {
    const [a, b] = [await media(), await media()];
    const slides = [
      { mediaAssetId: a, enabled: true, focalPoint: { x: 1 / 3, y: 0.1 } },
      { mediaAssetId: b },
    ];
    const first = await publish(...slides);
    assert.match(first.revision, /^[0-9a-f]{64}$/);
    assert.equal(await revisionNow(), first.revision, "stored floats must hash the same");

    const again = await publish(...slides);
    assert.equal(again.revision, first.revision);
    assert.notDeepEqual(again.slides.map((s) => s.id), first.slides.map((s) => s.id));

    await prisma.mediaAsset.update({ where: { id: a }, data: { altText: "Edited elsewhere" } });
    assert.equal(await revisionNow(), first.revision);
  });

  await t.test("a stale editor is refused and the newer publish is untouched", async () => {
    const [a, b] = [await media(), await media()];
    const stale = await revisionNow();
    await publish({ mediaAssetId: a });
    const published = await content.listHeroSlides(); // includes ids and order

    await assert.rejects(
      content.replaceHeroSlides({ revision: stale, slides: [{ mediaAssetId: b }] }),
      ConflictException,
    );
    assert.deepEqual(await content.listHeroSlides(), published);
  });

  await t.test("editors starting from one revision cannot both publish", async () => {
    const pool = [];
    for (let i = 0; i < 8; i += 1) pool.push(await media());
    const requests = [pool.slice(0, 4), pool.slice(4), pool.slice(2, 5), [pool[7]]];
    const expected = requests.map((ids) => JSON.stringify(ids.map((id, i) => [id, i, false])));

    // Separate clients, as separate backend instances would have.
    const clients = requests.map(() => db.createPrisma());
    {
      await Promise.all(clients.map((client) => client.$connect()));
      for (let round = 0; round < 15; round += 1) {
        await publish(); // an empty table is where unguarded replacements merge
        const revision = await revisionNow();
        const results = await Promise.allSettled(
          requests.map((ids, i) =>
            new ContentService(clients[i]).replaceHeroSlides({
              revision,
              slides: ids.map((mediaAssetId) => ({ mediaAssetId })),
            }),
          ),
        );
        const winners = results.flatMap((r, i) => (r.status === "fulfilled" ? [i] : []));
        assert.equal(winners.length, 1, `round ${round}: ${winners.length} publishes succeeded`);
        for (const r of results) {
          if (r.status === "rejected") assert.ok(r.reason instanceof ConflictException, String(r.reason));
        }
        assert.equal(JSON.stringify(await stored()), expected[winners[0]], `round ${round}`);
      }
    }
  });
});
