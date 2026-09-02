const assert = require("node:assert/strict");
const test = require("node:test");
require("reflect-metadata");
require("ts-node/register/transpile-only");

const { ContentService } = require("../src/modules/content/content.service.ts");
const {
  PublicContentController,
} = require("../src/modules/content/public-content.controller.ts");
const { IS_PUBLIC_KEY } = require("../src/common/decorators/public.decorator.ts");

function matchesWhere(row, where) {
  return Object.entries(where).every(([key, value]) => row[key] === value);
}

function applySelect(row, select) {
  const result = {};
  for (const key of Object.keys(select)) {
    const spec = select[key];
    if (spec === true) {
      result[key] = row[key];
      continue;
    }
    const value = row[key];
    if (Array.isArray(value)) {
      result[key] = value.map((item) => applySelect(item, spec.select));
    } else {
      result[key] = value == null ? value : applySelect(value, spec.select);
    }
  }
  return result;
}

function applyOrderBy(rows, orderBy) {
  const orders = Array.isArray(orderBy) ? orderBy : [orderBy];
  return [...rows].sort((a, b) => {
    for (const order of orders) {
      const [field, dir] = Object.entries(order)[0];
      if (a[field] === b[field]) continue;
      const cmp = a[field] > b[field] ? 1 : -1;
      return dir === "desc" ? -cmp : cmp;
    }
    return 0;
  });
}

class FakePrisma {
  constructor(products) {
    this.product = {
      findMany: async ({ where, select, orderBy }) => {
        const rows = applyOrderBy(
          this._rows.filter((row) => matchesWhere(row, where)),
          orderBy,
        );
        return rows.map((row) => applySelect(row, select));
      },
    };
    this._rows = products;
  }
}

function makeProduct(overrides) {
  return {
    id: "internal-uuid",
    slug: "default-slug",
    name: "Default",
    shortDescription: "short",
    description: "long description",
    type: "OTHER",
    availabilityLabel: "In stock",
    featured: false,
    published: true,
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-02"),
    publishedAt: new Date("2026-01-01"),
    media: [
      {
        id: "media-1",
        url: "https://example.com/img.jpg",
        altText: "alt text",
        caption: "caption",
        mimeType: "image/jpeg",
        width: 800,
        height: 600,
        createdAt: new Date("2026-01-01"),
        updatedAt: new Date("2026-01-01"),
      },
    ],
    ...overrides,
  };
}

const PUBLIC_PRODUCT_FIELDS = [
  "slug",
  "name",
  "shortDescription",
  "description",
  "type",
  "availabilityLabel",
  "featured",
  "media",
].sort();

const PUBLIC_MEDIA_FIELDS = ["id", "url", "altText", "caption", "width", "height"].sort();

const SENSITIVE_FIELDS = [
  "id",
  "published",
  "createdAt",
  "updatedAt",
  "publishedAt",
  "currentStock",
  "vendorPrice",
  "retailPrice",
  "costPrice",
  "vendor",
  "vendors",
  "ledger",
  "ledgerEntries",
  "inventoryMovement",
  "inventoryMovements",
  "reconciliation",
  "createdBy",
  "updatedBy",
];

test("listPublicProducts returns only published products", async () => {
  const prisma = new FakePrisma([
    makeProduct({ slug: "published-1", published: true }),
    makeProduct({ slug: "unpublished-1", published: false }),
  ]);
  const service = new ContentService(prisma);

  const result = await service.listPublicProducts();

  assert.deepEqual(
    result.map((p) => p.slug),
    ["published-1"],
  );
});

test("unpublished products are excluded even when featured or alphabetically first", async () => {
  const prisma = new FakePrisma([
    makeProduct({ slug: "aaron", featured: true, published: false }),
    makeProduct({ slug: "zeta", featured: false, published: true }),
  ]);
  const service = new ContentService(prisma);

  const result = await service.listPublicProducts();

  assert.deepEqual(
    result.map((p) => p.slug),
    ["zeta"],
  );
});

test("ordering: featured products first, then name ascending", async () => {
  const prisma = new FakePrisma([
    makeProduct({ slug: "c-item", name: "Compost", featured: false }),
    makeProduct({ slug: "a-item", name: "Azomite", featured: true }),
    makeProduct({ slug: "b-item", name: "Bonemeal", featured: false }),
    makeProduct({ slug: "d-item", name: "Dolomite", featured: true }),
  ]);
  const service = new ContentService(prisma);

  const result = await service.listPublicProducts();

  assert.deepEqual(
    result.map((p) => p.slug),
    ["a-item", "d-item", "b-item", "c-item"],
  );
});

test("public response shape contains only allowlisted fields", async () => {
  const prisma = new FakePrisma([makeProduct({ slug: "soil-mix" })]);
  const service = new ContentService(prisma);

  const [product] = await service.listPublicProducts();

  assert.deepEqual(Object.keys(product).sort(), PUBLIC_PRODUCT_FIELDS);
});

test("media shape is restricted to id, url, altText, caption, width, height", async () => {
  const prisma = new FakePrisma([makeProduct({ slug: "soil-mix" })]);
  const service = new ContentService(prisma);

  const [product] = await service.listPublicProducts();

  assert.equal(product.media.length, 1);
  assert.deepEqual(Object.keys(product.media[0]).sort(), PUBLIC_MEDIA_FIELDS);
});

test("empty product table returns an empty array", async () => {
  const prisma = new FakePrisma([]);
  const service = new ContentService(prisma);

  const result = await service.listPublicProducts();

  assert.deepEqual(result, []);
});

test("no published products returns an empty array", async () => {
  const prisma = new FakePrisma([makeProduct({ slug: "hidden", published: false })]);
  const service = new ContentService(prisma);

  const result = await service.listPublicProducts();

  assert.deepEqual(result, []);
});

test("Product.type and availabilityLabel are returned correctly", async () => {
  const prisma = new FakePrisma([
    makeProduct({
      slug: "potting-mix-1",
      type: "POTTING_MIX",
      availabilityLabel: "Ships in 2 days",
    }),
  ]);
  const service = new ContentService(prisma);

  const [product] = await service.listPublicProducts();

  assert.equal(product.type, "POTTING_MIX");
  assert.equal(product.availabilityLabel, "Ships in 2 days");
});

test("public products endpoint requires no auth", () => {
  assert.equal(Reflect.getMetadata(IS_PUBLIC_KEY, PublicContentController), true);
});

test("sensitive and internal fields are absent from the public product response", async () => {
  const prisma = new FakePrisma([makeProduct({ slug: "soil-mix" })]);
  const service = new ContentService(prisma);

  const [product] = await service.listPublicProducts();
  const responseKeys = new Set(Object.keys(product));
  const mediaKeys = new Set(Object.keys(product.media[0]));

  for (const field of SENSITIVE_FIELDS) {
    assert.equal(responseKeys.has(field), false, `${field} must not be present on Product`);
  }
  for (const field of ["mimeType", "createdAt", "updatedAt"]) {
    assert.equal(mediaKeys.has(field), false, `${field} must not be present on media`);
  }
});
