const assert = require("node:assert/strict");
const test = require("node:test");
const {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} = require("@nestjs/common");
const { PATH_METADATA } = require("@nestjs/common/constants");
const { plainToInstance } = require("class-transformer");
const { validate } = require("class-validator");
require("reflect-metadata");
require("ts-node/register/transpile-only");

const { Role } = require("@prisma/client");
const {
  IS_PUBLIC_KEY,
} = require("../src/common/decorators/public.decorator.ts");
const {
  ROLES_KEY,
} = require("../src/modules/auth/decorators/roles.decorator.ts");
const { RolesGuard } = require("../src/modules/auth/guards/roles.guard.ts");
const {
  CreateMediaUploadDto,
} = require("../src/modules/media/dto/create-media-upload.dto.ts");
const {
  FinalizeMediaDto,
} = require("../src/modules/media/dto/finalize-media.dto.ts");
const {
  UpdateMediaDto,
} = require("../src/modules/media/dto/update-media.dto.ts");
const { MediaController } = require("../src/modules/media/media.controller.ts");
const {
  loadMediaStorageConfig,
} = require("../src/modules/media/media-storage.config.ts");
const {
  createMediaS3CompatibleClient,
} = require("../src/modules/media/media.module.ts");
const {
  MediaStorageService,
} = require("../src/modules/media/media-storage.service.ts");
const { MediaService } = require("../src/modules/media/media.service.ts");

const MEDIA_ID = "11111111-1111-4111-8111-111111111111";
const OBJECT_UUID = "22222222-2222-4222-8222-222222222222";
const OBJECT_KEY = `media/2026/09/${OBJECT_UUID}.webp`;
const R2_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";

const storageConfig = {
  provider: "r2",
  accountId: R2_ACCOUNT_ID,
  accessKeyId: "test-r2-access-key",
  secretAccessKey: "test-r2-secret-key",
  region: "auto",
  bucket: "test-private-bucket",
  endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  publicBaseUrl: "https://media.example.com",
  maxUploadBytes: 10 * 1024 * 1024,
  uploadExpiresInSeconds: 600,
};

class FakeS3 {
  constructor({ headResult, headError, events } = {}) {
    this.headResult = headResult ?? {
      ContentType: "image/webp",
      ContentLength: 1024,
    };
    this.headError = headError;
    this.commands = [];
    this.events = events;
  }

