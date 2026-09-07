const assert = require("node:assert/strict");
const test = require("node:test");
const { NotFoundException, ForbiddenException } = require("@nestjs/common");
const { METHOD_METADATA, PATH_METADATA } = require("@nestjs/common/constants");
const { plainToInstance } = require("class-transformer");
const { validate } = require("class-validator");
require("reflect-metadata");
require("ts-node/register/transpile-only");

const { GalleryCategory, Role } = require("@prisma/client");
const { IS_PUBLIC_KEY } = require("../src/common/decorators/public.decorator.ts");
const { ROLES_KEY } = require("../src/modules/auth/decorators/roles.decorator.ts");
const { RolesGuard } = require("../src/modules/auth/guards/roles.guard.ts");
const {
  ContentAdminController,
} = require("../src/modules/content/content-admin.controller.ts");
const { ContentService } = require("../src/modules/content/content.service.ts");
const {
  CreateGalleryItemDto,
} = require("../src/modules/content/dto/create-gallery-item.dto.ts");
const {
  ListPublicGalleryDto,
} = require("../src/modules/content/dto/list-public-gallery.dto.ts");
const {
  UpdateGalleryItemDto,
} = require("../src/modules/content/dto/update-gallery-item.dto.ts");
const {
  PublicContentController,
} = require("../src/modules/content/public-content.controller.ts");

