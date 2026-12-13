// SRN-IMP-09: what the public endpoints expose, on real PostgreSQL with real rows.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");
require("reflect-metadata");
require("ts-node/register/transpile-only");
const { skipReason, openTestDatabase } = require("../test-support/test-db.js");

const FORBIDDEN = /vendorPrice|retailPrice|balance|ledger|payment|currentStock|stockStatus|storageKey|createdBy|password|email.*password|published$|mimeType/i;
const keysDeep = (v, out = new Set()) => {
  if (Array.isArray(v)) v.forEach((x) => keysDeep(x, out));
  else if (v && typeof v === "object" && !(v instanceof Date)) for (const [k, x] of Object.entries(v)) (out.add(k), keysDeep(x, out));
  return out;
};

// Distinctive private values: no timestamp, UUID or URL can contain them, unlike a short number such as 12.5.
const PRIVATE = Object.freeze({ vendorPrice: "8731.25", retailPrice: "9417.75", currentStock: 7351 });
// Contains the text "12.5" on purpose: a substring check for the old price would wrongly fail on it.
const PUBLISHED_AT = new Date("2026-12-13T05:07:12.512Z");
const secretForms = (v) => new Set([String(v), String(Number(v)), Number(v).toFixed(2)]);
const SECRET_FORMS = new Set(Object.values(PRIVATE).flatMap((v) => [...secretForms(v)]));

/** Paths of every leaf whose whole value equals a private value (number or string), whatever its key is called. */
function leakedValues(value, path = "$", out = []) {
  if (Array.isArray(value)) value.forEach((x, i) => leakedValues(x, `${path}[${i}]`, out));
  else if (value instanceof Date) return out;
  else if (value && typeof value === "object") for (const [k, x] of Object.entries(value)) leakedValues(x, `${path}.${k}`, out);
  else if ((typeof value === "number" || typeof value === "string") && SECRET_FORMS.has(String(value))) out.push(path);
  return out;
}
const leakedKeys = (value) => [...keysDeep(value)].filter((k) => FORBIDDEN.test(k));

