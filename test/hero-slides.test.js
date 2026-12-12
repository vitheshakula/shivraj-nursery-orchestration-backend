const assert = require("node:assert/strict");
const test = require("node:test");
const { ConflictException } = require("@nestjs/common");
const { METHOD_METADATA, PATH_METADATA } = require("@nestjs/common/constants");
require("reflect-metadata");
require("ts-node/register/transpile-only");

const { IS_PUBLIC_KEY } = require("../src/common/decorators/public.decorator.ts");
const { ContentService } = require("../src/modules/content/content.service.ts");
const {
  PublicContentController,
} = require("../src/modules/content/public-content.controller.ts");
const { MediaService } = require("../src/modules/media/media.service.ts");

function applySelect(row, select) {
  const result = {};
  for (const [key, spec] of Object.entries(select)) {
    const value = row[key];
    result[key] =
      spec === true || value == null ? value : applySelect(value, spec.select);
  }
  return result;
}

function applyOrderBy(rows, orderBy) {
  return [...rows].sort((a, b) => {
    for (const order of orderBy) {
      const [field, direction] = Object.entries(order)[0];
      const left = a[field].valueOf();
      const right = b[field].valueOf();
      if (left === right) continue;
      return (left > right ? 1 : -1) * (direction === "desc" ? -1 : 1);
    }
    return 0;
  });
}

function makeSlide(overrides = {}) {
  const { media, ...slide } = overrides;
  return {
    id: "slide-1",
    mediaAssetId: "media-1",
    sortOrder: 0,
    enabled: true,
    focalX: 0.5,
    focalY: 0.5,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-02T00:00:00.000Z"),
    internalSecret: "slide-secret",
    mediaAsset: {
      id: "media-1",
      url: "https://media.example.com/one.webp",
      altText: "Plants at the nursery",
      caption: "Nursery rows",
      mimeType: "image/webp",
      width: 2000,
      height: 1500,
      storageKey: "media/private/key.webp",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      vendor: "private-vendor",
      inventory: "private-inventory",
      ...media,
    },
    ...slide,
  };
}

function serviceWith(rows) {
  const heroSlide = {
    findMany: async ({ where = {}, select, orderBy }) => {
      const matching = rows.filter((row) =>
        Object.entries(where).every(([field, value]) => row[field] === value),
      );
      return applyOrderBy(matching, orderBy).map((row) => applySelect(row, select));
    },
  };
  return new ContentService({ heroSlide });
}

const ids = (slides) => slides.map((slide) => slide.id);

test("an empty carousel is an authoritative empty array", async () => {
  assert.deepEqual(await serviceWith([]).listPublicHeroSlides(), []);
});

test("only enabled slides are returned", async () => {
  const result = await serviceWith([
    makeSlide({ id: "on" }),
    makeSlide({ id: "off", enabled: false, sortOrder: 1 }),
  ]).listPublicHeroSlides();
  assert.deepEqual(ids(result), ["on"]);

  const none = await serviceWith([
    makeSlide({ enabled: false }),
  ]).listPublicHeroSlides();
  assert.deepEqual(none, []);
});

test("slides follow sortOrder, then creation time, then id", async () => {
  const early = new Date("2026-01-01T00:00:00.000Z");
  const late = new Date("2026-02-01T00:00:00.000Z");
  const rows = [
    makeSlide({ id: "last", sortOrder: 5, createdAt: early }),
    makeSlide({ id: "tie-late", sortOrder: 2, createdAt: late }),
    makeSlide({ id: "tie-b", sortOrder: 2, createdAt: early }),
    makeSlide({ id: "tie-a", sortOrder: 2, createdAt: early }),
    makeSlide({ id: "first", sortOrder: 0, createdAt: late }),
  ];
  const expected = ["first", "tie-a", "tie-b", "tie-late", "last"];
  assert.deepEqual(ids(await serviceWith(rows).listPublicHeroSlides()), expected);
  assert.deepEqual(
    ids(await serviceWith([...rows].reverse()).listPublicHeroSlides()),
    expected,
    "the order must not depend on how the database happens to return rows",
  );
});

test("the public shape is an exact allowlist", async () => {
  const [slide] = await serviceWith([
    makeSlide({ focalX: 0.25, focalY: 1 }),
  ]).listPublicHeroSlides();
  assert.deepEqual(slide, {
    id: "slide-1",
    imageUrl: "https://media.example.com/one.webp",
    alt: "Plants at the nursery",
    caption: "Nursery rows",
    width: 2000,
    height: 1500,
    focalPoint: { x: 0.25, y: 1 },
  });
  assert.ok(!JSON.stringify(slide).match(/private|secret|storageKey|mediaAssetId/));
});

test("optional media metadata stays null rather than being invented", async () => {
  const [slide] = await serviceWith([
    makeSlide({ media: { altText: null, caption: null, width: null, height: null } }),
  ]).listPublicHeroSlides();
  assert.equal(slide.alt, null);
  assert.equal(slide.caption, null);
  assert.equal(slide.width, null);
  assert.equal(slide.height, null);
});

test("a slide without a usable image URL is skipped, not fatal", async () => {
  const result = await serviceWith([
    makeSlide({ id: "empty", sortOrder: 0, media: { url: "" } }),
    makeSlide({ id: "relative", sortOrder: 1, media: { url: "/local.webp" } }),
    makeSlide({ id: "script", sortOrder: 2, media: { url: "javascript:alert(1)" } }),
    makeSlide({ id: "good", sortOrder: 3 }),
  ]).listPublicHeroSlides();
  assert.deepEqual(ids(result), ["good"]);
});

test("the hero slides route is public and registered at hero-slides", () => {
  const handler = PublicContentController.prototype.listHeroSlides;
  assert.equal(Reflect.getMetadata(PATH_METADATA, handler), "hero-slides");
  assert.equal(Reflect.getMetadata(METHOD_METADATA, handler), 0); // GET
  assert.equal(Reflect.getMetadata(IS_PUBLIC_KEY, PublicContentController), true);
});

test("media used by a hero slide cannot be deleted from the library or storage", async () => {
  const events = [];
  const row = {
    id: "media-1",
    url: "https://media.example.com/one.webp",
    storageKey: "media/one.webp",
    _count: {
      publicPlantProfiles: 0,
      products: 0,
      gardeningServices: 0,
      galleryItems: 0,
    },
    heroSlide: { id: "slide-1" },
  };
  const prisma = {
    mediaAsset: {
      findUnique: async ({ select }) => applySelect(row, select),
      delete: async () => events.push("db-delete"),
    },
  };
  const storage = { deleteObject: async () => events.push("storage-delete") };

  await assert.rejects(
    new MediaService(prisma, storage).delete("media-1"),
    ConflictException,
  );
  assert.deepEqual(events, []);
});
