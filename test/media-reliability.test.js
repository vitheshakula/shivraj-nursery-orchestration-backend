// SRN-IMP-09: upload completion reliability with a controlled in-memory S3. No network, no real R2.
const assert = require("node:assert/strict");
const test = require("node:test");
const { ConflictException, NotFoundException, ServiceUnavailableException, UnsupportedMediaTypeException } = require("@nestjs/common");
require("reflect-metadata");
require("ts-node/register/transpile-only");
const { MediaStorageService } = require("../src/modules/media/media-storage.service.ts");
const { MediaService } = require("../src/modules/media/media.service.ts");

const KEY = (ext) => `media/2026/09/22222222-2222-4222-8222-222222222222.${ext}`;
const config = {
  provider: "r2", accountId: "0123456789abcdef0123456789abcdef", accessKeyId: "k", secretAccessKey: "s", region: "auto",
  bucket: "b", endpoint: "https://x.r2.cloudflarestorage.com", publicBaseUrl: "https://media.example.com",
  maxUploadBytes: 10 * 1024 * 1024, uploadExpiresInSeconds: 600,
};
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WEBPVP8 ")]);
const TEXT = Buffer.from("<html><script>alert(1)</script></html>");

class FakeS3 {
  constructor({ type = "image/webp", bytes = WEBP, headError, getError, length = 2048 } = {}) {
    Object.assign(this, { type, bytes, headError, getError, length, commands: [] });
  }
  async send(command) {
    this.commands.push(command);
    const name = command.constructor.name;
    if (name === "HeadObjectCommand") {
      if (this.headError) throw this.headError;
      return { ContentType: this.type, ContentLength: this.length };
    }
    if (name === "GetObjectCommand") {
      if (this.getError) throw this.getError;
      return { Body: { transformToByteArray: async () => new Uint8Array(this.bytes) } };
    }
    return {};
  }
  deletes() { return this.commands.filter((c) => c.constructor.name === "DeleteObjectCommand"); }
}
const storageFor = (s3) => new MediaStorageService(config, s3, async () => "https://signed.example.com/x");
class FakePrisma {
  constructor() { this.rows = []; this.mediaAsset = {
    findUnique: async ({ where }) => this.rows.find((r) => r.storageKey === where.storageKey) ?? null,
    create: async ({ data }) => { const row = { id: "44444444-4444-4444-8444-444444444444", ...data }; this.rows.push(row); return row; },
  }; }
}
const dto = { objectKey: KEY("webp"), altText: "Rows of flowering plants" };

test("a storage permission failure is reported as such, not as a missing object or a generic fault", async () => {
  for (const headError of [{ name: "AccessDenied", $metadata: { httpStatusCode: 403 } }, { name: "Forbidden", $metadata: { httpStatusCode: 403 } }]) {
    const media = new MediaService(new FakePrisma(), storageFor(new FakeS3({ headError })));
    await assert.rejects(media.finalize(dto), (e) => e instanceof ServiceUnavailableException && /denied|permission/i.test(e.message) && !/Unable to inspect/.test(e.message));
  }
  const missing = new MediaService(new FakePrisma(), storageFor(new FakeS3({ headError: { name: "NotFound" } })));
  await assert.rejects(missing.finalize(dto), NotFoundException);
  const generic = new MediaService(new FakePrisma(), storageFor(new FakeS3({ headError: new Error("socket hang up") })));
  await assert.rejects(generic.finalize(dto), (e) => e instanceof ServiceUnavailableException && /Unable to inspect/.test(e.message));
});

test("only the file signature, not the declared type, decides whether an object is an image", async () => {
  for (const [ext, type, bytes] of [["jpg", "image/jpeg", JPEG], ["png", "image/png", PNG], ["webp", "image/webp", WEBP]]) {
    const prisma = new FakePrisma();
    const s3 = new FakeS3({ type, bytes });
    const row = await new MediaService(prisma, storageFor(s3)).finalize({ ...dto, objectKey: KEY(ext) });
    assert.equal(row.mimeType, type);
    assert.equal(s3.deletes().length, 0);
    const range = s3.commands.find((c) => c.constructor.name === "GetObjectCommand").input.Range;
    assert.match(range, /^bytes=0-\d+$/, "only the file header is downloaded");
  }
});

test("an object whose bytes are not the declared image is rejected, never registered, and removed from storage", async () => {
  const cases = [
    ["html declared as webp", "webp", "image/webp", TEXT],
    ["png bytes declared as jpeg", "jpg", "image/jpeg", PNG],
    ["riff that is not webp", "webp", "image/webp", Buffer.concat([Buffer.from("RIFF"), Buffer.from([1, 0, 0, 0]), Buffer.from("WAVEfmt ")])],
    ["empty body", "png", "image/png", Buffer.alloc(0)],
  ];
  for (const [name, ext, type, bytes] of cases) {
    const prisma = new FakePrisma();
    const s3 = new FakeS3({ type, bytes });
    await assert.rejects(new MediaService(prisma, storageFor(s3)).finalize({ ...dto, objectKey: KEY(ext) }), UnsupportedMediaTypeException, name);
    assert.equal(prisma.rows.length, 0, name);
    assert.deepEqual(s3.deletes().map((c) => c.input.Key), [KEY(ext)], `${name}: the rejected object must not be left behind`);
  }
});

test("a read failure while checking the file is a service fault and leaves the object for a retry", async () => {
  const prisma = new FakePrisma();
  const s3 = new FakeS3({ getError: new Error("timeout") });
  await assert.rejects(new MediaService(prisma, storageFor(s3)).finalize(dto), ServiceUnavailableException);
  assert.equal(s3.deletes().length, 0);
  assert.equal(prisma.rows.length, 0);
});

test("completing the same upload twice conflicts without touching the registered object", async () => {
  const prisma = new FakePrisma();
  const s3 = new FakeS3();
  const media = new MediaService(prisma, storageFor(s3));
  await media.finalize(dto);
  const before = s3.commands.length;
  await assert.rejects(media.finalize(dto), ConflictException);
  assert.equal(s3.deletes().length, 0);
  assert.equal(s3.commands.length, before, "a duplicate is refused before any storage call");
});

test("an oversized or mistyped object is removed from storage instead of being orphaned", async () => {
  const big = new FakeS3({ length: config.maxUploadBytes + 1 });
  await assert.rejects(new MediaService(new FakePrisma(), storageFor(big)).finalize(dto));
  assert.equal(big.deletes().length, 1);
  const svg = new FakeS3({ type: "image/svg+xml" });
  await assert.rejects(new MediaService(new FakePrisma(), storageFor(svg)).finalize(dto));
  assert.equal(svg.deletes().length, 1);
});
