const assert = require("node:assert/strict");
const test = require("node:test");
const { METHOD_METADATA, PATH_METADATA } = require("@nestjs/common/constants");
const { plainToInstance } = require("class-transformer");
const { validate } = require("class-validator");
require("reflect-metadata");
require("ts-node/register/transpile-only");

const { Role } = require("@prisma/client");
const { ROLES_KEY } = require("../src/modules/auth/decorators/roles.decorator.ts");
const { AuthController } = require("../src/modules/auth/auth.controller.ts");
const { CategoriesController } = require("../src/modules/categories/categories.controller.ts");
const { ContentAdminController } = require("../src/modules/content/content-admin.controller.ts");
const { ContentService } = require("../src/modules/content/content.service.ts");
const { PublicContentController } = require("../src/modules/content/public-content.controller.ts");
const { CreateProductDto } = require("../src/modules/content/dto/create-product.dto.ts");
const { PlantsController } = require("../src/modules/plants/plants.controller.ts");
const { AdminEnquiriesController } = require("../src/modules/enquiries/admin-enquiries.controller.ts");
const { EnquiriesService } = require("../src/modules/enquiries/enquiries.service.ts");

test("CMS controllers expose the complete authenticated CRUD surface", () => {
  assert.deepEqual(Reflect.getMetadata(ROLES_KEY, ContentAdminController), [Role.ADMIN, Role.MANAGER]);
  const routes = [
    [ContentAdminController, "listProfiles", "public-plant-profiles", 0],
    [ContentAdminController, "deleteProfile", "public-plant-profiles/:id", 3],
    [ContentAdminController, "listProducts", "products", 0],
    [ContentAdminController, "createProduct", "products", 1],
    [ContentAdminController, "updateProduct", "products/:id", 4],
    [ContentAdminController, "deleteProduct", "products/:id", 3],
    [ContentAdminController, "listServices", "services", 0],
    [ContentAdminController, "createService", "services", 1],
    [ContentAdminController, "updateService", "services/:id", 4],
    [ContentAdminController, "deleteService", "services/:id", 3],
    [ContentAdminController, "getSiteSettings", "site-settings", 0],
    [ContentAdminController, "upsertSiteSettings", "site-settings", 2],
    [PublicContentController, "getSiteSettings", "site-settings", 0],
    [CategoriesController, "update", ":id", 4],
    [CategoriesController, "delete", ":id", 3],
    [PlantsController, "update", ":id", 4],
    [PlantsController, "delete", ":id", 3],
    [AuthController, "me", "me", 0],
    [AdminEnquiriesController, "listAssignees", "assignees", 0],
  ];
  for (const [controller, method, path, verb] of routes) {
    assert.equal(Reflect.getMetadata(PATH_METADATA, controller.prototype[method]), path);
    assert.equal(Reflect.getMetadata(METHOD_METADATA, controller.prototype[method]), verb);
  }
});

test("enquiry assignee list is restricted to active admins and managers", async () => {
  let captured;
  const prisma = { user: { findMany: async (args) => { captured = args; return []; } } };
  assert.deepEqual(await new EnquiriesService(prisma).listAssignees(), []);
  assert.deepEqual(captured.where, { status: "ACTIVE", role: { in: ["ADMIN", "MANAGER"] } });
  assert.deepEqual(captured.select, { id:true, name:true, email:true, role:true });
});

test("public site settings exposes only the explicit public fields", async () => {
  let captured;
  const prisma = { siteSettings: { findUnique: async (args) => { captured = args; return null; } } };
  assert.equal(await new ContentService(prisma).getPublicSiteSettings(), null);
  assert.deepEqual(Object.keys(captured.select).sort(), ["address","email","phone","seoDescription","seoTitle","siteName","tagline"]);
});

test("site settings upsert normalizes values and never accepts arbitrary fields", async () => {
  let captured;
  const prisma = { siteSettings: { upsert: async (args) => { captured = args; return args.create; } } };
  await new ContentService(prisma).upsertSiteSettings({ siteName:"  Shivraj Nursery  ", email:"  CMS@Example.COM ", tagline:"  Grow  " });
  assert.equal(captured.create.siteName, "Shivraj Nursery");
  assert.equal(captured.create.email, "cms@example.com");
  assert.equal(captured.create.tagline, "Grow");
  assert.deepEqual(Object.keys(captured.create).sort(), ["address","email","id","phone","seoDescription","seoTitle","siteName","tagline"]);
});

test("product DTO validates authoring fields and rejects internal injection", async () => {
  const valid = plainToInstance(CreateProductDto, { name:"  Potting Mix  ", slug:"potting-mix", type:"POTTING_MIX", mediaAssetIds:["11111111-1111-4111-8111-111111111111"] });
  assert.deepEqual(await validate(valid), []);
  assert.equal(valid.name, "Potting Mix");
  const injected = plainToInstance(CreateProductDto, { name:"Product", slug:"product", createdAt:"2000-01-01", storageKey:"secret" });
  const errors = await validate(injected, { whitelist:true, forbidNonWhitelisted:true });
  assert.deepEqual(errors.map((error) => error.property).sort(), ["createdAt", "storageKey"]);
});