test("Public content exposure on real PostgreSQL", { skip: skipReason() }, async (t) => {
  const db = await openTestDatabase();
  t.after(() => db.close());
  const { ContentService, PUBLIC_LIST_LIMIT } = require("../src/modules/content/content.service.ts");
  const svc = new ContentService(db.prisma);
  const uid = () => crypto.randomUUID();

  async function seed({ vendorPrice = "12.50", retailPrice = "20.00", currentStock = 5 } = {}) {
    await db.reset();
    const media = await db.prisma.mediaAsset.create({ data: { url: `https://m.example.test/${uid()}.webp`, altText: "Rows of plants", storageKey: `media/2026/09/${uid()}.webp`, mimeType: "image/webp" } });
    const category = await db.prisma.category.create({ data: { name: "Flowering" } });
    const hidden = await db.prisma.category.create({ data: { name: "Hidden category" } });
    const mk = (name, categoryId) => db.prisma.plant.create({ data: { name, categoryId, vendorPrice, retailPrice, currentStock } });
    const [live, draft, other] = [await mk("Live", category.id), await mk("Draft", category.id), await mk("Other", hidden.id)];
    const profile = (plant, slug, published) => db.prisma.publicPlantProfile.create({ data: { plantId: plant.id, slug, published, publishedAt: published ? PUBLISHED_AT : null, availabilityLabel: "In stock", media: { connect: [{ id: media.id }] } } });
    await profile(live, "live", true);
    await profile(draft, "draft", false);
    await profile(other, "other", false);
    await db.prisma.product.createMany({ data: [{ slug: "soil", name: "Soil", published: true }, { slug: "secret-soil", name: "Secret", published: false }] });
    await db.prisma.gardeningService.createMany({ data: [{ slug: "design", name: "Design", published: true }, { slug: "draft-svc", name: "Draft", published: false }] });
    await db.prisma.galleryItem.createMany({ data: [
      { title: "On", category: "FARM", mediaAssetId: media.id, published: true },
      { title: "Off", category: "FARM", mediaAssetId: media.id, published: false },
    ] });
    await db.prisma.siteSettings.create({ data: { id: "default", siteName: "Shivraj Nursery", phone: "9000000000", email: "a@example.test", address: "Hyderabad" } });
    await db.prisma.heroSlide.createMany({ data: [{ mediaAssetId: media.id, sortOrder: 0, enabled: true }] });
    return { media };
  }

  await t.test("unpublished content never appears on any public list or detail", async () => {
    await seed();
    assert.deepEqual((await svc.listPublicPlants()).map((p) => p.slug), ["live"]);
    assert.deepEqual((await svc.listPublicProducts()).map((p) => p.slug), ["soil"]);
    assert.deepEqual((await svc.listPublicGardeningServices()).map((p) => p.slug), ["design"]);
    assert.deepEqual((await svc.listPublicGallery({})).map((g) => g.title), ["On"]);
    assert.deepEqual((await svc.listPublicCategories()).map((c) => c.name), ["Flowering"]);
    await assert.rejects(svc.findPublicPlant("draft"), { status: 404 });
    await assert.rejects(svc.findPublicPlant("other"), { status: 404 });
  });

  await t.test("public responses carry no prices, stock, storage keys or internal fields", async () => {
    await seed(PRIVATE);
    const all = {
      plants: await svc.listPublicPlants(),
      plant: await svc.findPublicPlant("live"),
      products: await svc.listPublicProducts(),
      services: await svc.listPublicGardeningServices(),
      gallery: await svc.listPublicGallery({}),
      settings: await svc.getPublicSiteSettings(),
      hero: await svc.listPublicHeroSlides(),
      categories: await svc.listPublicCategories(),
    };
    assert.deepEqual(leakedKeys(all), [], "no forbidden field names");
    assert.deepEqual(leakedValues(all), [], "no private price or stock value appears under any field name");
    assert.ok(JSON.stringify(all).includes("12.5"), "control: the response does contain unrelated text with 12.5 (the publish timestamp)");
    assert.deepEqual([...Object.keys(all.hero[0])].sort(), ["alt", "caption", "focalPoint", "height", "id", "imageUrl", "width"]);
    assert.deepEqual(Object.keys(all.settings).sort(), ["address", "email", "phone", "seoDescription", "seoTitle", "siteName", "tagline"]);
  });

  await t.test("the exposure detector flags real leaks and ignores unrelated text", async () => {
    await seed(PRIVATE);
    const clean = { plant: await svc.findPublicPlant("live"), plants: await svc.listPublicPlants() };
    assert.deepEqual(leakedKeys(clean), []);
    assert.deepEqual(leakedValues(clean), []);
    // Negative controls: each injected disclosure must be caught, including under a renamed key and as a string.
    assert.deepEqual(leakedKeys({ ...clean, plant: { ...clean.plant, retailPrice: 1 } }), ["retailPrice"]);
    assert.deepEqual(leakedValues({ ...clean, plant: { ...clean.plant, cost: 8731.25 } }), ["$.plant.cost"]);
    assert.deepEqual(leakedValues({ ...clean, plant: { ...clean.plant, label: "9417.75" } }), ["$.plant.label"]);
    assert.deepEqual(leakedValues({ plants: [{ n: { units: 7351 } }] }), ["$.plants[0].n.units"]);
    assert.deepEqual(leakedKeys({ a: { currentStock: 3 } }), ["currentStock"]);
    // Positive controls: unrelated numbers, timestamps, identifiers and prose never trip it.
    const innocent = { note: "Pot size 12.5 cm", at: "2026-12-13T05:07:12.512Z", day: PUBLISHED_AT, id: crypto.randomUUID(), count: 5, version: "18.7", partial: "ref 8731.2", longer: "18731.25", size: 12.5 };
    assert.deepEqual(leakedValues(innocent), []);
    assert.deepEqual(leakedKeys(innocent), []);
  });

  await t.test("administrative plant profiles return prices as JSON numbers, never strings", async () => {
    await seed();
    const [row] = (await svc.listPublicPlantProfiles()).filter((p) => p.slug === "live");
    assert.equal(typeof row.plant.vendorPrice, "number");
    assert.equal(row.plant.vendorPrice, 12.5);
    assert.equal(row.plant.retailPrice, 20);
    assert.equal(JSON.parse(JSON.stringify(row)).plant.vendorPrice, 12.5);
  });

  await t.test("public lists are bounded", async () => {
    const { media } = await seed();
    const rows = Array.from({ length: PUBLIC_LIST_LIMIT + 5 }, (_, i) => ({ slug: `bulk-${i}`, name: `Bulk ${String(i).padStart(4, "0")}`, published: true }));
    await db.prisma.product.createMany({ data: rows });
    await db.prisma.galleryItem.createMany({ data: rows.map((r) => ({ title: r.name, category: "PLANTS", mediaAssetId: media.id, published: true })) });
    assert.equal((await svc.listPublicProducts()).length, PUBLIC_LIST_LIMIT);
    assert.equal((await svc.listPublicGallery({})).length, PUBLIC_LIST_LIMIT);
    assert.equal((await svc.listPublicGallery({ limit: 3 })).length, 3);
  });
});