  async send(command) {
    this.commands.push(command);
    const name = command.constructor.name;
    if (name === "HeadObjectCommand") {
      if (this.headError) throw this.headError;
      return this.headResult;
    }
    if (name === "DeleteObjectCommand") {
      this.events?.push("s3-delete");
      return {};
    }
    if (name === "GetObjectCommand") {
      // A real header for the declared type (IMP-09 verifies file signatures).
      const type = this.headResult.ContentType;
      const bytes =
        type === "image/jpeg"
          ? [0xff, 0xd8, 0xff, 0xe0]
          : type === "image/png"
            ? [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
            : [...Buffer.from("RIFF"), 0, 0, 0, 0, ...Buffer.from("WEBP")];
      return { Body: { transformToByteArray: async () => new Uint8Array(bytes) } };
    }
    return {};
  }
}

function makeStorage(options = {}) {
  const s3 = options.s3 ?? new FakeS3(options);
  const signed = [];
  const signer = async (_client, command, config) => {
    signed.push({ command, config });
    return "https://signed.example.com/short-lived-put";
  };
  return {
    storage: new MediaStorageService(
      options.config ?? storageConfig,
      s3,
      options.signer ?? signer,
    ),
    s3,
    signed,
  };
}

function applySelect(row, select) {
  const result = {};
  for (const [key, spec] of Object.entries(select)) {
    if (spec === true) {
      result[key] = row[key];
      continue;
    }
    const value = row[key];
    result[key] = value == null ? value : applySelect(value, spec.select);
  }
  return result;
}

function makeMedia(overrides = {}) {
  return {
    id: MEDIA_ID,
    url: "https://media.example.com/media/2026/09/existing.webp",
    storageKey: "media/2026/09/33333333-3333-4333-8333-333333333333.webp",
    altText: "Nursery plants",
    caption: "Rows of plants",
    mimeType: "image/webp",
    width: 1200,
    height: 800,
    createdAt: new Date("2026-09-01T00:00:00.000Z"),
    updatedAt: new Date("2026-09-02T00:00:00.000Z"),
    internalSecret: "private-secret",
    bucket: "private-bucket",
    r2AccessKey: "must-not-leak",
    r2SecretAccessKey: "must-not-leak-either",
    vendor: "private-vendor",
    ledger: "private-ledger",
    _count: {
      publicPlantProfiles: 0,
      products: 0,
      gardeningServices: 0,
      galleryItems: 0,
    },
    ...overrides,
  };
}

class FakePrisma {
  constructor(rows = [], events = []) {
    this.rows = rows;
    this.events = events;
    this.$transaction = async (work) => work(this);
    this.mediaAsset = {
      findUnique: async ({ where, select }) => {
        const row = this.rows.find((item) =>
          where.id !== undefined
            ? item.id === where.id
            : item.storageKey === where.storageKey,
        );
        return row ? applySelect(row, select) : null;
      },
      create: async ({ data, select }) => {
        if (this.rows.some((row) => row.storageKey === data.storageKey)) {
          throw { code: "P2002" };
        }
        const row = makeMedia({
          id: "44444444-4444-4444-8444-444444444444",
          ...data,
          createdAt: new Date("2026-09-03T00:00:00.000Z"),
          updatedAt: new Date("2026-09-03T00:00:00.000Z"),
        });
        this.rows.push(row);
        return applySelect(row, select);
      },
      findMany: async ({ select }) =>
        this.rows.map((row) => applySelect(row, select)),
      update: async ({ where, data, select }) => {
        const index = this.rows.findIndex((item) => item.id === where.id);
        this.rows[index] = {
          ...this.rows[index],
          ...data,
          updatedAt: new Date("2026-09-04T00:00:00.000Z"),
        };
        return applySelect(this.rows[index], select);
      },
      delete: async ({ where }) => {
        this.events.push("db-delete");
        const index = this.rows.findIndex((item) => item.id === where.id);
        return this.rows.splice(index, 1)[0];
      },
    };
  }
}

function configService(values) {
  return { get: (key) => values[key] };
}

test("storage config accepts R2 settings and derives its S3-compatible endpoint", () => {
  const config = loadMediaStorageConfig(
    configService({
      MEDIA_STORAGE_PROVIDER: "r2",
      MEDIA_R2_ACCOUNT_ID: R2_ACCOUNT_ID,
      MEDIA_R2_ACCESS_KEY_ID: "test-r2-access-key",
      MEDIA_R2_SECRET_ACCESS_KEY: "test-r2-secret-key",
      MEDIA_R2_BUCKET: "private-test-bucket",
      MEDIA_R2_PUBLIC_BASE_URL: "https://media.example.com///",
    }),
  );

  assert.equal(config.provider, "r2");
  assert.equal(config.region, "auto");
  assert.equal(
    config.endpoint,
    `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  );
  assert.equal(config.publicBaseUrl, "https://media.example.com");
  assert.equal(config.maxUploadBytes, 10 * 1024 * 1024);
  assert.equal(config.uploadExpiresInSeconds, 600);
});

test("storage config accepts an explicit HTTPS R2 endpoint override", () => {
  const config = loadMediaStorageConfig(
    configService({
      MEDIA_STORAGE_PROVIDER: "r2",
      MEDIA_R2_ACCOUNT_ID: R2_ACCOUNT_ID,
      MEDIA_R2_ACCESS_KEY_ID: "test-r2-access-key",
      MEDIA_R2_SECRET_ACCESS_KEY: "test-r2-secret-key",
      MEDIA_R2_BUCKET: "private-test-bucket",
      MEDIA_R2_ENDPOINT: "https://r2-emulator.example///",
      MEDIA_R2_PUBLIC_BASE_URL: "https://media.example.com",
    }),
  );

  assert.equal(config.endpoint, "https://r2-emulator.example");
});

test("storage config rejects missing R2 fields, unsafe origins, and invalid limits", () => {
  const base = {
    MEDIA_STORAGE_PROVIDER: "r2",
    MEDIA_R2_ACCOUNT_ID: R2_ACCOUNT_ID,
    MEDIA_R2_ACCESS_KEY_ID: "test-r2-access-key",
    MEDIA_R2_SECRET_ACCESS_KEY: "test-r2-secret-key",
    MEDIA_R2_BUCKET: "private-test-bucket",
    MEDIA_R2_PUBLIC_BASE_URL: "https://media.example.com",
  };
  for (const override of [
    { MEDIA_STORAGE_PROVIDER: "s3" },
    { MEDIA_R2_ACCOUNT_ID: "" },
    { MEDIA_R2_ACCOUNT_ID: "not-an-account-id" },
    { MEDIA_R2_ACCESS_KEY_ID: "" },
    { MEDIA_R2_SECRET_ACCESS_KEY: "" },
    { MEDIA_R2_BUCKET: "" },
    { MEDIA_R2_PUBLIC_BASE_URL: "http://media.example.com" },
    { MEDIA_R2_PUBLIC_BASE_URL: "not-a-url" },
    { MEDIA_R2_PUBLIC_BASE_URL: "https://media.example.com?token=unsafe" },
    { MEDIA_R2_PUBLIC_BASE_URL: "https://pub-example.r2.dev" },
    { MEDIA_MAX_UPLOAD_BYTES: "0" },
    { MEDIA_MAX_UPLOAD_BYTES: "10.5" },
    { MEDIA_R2_ENDPOINT: "not-a-url" },
    { MEDIA_R2_ENDPOINT: "http://localhost:9000" },
  ]) {
    assert.throws(() =>
      loadMediaStorageConfig(configService({ ...base, ...override })),
    );
  }
});

test("R2 client uses the derived endpoint, auto region, and configured credentials", async () => {
  const client = createMediaS3CompatibleClient(storageConfig);
  const endpoint = await client.config.endpoint();
  const credentials = await client.config.credentials();

  assert.equal(endpoint.protocol, "https:");
  assert.equal(endpoint.hostname, `${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`);
  assert.equal(await client.config.region(), "auto");
  assert.equal(credentials.accessKeyId, storageConfig.accessKeyId);
  assert.equal(credentials.secretAccessKey, storageConfig.secretAccessKey);
  assert.equal(
    await client.config.requestChecksumCalculation(),
    "WHEN_REQUIRED",
  );
  assert.equal(
    await client.config.responseChecksumValidation(),
    "WHEN_REQUIRED",
  );
  client.destroy();
});

test("R2 presigned upload keeps a server-generated key, Content-Type, and 600-second expiry", async () => {
  const { storage, signed } = makeStorage();
  const result = await storage.createPresignedUpload("image/webp", 4096);
  const input = signed[0].command.input;

  assert.match(
    result.objectKey,
    /^media\/\d{4}\/(0[1-9]|1[0-2])\/[0-9a-f-]{36}\.webp$/,
  );
  assert.equal(result.uploadUrl, "https://signed.example.com/short-lived-put");
  assert.equal(result.method, "PUT");
  assert.deepEqual(result.headers, { "Content-Type": "image/webp" });
  assert.equal(result.expiresIn, 600);
  assert.ok(result.expiresIn >= 300 && result.expiresIn <= 900);
  assert.equal(
    JSON.stringify(result).includes(storageConfig.accessKeyId),
    false,
  );
  assert.equal(
    JSON.stringify(result).includes(storageConfig.secretAccessKey),
    false,
  );
  assert.equal(input.Bucket, "test-private-bucket");
  assert.equal(input.ContentType, "image/webp");
  assert.equal(input.ContentLength, 4096);
  assert.equal("ACL" in input, false);
});

test("caller filename and traversal cannot control the generated object key", async () => {
  const { storage } = makeStorage();
  const service = new MediaService(new FakePrisma(), storage);
  const result = await service.requestUpload({
    fileName: "../../private/evil.webp",
    contentType: "image/png",
    size: 100,
  });

  assert.equal(result.objectKey.includes("evil"), false);
  assert.equal(result.objectKey.includes(".."), false);
  assert.match(result.objectKey, /^media\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.png$/);
});

test("invalid, SVG, zero-size, and oversized upload requests are rejected", async () => {
  const { storage } = makeStorage();
  await assert.rejects(
    storage.createPresignedUpload("application/octet-stream", 100),
    UnsupportedMediaTypeException,
  );
  await assert.rejects(
    storage.createPresignedUpload("image/svg+xml", 100),
    UnsupportedMediaTypeException,
  );
  await assert.rejects(
    storage.createPresignedUpload("image/jpeg", 0),
    BadRequestException,
  );
  await assert.rejects(
    storage.createPresignedUpload(
      "image/jpeg",
      storageConfig.maxUploadBytes + 1,
    ),
    PayloadTooLargeException,
  );
});

test("upload DTO rejects disallowed MIME, SVG, and zero size", async () => {
  for (const input of [
    { fileName: "x.bin", contentType: "application/octet-stream", size: 1 },
    { fileName: "x.svg", contentType: "image/svg+xml", size: 1 },
    { fileName: "x.jpg", contentType: "image/jpeg", size: 0 },
  ]) {
    const errors = await validate(plainToInstance(CreateMediaUploadDto, input));
    assert.ok(errors.length > 0);
  }
});

test("managed key validation rejects foreign, absolute, and encoded traversal keys", () => {
  const { storage } = makeStorage();
  for (const key of [
    "other/file.webp",
    "/media/file.webp",
    "media/../secret.webp",
    "media/%2e%2e/secret.webp",
    "media/2026/09/not-a-uuid.webp",
    "media/2026/09/22222222-2222-4222-8222-222222222222.svg",
  ]) {
    assert.throws(() => storage.assertOwnedObjectKey(key), BadRequestException);
  }
});

test("finalize HEAD-verifies object and stores a server-built HTTPS canonical URL", async () => {
  const { storage, s3 } = makeStorage();
  const prisma = new FakePrisma();
  const result = await new MediaService(prisma, storage).finalize({
    objectKey: OBJECT_KEY,
    altText: "  New nursery image  ",
    caption: "  A caption  ",
    width: 1600,
    height: 900,
    url: "https://attacker.example/ignored.webp",
    mimeType: "image/svg+xml",
  });

  assert.equal(s3.commands[0].constructor.name, "HeadObjectCommand");
  assert.equal(s3.commands[0].input.Key, OBJECT_KEY);
  assert.equal(result.url, `https://media.example.com/${OBJECT_KEY}`);
  assert.equal(result.storageKey, OBJECT_KEY);
  assert.equal(result.mimeType, "image/webp");
  assert.equal(result.altText, "New nursery image");
  assert.equal(result.caption, "A caption");
});

test("finalize rejects missing, oversized, or disallowed HEAD metadata", async () => {
  const missing = makeStorage({
    s3: new FakeS3({ headError: { name: "NotFound" } }),
  });
  await assert.rejects(
    new MediaService(new FakePrisma(), missing.storage).finalize({
      objectKey: OBJECT_KEY,
      altText: "Missing object",
    }),
    NotFoundException,
  );

  const oversized = makeStorage({
    s3: new FakeS3({
      headResult: {
        ContentType: "image/webp",
        ContentLength: storageConfig.maxUploadBytes + 1,
      },
    }),
  });
  await assert.rejects(
    new MediaService(new FakePrisma(), oversized.storage).finalize({
      objectKey: OBJECT_KEY,
      altText: "Oversized object",
    }),
    PayloadTooLargeException,
  );

  const disallowed = makeStorage({
    s3: new FakeS3({
      headResult: { ContentType: "image/svg+xml", ContentLength: 100 },
    }),
  });
  await assert.rejects(
    new MediaService(new FakePrisma(), disallowed.storage).finalize({
      objectKey: OBJECT_KEY,
      altText: "SVG object",
    }),
    UnsupportedMediaTypeException,
  );

  const mismatched = makeStorage({
    s3: new FakeS3({
      headResult: { ContentType: "image/jpeg", ContentLength: 100 },
    }),
  });
  await assert.rejects(
    new MediaService(new FakePrisma(), mismatched.storage).finalize({
      objectKey: OBJECT_KEY,
      altText: "Mismatched object",
    }),
    BadRequestException,
  );
});

test("finalize DTO requires alt text and rejects arbitrary URL/MIME fields", async () => {
  const dto = plainToInstance(FinalizeMediaDto, {
    objectKey: OBJECT_KEY,
    altText: "   ",
    url: "https://attacker.example/image.webp",
    mimeType: "image/svg+xml",
  });
  const errors = await validate(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });

  assert.deepEqual(errors.map((error) => error.property).sort(), [
    "altText",
    "mimeType",
    "url",
  ]);
});

test("duplicate storageKey finalization is rejected safely", async () => {
  const { storage } = makeStorage();
  const prisma = new FakePrisma([makeMedia({ storageKey: OBJECT_KEY })]);
  await assert.rejects(
    new MediaService(prisma, storage).finalize({
      objectKey: OBJECT_KEY,
      altText: "Duplicate",
    }),
    ConflictException,
  );
});

test("admin list returns an exact metadata allowlist with no polluted fields", async () => {
  const { storage } = makeStorage();
  const [result] = await new MediaService(
    new FakePrisma([makeMedia()]),
    storage,
  ).list();

  assert.deepEqual(Object.keys(result).sort(), [
    "altText",
    "caption",
    "createdAt",
    "height",
    "id",
    "mimeType",
    "storageKey",
    "updatedAt",
    "url",
    "width",
  ]);
  const serialized = JSON.stringify(result);
  for (const token of [
    "internalSecret",
    "private-secret",
    "bucket",
    "private-bucket",
    "r2AccessKey",
    "r2SecretAccessKey",
    "must-not-leak",
    "vendor",
    "ledger",
    "_count",
  ]) {
    assert.equal(serialized.includes(token), false, `${token} leaked`);
  }
});

test("admin detail returns 404 for missing media", async () => {
  const { storage } = makeStorage();
  await assert.rejects(
    new MediaService(new FakePrisma(), storage).findOne(MEDIA_ID),
    NotFoundException,
  );
});

test("metadata update cannot mutate URL, storage key, MIME, or timestamps", async () => {
  const { storage } = makeStorage();
  const prisma = new FakePrisma([makeMedia()]);
  const service = new MediaService(prisma, storage);
  const result = await service.update(MEDIA_ID, {
    altText: "  Updated alt  ",
    caption: "",
    width: 900,
    url: "https://attacker.example/replaced.webp",
    storageKey: "media/attacker.webp",
    mimeType: "image/svg+xml",
    createdAt: new Date("1999-01-01"),
  });

  assert.equal(result.altText, "Updated alt");
  assert.equal(result.caption, null);
  assert.equal(result.width, 900);
  assert.equal(result.url, makeMedia().url);
  assert.equal(result.storageKey, makeMedia().storageKey);
  assert.equal(result.mimeType, "image/webp");
  assert.notEqual(result.createdAt.getFullYear(), 1999);

  const pollutedDto = plainToInstance(UpdateMediaDto, {
    altText: "Updated",
    url: "https://attacker.example/replaced.webp",
    storageKey: "foreign",
    mimeType: "image/svg+xml",
  });
  const errors = await validate(pollutedDto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  assert.deepEqual(errors.map((error) => error.property).sort(), [
    "mimeType",
    "storageKey",
    "url",
  ]);
});

test("referenced MediaAsset deletion is rejected before DB or S3 deletion", async () => {
  for (const relation of [
    "publicPlantProfiles",
    "products",
    "gardeningServices",
    "galleryItems",
  ]) {
    const events = [];
    const s3 = new FakeS3({ events });
    const { storage } = makeStorage({ s3 });
    const counts = {
      publicPlantProfiles: 0,
      products: 0,
      gardeningServices: 0,
      galleryItems: 0,
      [relation]: 1,
    };
    const prisma = new FakePrisma([makeMedia({ _count: counts })], events);

    await assert.rejects(
      new MediaService(prisma, storage).delete(MEDIA_ID),
      ConflictException,
    );
    assert.deepEqual(events, [], `${relation} reference must block deletion`);
    assert.equal(prisma.rows.length, 1);
  }
});

test("unreferenced managed deletion removes DB metadata then the owned S3 object", async () => {
  const events = [];
  const s3 = new FakeS3({ events });
  const { storage } = makeStorage({ s3 });
  const prisma = new FakePrisma([makeMedia()], events);

  assert.deepEqual(await new MediaService(prisma, storage).delete(MEDIA_ID), {
    id: MEDIA_ID,
    deleted: true,
  });
  assert.deepEqual(events, ["db-delete", "s3-delete"]);
  assert.equal(prisma.rows.length, 0);
  assert.equal(s3.commands.at(-1).input.Key, makeMedia().storageKey);
});

test("legacy null-storageKey deletion removes metadata without any S3 delete", async () => {
  const events = [];
  const s3 = new FakeS3({ events });
  const { storage } = makeStorage({ s3 });
  const prisma = new FakePrisma([makeMedia({ storageKey: null })], events);

  await new MediaService(prisma, storage).delete(MEDIA_ID);

  assert.deepEqual(events, ["db-delete"]);
  assert.equal(s3.commands.length, 0);
});

function roleContext(role) {
  return {
    getHandler: () => MediaController.prototype.requestUpload,
    getClass: () => MediaController,
    switchToHttp: () => ({
      getRequest: () => ({ user: role ? { role } : undefined }),
    }),
  };
}

test("media endpoints allow ADMIN/MANAGER and deny STAFF or unauthenticated users", () => {
  assert.deepEqual(Reflect.getMetadata(ROLES_KEY, MediaController), [
    Role.ADMIN,
    Role.MANAGER,
  ]);
  assert.equal(Reflect.getMetadata(IS_PUBLIC_KEY, MediaController), undefined);
  assert.equal(
    Reflect.getMetadata(PATH_METADATA, MediaController.prototype.requestUpload),
    "uploads",
  );

  const guard = new RolesGuard({
    getAllAndOverride: (key) => {
      if (key === IS_PUBLIC_KEY) return false;
      if (key === ROLES_KEY)
        return Reflect.getMetadata(ROLES_KEY, MediaController);
      return undefined;
    },
  });
  assert.equal(guard.canActivate(roleContext(Role.ADMIN)), true);
  assert.equal(guard.canActivate(roleContext(Role.MANAGER)), true);
  assert.throws(
    () => guard.canActivate(roleContext(Role.STAFF)),
    ForbiddenException,
  );
  assert.throws(() => guard.canActivate(roleContext()), ForbiddenException);
});