function applySelect(row, select) {
  const result = {};
  for (const [key, spec] of Object.entries(select)) {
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
  const categoryOrder = Object.values(GalleryCategory);
  return [...rows].sort((a, b) => {
    for (const order of orders) {
      const [field, direction] = Object.entries(order)[0];
      if (a[field] === b[field]) continue;
      const comparison =
        field === "category"
          ? categoryOrder.indexOf(a[field]) - categoryOrder.indexOf(b[field])
          : a[field] > b[field]
            ? 1
            : -1;
      return direction === "desc" ? -comparison : comparison;
    }
    return 0;
  });
}

function matchesWhere(row, where) {
  return Object.entries(where).every(([field, value]) => row[field] === value);
}

const MEDIA_ID = "11111111-1111-4111-8111-111111111111";
const SECOND_MEDIA_ID = "22222222-2222-4222-8222-222222222222";
const GALLERY_ID = "33333333-3333-4333-8333-333333333333";

function makeMedia(overrides = {}) {
  return {
    id: MEDIA_ID,
    url: "https://cdn.example.com/nursery.jpg",
    altText: "Plants at the nursery",
    caption: "Nursery rows",
    mimeType: "image/jpeg",
    width: 1200,
    height: 800,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-02T00:00:00.000Z"),
    storageKey: "private/storage/key",
    bucket: "private-bucket",
    internalSecret: "media-secret",
    ...overrides,
  };
}

function makeGalleryItem(overrides = {}) {
  const mediaAsset = overrides.mediaAsset ?? makeMedia();
  return {
    id: GALLERY_ID,
    title: "Nursery Rows",
    category: GalleryCategory.NURSERY,
    featured: false,
    published: true,
    publishedAt: new Date("2026-01-03T00:00:00.000Z"),
    mediaAssetId: mediaAsset.id,
    mediaAsset,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-02T00:00:00.000Z"),
    internalSecret: "gallery-secret",
    createdBy: "private-user",
    updatedBy: "private-user",
    vendor: "private-vendor",
    ledger: "private-ledger",
    inventory: "private-inventory",
    ...overrides,
  };
}

class FakePrisma {
  constructor(galleryItems = [], mediaAssets = [makeMedia()]) {
    this.galleryRows = galleryItems;
    this.mediaRows = mediaAssets;
    this.galleryItem = {
      findMany: async ({ where = {}, select, orderBy, take }) => {
        let rows = this.galleryRows.filter((row) => matchesWhere(row, where));
        if (orderBy) rows = applyOrderBy(rows, orderBy);
        if (take !== undefined) rows = rows.slice(0, take);
        return rows.map((row) => applySelect(row, select));
      },
      findUnique: async ({ where, select }) => {
        const row = this.galleryRows.find((item) => item.id === where.id);
        return row ? applySelect(row, select) : null;
      },
      create: async ({ data, select }) => {
        const mediaAsset = this.mediaRows.find(
          (media) => media.id === data.mediaAssetId,
        );
        const row = makeGalleryItem({
          id: "44444444-4444-4444-8444-444444444444",
          ...data,
          mediaAsset,
          createdAt: new Date("2026-02-01T00:00:00.000Z"),
          updatedAt: new Date("2026-02-01T00:00:00.000Z"),
        });
        this.galleryRows.push(row);
        return applySelect(row, select);
      },
      update: async ({ where, data, select }) => {
        const index = this.galleryRows.findIndex((item) => item.id === where.id);
        const mediaAssetId = data.mediaAssetId ?? this.galleryRows[index].mediaAssetId;
        const mediaAsset = this.mediaRows.find(
          (media) => media.id === mediaAssetId,
        );
        this.galleryRows[index] = {
          ...this.galleryRows[index],
          ...data,
          mediaAssetId,
          mediaAsset,
          updatedAt: new Date("2026-02-02T00:00:00.000Z"),
        };
        return applySelect(this.galleryRows[index], select);
      },
      delete: async ({ where }) => {
        const index = this.galleryRows.findIndex((item) => item.id === where.id);
        return this.galleryRows.splice(index, 1)[0];
      },
    };
    this.mediaAsset = {
      findUnique: async ({ where, select }) => {
        const row = this.mediaRows.find((media) => media.id === where.id);
        return row ? applySelect(row, select) : null;
      },
    };
  }
}

const PUBLIC_FIELDS = [
  "id",
  "title",
  "category",
  "featured",
  "mediaAsset",
].sort();
const PUBLIC_MEDIA_FIELDS = [
  "id",
  "url",
  "altText",
  "caption",
  "width",
  "height",
].sort();

test("public gallery returns only published items and excludes unpublished items", async () => {
  const prisma = new FakePrisma([
    makeGalleryItem({ id: "published", published: true }),
    makeGalleryItem({ id: "unpublished", published: false, featured: true }),
  ]);

  const result = await new ContentService(prisma).listPublicGallery({});

  assert.deepEqual(result.map((item) => item.id), ["published"]);
});

test("public gallery supports API-friendly category filtering", async () => {
  const prisma = new FakePrisma([
    makeGalleryItem({ id: "nursery", category: GalleryCategory.NURSERY }),
    makeGalleryItem({ id: "garden", category: GalleryCategory.GARDENING }),
  ]);

  const result = await new ContentService(prisma).listPublicGallery({
    category: "Gardening",
  });

  assert.deepEqual(result.map((item) => item.id), ["garden"]);
  assert.equal(result[0].category, "Gardening");
});

test("public gallery supports featured true and false filters", async () => {
  const prisma = new FakePrisma([
    makeGalleryItem({ id: "featured", featured: true }),
    makeGalleryItem({ id: "standard", featured: false }),
  ]);
  const service = new ContentService(prisma);

  assert.deepEqual(
    (await service.listPublicGallery({ featured: true })).map((item) => item.id),
    ["featured"],
  );
  assert.deepEqual(
    (await service.listPublicGallery({ featured: false })).map((item) => item.id),
    ["standard"],
  );
});

test("public gallery ordering is featured desc, category asc, title asc", async () => {
  const prisma = new FakePrisma([
    makeGalleryItem({ id: "garden-z", title: "Zeta", category: GalleryCategory.GARDENING }),
    makeGalleryItem({ id: "farm-b", title: "Beta", category: GalleryCategory.FARM, featured: true }),
    makeGalleryItem({ id: "farm-a", title: "Alpha", category: GalleryCategory.FARM, featured: true }),
    makeGalleryItem({ id: "nursery-a", title: "Alpha", category: GalleryCategory.NURSERY }),
  ]);

  const result = await new ContentService(prisma).listPublicGallery({});

  assert.deepEqual(result.map((item) => item.id), [
    "farm-a",
    "farm-b",
    "nursery-a",
    "garden-z",
  ]);
});

test("public gallery applies the validated limit", async () => {
  const prisma = new FakePrisma([
    makeGalleryItem({ id: "a", title: "A" }),
    makeGalleryItem({ id: "b", title: "B" }),
    makeGalleryItem({ id: "c", title: "C" }),
  ]);

  const result = await new ContentService(prisma).listPublicGallery({ limit: 2 });

  assert.deepEqual(result.map((item) => item.id), ["a", "b"]);
});

test("public gallery returns an authoritative empty array", async () => {
  assert.deepEqual(await new ContentService(new FakePrisma([])).listPublicGallery({}), []);
});

test("public gallery and media shapes are exact allowlists", async () => {
  const [result] = await new ContentService(
    new FakePrisma([makeGalleryItem()]),
  ).listPublicGallery({});

  assert.deepEqual(Object.keys(result).sort(), PUBLIC_FIELDS);
  assert.deepEqual(Object.keys(result.mediaAsset).sort(), PUBLIC_MEDIA_FIELDS);
});

test("polluted gallery records cannot leak private or publication fields", async () => {
  const [result] = await new ContentService(
    new FakePrisma([makeGalleryItem()]),
  ).listPublicGallery({});
  const serialized = JSON.stringify(result);

  for (const token of [
    "internalSecret",
    "gallery-secret",
    "createdBy",
    "updatedBy",
    "storageKey",
    "private/storage/key",
    "bucket",
    "private-bucket",
    "vendor",
    "ledger",
    "inventory",
    "published",
    "publishedAt",
    "createdAt",
    "updatedAt",
    "mediaAssetId",
    "mimeType",
  ]) {
    assert.equal(serialized.includes(token), false, `public response leaked ${token}`);
  }
});

test("public category values are display labels, never raw Prisma enum values", async () => {
  const rows = Object.values(GalleryCategory).map((category, index) =>
    makeGalleryItem({ id: String(index), category }),
  );
  const result = await new ContentService(new FakePrisma(rows)).listPublicGallery({});

  assert.deepEqual(
    result.map((item) => item.category).sort(),
    ["Farm", "Gardening", "Nursery", "Plants"],
  );
});

test("public gallery route is public and registered at gallery", () => {
  assert.equal(Reflect.getMetadata(IS_PUBLIC_KEY, PublicContentController), true);
  assert.equal(
    Reflect.getMetadata(PATH_METADATA, PublicContentController.prototype.listGallery),
    "gallery",
  );
  assert.equal(
    Reflect.getMetadata(METHOD_METADATA, PublicContentController.prototype.listGallery),
    0,
  );
});

test("public query DTO validates display categories, booleans, and capped limits", async () => {
  const valid = plainToInstance(ListPublicGalleryDto, {
    category: "Gardening",
    featured: "true",
    limit: "8",
  });
  assert.deepEqual(await validate(valid), []);
  assert.equal(valid.featured, true);
  assert.equal(valid.limit, 8);

  for (const input of [
    { category: "LANDSCAPING" },
    { featured: "yes" },
    { limit: "0" },
    { limit: "101" },
  ]) {
    const errors = await validate(plainToInstance(ListPublicGalleryDto, input));
    assert.ok(errors.length > 0, `${JSON.stringify(input)} must be rejected`);
  }
});

test("create DTO trims a valid title and rejects invalid inputs", async () => {
  const valid = plainToInstance(CreateGalleryItemDto, {
    title: "  Nursery Rows  ",
    category: GalleryCategory.NURSERY,
    mediaAssetId: MEDIA_ID,
    featured: true,
    published: false,
  });
  assert.deepEqual(await validate(valid), []);
  assert.equal(valid.title, "Nursery Rows");

  const invalid = plainToInstance(CreateGalleryItemDto, {
    title: "   ",
    category: "LANDSCAPING",
    mediaAssetId: "not-a-uuid",
    createdAt: "2026-01-01",
  });
  assert.ok((await validate(invalid)).length >= 3);
});

test("update DTO rejects internal timestamp fields under the global whitelist policy", async () => {
  const dto = plainToInstance(UpdateGalleryItemDto, {
    title: "Updated title",
    createdAt: "1999-01-01T00:00:00.000Z",
    publishedAt: "1999-01-01T00:00:00.000Z",
  });
  const errors = await validate(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });

  assert.deepEqual(
    errors.map((error) => error.property).sort(),
    ["createdAt", "publishedAt"],
  );
});

