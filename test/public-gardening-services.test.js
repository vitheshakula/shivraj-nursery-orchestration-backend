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
  constructor(services) {
    this.gardeningService = {
      findMany: async ({ where, select, orderBy }) => {
        const rows = applyOrderBy(
          this._rows.filter((row) => matchesWhere(row, where)),
          orderBy,
        );
        return rows.map((row) => applySelect(row, select));
      },
    };
    this._rows = services;
  }
}

function makeService(overrides) {
  return {
    id: "internal-uuid",
    slug: "default-slug",
    name: "Default Service",
    shortDescription: "short",
    description: "long description",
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

const PUBLIC_SERVICE_FIELDS = [
  "slug",
  "name",
  "shortDescription",
  "description",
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
  "createdBy",
  "updatedBy",
  "internalSecret",
  "pricing",
  "costPrice",
  "vendor",
  "ledger",
  "inventoryMovement",
  "reconciliation",
];

/* A / B. published-only filter, unpublished excluded */
test("listPublicGardeningServices returns only published services", async () => {
  const prisma = new FakePrisma([
    makeService({ slug: "published-1", published: true }),
    makeService({ slug: "unpublished-1", published: false }),
  ]);
  const service = new ContentService(prisma);

  const result = await service.listPublicGardeningServices();

  assert.deepEqual(
    result.map((s) => s.slug),
    ["published-1"],
  );
});

test("unpublished services are excluded even when featured or alphabetically first", async () => {
  const prisma = new FakePrisma([
    makeService({ slug: "aaron", featured: true, published: false }),
    makeService({ slug: "zeta", featured: false, published: true }),
  ]);
  const service = new ContentService(prisma);

  const result = await service.listPublicGardeningServices();

  assert.deepEqual(
    result.map((s) => s.slug),
    ["zeta"],
  );
});

/* C. ordering: featured desc, then name asc */
test("ordering: featured services first, then name ascending", async () => {
  const prisma = new FakePrisma([
    makeService({ slug: "c-item", name: "Compost Advice", featured: false }),
    makeService({ slug: "a-item", name: "Bed Preparation", featured: true }),
    makeService({ slug: "b-item", name: "Border Planting", featured: false }),
    makeService({ slug: "d-item", name: "Garden Maintenance", featured: true }),
  ]);
  const service = new ContentService(prisma);

  const result = await service.listPublicGardeningServices();

  assert.deepEqual(
    result.map((s) => s.slug),
    ["a-item", "d-item", "b-item", "c-item"],
  );
});

/* D. exact allowlisted top-level shape */
test("public response shape contains only allowlisted fields", async () => {
  const prisma = new FakePrisma([makeService({ slug: "planting-service" })]);
  const service = new ContentService(prisma);

  const [result] = await service.listPublicGardeningServices();

  assert.deepEqual(Object.keys(result).sort(), PUBLIC_SERVICE_FIELDS);
});

/* E. exact media shape */
test("media shape is restricted to id, url, altText, caption, width, height", async () => {
  const prisma = new FakePrisma([makeService({ slug: "planting-service" })]);
  const service = new ContentService(prisma);

  const [result] = await service.listPublicGardeningServices();

  assert.equal(result.media.length, 1);
  assert.deepEqual(Object.keys(result.media[0]).sort(), PUBLIC_MEDIA_FIELDS);
});

/* F. empty table / no published rows -> [] */
test("empty gardening service table returns an empty array", async () => {
  const prisma = new FakePrisma([]);
  const service = new ContentService(prisma);

  const result = await service.listPublicGardeningServices();

  assert.deepEqual(result, []);
});

test("no published services returns an empty array", async () => {
  const prisma = new FakePrisma([makeService({ slug: "hidden", published: false })]);
  const service = new ContentService(prisma);

  const result = await service.listPublicGardeningServices();

  assert.deepEqual(result, []);
});

/* G. values preserved correctly */
test("name, description, featured and media values are returned correctly", async () => {
  const prisma = new FakePrisma([
    makeService({
      slug: "garden-maintenance",
      name: "Garden Maintenance",
      shortDescription: "Regular upkeep for existing gardens.",
      description: "Full seasonal maintenance plan tailored to your garden.",
      featured: true,
      media: [
        {
          id: "media-2",
          url: "https://example.com/maintenance.jpg",
          altText: "Gardener trimming hedges",
          caption: null,
          width: 1024,
          height: 768,
        },
      ],
    }),
  ]);
  const service = new ContentService(prisma);

  const [result] = await service.listPublicGardeningServices();

  assert.equal(result.name, "Garden Maintenance");
  assert.equal(result.shortDescription, "Regular upkeep for existing gardens.");
  assert.equal(
    result.description,
    "Full seasonal maintenance plan tailored to your garden.",
  );
  assert.equal(result.featured, true);
  assert.deepEqual(result.media[0], {
    id: "media-2",
    url: "https://example.com/maintenance.jpg",
    altText: "Gardener trimming hedges",
    caption: null,
    width: 1024,
    height: 768,
  });
});

/* H. @Public() metadata / no-auth route */
test("public services endpoint requires no auth", () => {
  assert.equal(Reflect.getMetadata(IS_PUBLIC_KEY, PublicContentController), true);
});

/* I. sensitive/internal fields absent, even hypothetical future ones */
test("sensitive and internal fields are absent from the public gardening service response", async () => {
  const prisma = new FakePrisma([makeService({ slug: "planting-service" })]);
  const service = new ContentService(prisma);

  const [result] = await service.listPublicGardeningServices();
  const responseKeys = new Set(Object.keys(result));
  const mediaKeys = new Set(Object.keys(result.media[0]));

  for (const field of SENSITIVE_FIELDS) {
    assert.equal(
      responseKeys.has(field),
      false,
      `${field} must not be present on GardeningService`,
    );
  }
  for (const field of ["mimeType", "createdAt", "updatedAt"]) {
    assert.equal(mediaKeys.has(field), false, `${field} must not be present on media`);
  }
});