test("create succeeds with an existing MediaAsset and mirrors publication lifecycle", async () => {
  const prisma = new FakePrisma([]);
  const result = await new ContentService(prisma).createGalleryItem({
    title: "  New Gallery Item  ",
    category: GalleryCategory.PLANTS,
    mediaAssetId: MEDIA_ID,
    featured: true,
    published: true,
  });

  assert.equal(result.title, "New Gallery Item");
  assert.equal(result.mediaAssetId, MEDIA_ID);
  assert.equal(result.published, true);
  assert.ok(result.publishedAt instanceof Date);
});

test("create rejects a nonexistent MediaAsset", async () => {
  const service = new ContentService(new FakePrisma([]));
  await assert.rejects(
    service.createGalleryItem({
      title: "Missing image",
      category: GalleryCategory.FARM,
      mediaAssetId: SECOND_MEDIA_ID,
    }),
    NotFoundException,
  );
});

test("update changes metadata without accepting internal fields", async () => {
  const prisma = new FakePrisma([makeGalleryItem()]);
  const result = await new ContentService(prisma).updateGalleryItem(GALLERY_ID, {
    title: "  Updated title  ",
    category: GalleryCategory.PLANTS,
    featured: true,
    createdAt: new Date("1999-01-01"),
  });

  assert.equal(result.title, "Updated title");
  assert.equal(result.category, GalleryCategory.PLANTS);
  assert.equal(result.featured, true);
  assert.notEqual(result.createdAt.getFullYear(), 1999);
});

test("update replaces MediaAsset only when the replacement exists", async () => {
  const secondMedia = makeMedia({ id: SECOND_MEDIA_ID, url: "https://cdn.example.com/second.jpg" });
  const prisma = new FakePrisma([makeGalleryItem()], [makeMedia(), secondMedia]);
  const service = new ContentService(prisma);

  const result = await service.updateGalleryItem(GALLERY_ID, {
    mediaAssetId: SECOND_MEDIA_ID,
  });
  assert.equal(result.mediaAssetId, SECOND_MEDIA_ID);
  assert.equal(result.mediaAsset.url, "https://cdn.example.com/second.jpg");

  await assert.rejects(
    service.updateGalleryItem(GALLERY_ID, {
      mediaAssetId: "55555555-5555-4555-8555-555555555555",
    }),
    NotFoundException,
  );
});

test("publish and unpublish transitions set and clear publishedAt", async () => {
  const prisma = new FakePrisma([
    makeGalleryItem({ published: false, publishedAt: null }),
  ]);
  const service = new ContentService(prisma);

  const published = await service.updateGalleryItem(GALLERY_ID, {
    published: true,
  });
  assert.equal(published.published, true);
  assert.ok(published.publishedAt instanceof Date);

  const unpublished = await service.updateGalleryItem(GALLERY_ID, {
    published: false,
  });
  assert.equal(unpublished.published, false);
  assert.equal(unpublished.publishedAt, null);
});

test("delete removes only GalleryItem and leaves reusable MediaAsset untouched", async () => {
  const prisma = new FakePrisma([makeGalleryItem()]);
  const service = new ContentService(prisma);

  assert.deepEqual(await service.deleteGalleryItem(GALLERY_ID), {
    id: GALLERY_ID,
    deleted: true,
  });
  assert.equal(prisma.galleryRows.length, 0);
  assert.equal(prisma.mediaRows.length, 1);
  assert.equal(prisma.mediaRows[0].id, MEDIA_ID);
});

test("admin list/detail use explicit authoring fields and missing detail is 404", async () => {
  const service = new ContentService(new FakePrisma([makeGalleryItem()]));
  const [listed] = await service.listGalleryItems();
  const detail = await service.findGalleryItem(GALLERY_ID);

  assert.deepEqual(detail, listed);
  assert.deepEqual(Object.keys(detail).sort(), [
    "category",
    "createdAt",
    "featured",
    "id",
    "mediaAsset",
    "mediaAssetId",
    "published",
    "publishedAt",
    "title",
    "updatedAt",
  ]);
  await assert.rejects(service.findGalleryItem("missing"), NotFoundException);
});

function roleContext(role) {
  return {
    getHandler: () => ContentAdminController.prototype.listGalleryItems,
    getClass: () => ContentAdminController,
    switchToHttp: () => ({
      getRequest: () => ({ user: role ? { role } : undefined }),
    }),
  };
}

test("admin Gallery routes allow ADMIN/MANAGER and deny STAFF or unauthenticated users", () => {
  assert.deepEqual(Reflect.getMetadata(ROLES_KEY, ContentAdminController), [
    Role.ADMIN,
    Role.MANAGER,
  ]);
  const guard = new RolesGuard({
    getAllAndOverride: (key) => {
      if (key === IS_PUBLIC_KEY) return false;
      if (key === ROLES_KEY) {
        return Reflect.getMetadata(ROLES_KEY, ContentAdminController);
      }
      return undefined;
    },
  });

  assert.equal(guard.canActivate(roleContext(Role.ADMIN)), true);
  assert.equal(guard.canActivate(roleContext(Role.MANAGER)), true);
  assert.throws(() => guard.canActivate(roleContext(Role.STAFF)), ForbiddenException);
  assert.throws(() => guard.canActivate(roleContext()), ForbiddenException);
});

test("all five admin Gallery CRUD routes are registered", () => {
  const routes = [
    ["createGalleryItem", "gallery", 1],
    ["listGalleryItems", "gallery", 0],
    ["findGalleryItem", "gallery/:id", 0],
    ["updateGalleryItem", "gallery/:id", 4],
    ["deleteGalleryItem", "gallery/:id", 3],
  ];
  for (const [method, path, requestMethod] of routes) {
    assert.equal(
      Reflect.getMetadata(PATH_METADATA, ContentAdminController.prototype[method]),
      path,
    );
    assert.equal(
      Reflect.getMetadata(METHOD_METADATA, ContentAdminController.prototype[method]),
      requestMethod,
    );
  }
});
