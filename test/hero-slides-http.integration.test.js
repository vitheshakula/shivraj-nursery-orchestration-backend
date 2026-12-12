// HTTP contract for the hero carousel, public and admin, using the real
// AppModule, guards, validation pipe and `configureApp` wiring.
//
// Isolation (as in auth-http.integration.test.js): PrismaService is replaced by
// an in-memory fake, the app loads from an empty temp directory so the
// repository .env is never read, and all configuration is placeholder data.
// Real transaction and constraint behaviour is covered by hero-slides.db.test.js.
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { randomUUID } = require("node:crypto");
require("reflect-metadata");
require("ts-node/register/transpile-only");

const ROOT = path.resolve(__dirname, "..");
const originalCwd = process.cwd();
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "hero-http-"));

Object.assign(process.env, {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://unused:unused@127.0.0.1:9/never_connected",
  JWT_SECRET: "integration-test-only-secret-0123456789abcdef",
  CORS_ORIGINS: "http://localhost:3000",
  MEDIA_STORAGE_PROVIDER: "r2",
  MEDIA_R2_ACCOUNT_ID: "0".repeat(32),
  MEDIA_R2_ACCESS_KEY_ID: "test-only",
  MEDIA_R2_SECRET_ACCESS_KEY: "test-only",
  MEDIA_R2_BUCKET: "test-only",
  MEDIA_R2_PUBLIC_BASE_URL: "https://media.example.test",
});

// ---- in-memory data layer -----------------------------------------------------

const user = (role, status = "ACTIVE") => ({
  id: randomUUID(),
  name: role,
  email: `${role.toLowerCase()}-${status.toLowerCase()}@example.test`,
  role,
  status,
  lastActiveAt: new Date(),
});
const USERS = {
  admin: user("ADMIN"),
  manager: user("MANAGER"),
  staff: user("STAFF"),
  disabled: user("ADMIN", "DISABLED"),
};

const asset = (altText) => {
  const id = randomUUID();
  return {
    id,
    url: `https://media.example.test/${id}.webp`,
    altText,
    caption: null,
    width: 2000,
    height: 1500,
    mimeType: "image/webp",
    storageKey: null,
  };
};
const MEDIA = Array.from({ length: 9 }, (_, i) => asset(`Rows of nursery plants, view ${i + 1}`));
const [A, B, C] = MEDIA.map((m) => m.id);
const WEAK_ALT = [null, "", "   ", "photo", "IMG_1234", "DSC0001", "test test", "nursery.jpg", "2026-11-25"].map(asset);
const ALL_MEDIA = [...MEDIA, ...WEAK_ALT];

const db = { slides: [], fail: null, writes: [], mediaWrites: [] };

function pick(row, select) {
  const out = {};
  for (const [key, spec] of Object.entries(select)) {
    out[key] = spec === true || row[key] == null ? row[key] : pick(row[key], spec.select);
  }
  return out;
}

class FakePrismaService {
  constructor() {
    this.user = {
      findUnique: async ({ where }) => Object.values(USERS).find((u) => u.id === where.id) ?? null,
      update: async () => ({}),
    };
    this.mediaAsset = {
      findMany: async ({ where, select }) =>
        ALL_MEDIA.filter((m) => where.id.in.includes(m.id)).map((m) => pick(m, select)),
      findUnique: async ({ where }) => {
        const media = ALL_MEDIA.find((m) => m.id === where.id);
        if (!media) return null;
        const slide = db.slides.find((s) => s.mediaAssetId === media.id);
        return {
          ...media,
          _count: { publicPlantProfiles: 0, products: 0, gardeningServices: 0, galleryItems: 0 },
          heroSlide: slide ? { id: slide.id } : null,
        };
      },
      update: async () => db.mediaWrites.push("update"),
      delete: async () => db.mediaWrites.push("delete"),
    };
    this.heroSlide = {
      findMany: async ({ where = {}, select }) => {
        if (db.fail) throw db.fail;
        return db.slides
          .filter((s) => Object.entries(where).every(([k, v]) => s[k] === v))
          .sort((a, b) => a.sortOrder - b.sortOrder)
          .map((s) => pick({ ...s, mediaAsset: ALL_MEDIA.find((m) => m.id === s.mediaAssetId) }, select));
      },
      deleteMany: async () => {
        db.writes.push("deleteMany");
        db.slides = [];
      },
      createMany: async ({ data }) => {
        db.writes.push("createMany");
        db.slides.push(...data.map((row) => ({ id: randomUUID(), ...row })));
      },
    };
  }
  async $queryRaw() {
    db.writes.push("lock");
    return [{ locked: 1 }];
  }
  async $transaction(work) {
    return work(this);
  }
}

{
  const filename = require.resolve(path.join(ROOT, "src", "config", "prisma.service.ts"));
  const fake = new Module(filename);
  fake.filename = filename;
  fake.loaded = true;
  fake.exports = { PrismaService: FakePrismaService };
  require.cache[filename] = fake;
}

process.chdir(sandbox);
const { NestFactory } = require("@nestjs/core");
const { JwtService } = require("@nestjs/jwt");
const { AppModule } = require(path.join(ROOT, "src", "app.module.ts"));
const { configureApp } = require(path.join(ROOT, "src", "app.setup.ts"));
process.chdir(originalCwd);

let app;
let baseUrl;
const tokens = {};

test.before(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  baseUrl = await app.getUrl();
  const jwt = app.get(JwtService, { strict: false });
  for (const [key, u] of Object.entries(USERS)) {
    tokens[key] = jwt.sign({ sub: u.id, email: u.email, role: u.role, name: u.name });
  }
});

test.after(async () => {
  await app?.close();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

test.beforeEach(() => {
  db.slides = [];
  db.fail = null;
  db.writes = [];
  db.mediaWrites = [];
});

let client = 0;
async function call(method, route, { as, token = tokens[as], body, raw } = {}) {
  client += 1;
  const headers = { "cf-connecting-ip": `198.51.100.${client % 250}` };
  if (body !== undefined || raw !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: response.status, text, json };
}

const ADMIN_ROUTE = "/api/admin/content/hero-slides";
const adminList = (as = "admin") => call("GET", ADMIN_ROUTE, { as });
const revisionNow = async () => (await adminList()).json.data.revision;
const put = (revision, slides, as = "admin") =>
  call("PUT", ADMIN_ROUTE, { as, body: { revision, slides } });
const publish = async (slides, as = "admin") => put(await revisionNow(), slides, as);
const publicList = () => call("GET", "/api/public/hero-slides");
const on = (mediaAssetId, extra = {}) => ({ mediaAssetId, enabled: true, ...extra });
const order = (res) => res.json.data.slides.map((s) => s.mediaAssetId);

// Publishes one known slide, then proves a bad request leaves it untouched.
async function assertRejected(body, status, message) {
  db.slides = [{ id: "kept", mediaAssetId: A, sortOrder: 0, enabled: true, focalX: 0.5, focalY: 0.5 }];
  const revision = await revisionNow();
  db.writes = [];
  const before = JSON.stringify(db.slides);
  const isObject = body && !Array.isArray(body);
  const res = await call("PUT", ADMIN_ROUTE, { as: "admin", body: isObject ? { revision, ...body } : body });
  const label = `${JSON.stringify(body)?.slice(0, 160)} -> ${res.status} ${res.text}`;
  assert.equal(res.status, status, label);
  assert.equal(res.json.success, false, label);
  if (message) assert.match(res.json.message, message, label);
  assert.equal(JSON.stringify(db.slides), before, label);
  assert.ok(!db.writes.includes("deleteMany") && !db.writes.includes("createMany"), label);
}

// ---- public endpoint ----------------------------------------------------------

test("an anonymous visitor gets the empty carousel in the standard envelope", async () => {
  const res = await publicList();
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { success: true, code: "OK", message: "OK", data: [] });
});

test("an anonymous visitor gets mapped slides", async () => {
  db.slides = [{ id: "slide-1", mediaAssetId: A, sortOrder: 0, enabled: true, focalX: 0.5, focalY: 0.25 }];
  const res = await publicList();
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.data, [
    {
      id: "slide-1",
      imageUrl: MEDIA[0].url,
      alt: MEDIA[0].altText,
      caption: null,
      width: 2000,
      height: 1500,
      focalPoint: { x: 0.5, y: 0.25 },
    },
  ]);
});

test("a database failure returns a generic 500 without internal details", async () => {
  db.fail = new Error("simulated outage: host=db.internal password=hunter2");
  const res = await publicList();
  assert.equal(res.status, 500);
  assert.deepEqual(res.json, {
    success: false,
    code: "INTERNAL_SERVER_ERROR",
    message: "Internal server error",
  });
  assert.ok(!res.text.includes("hunter2"));
});

test("hero slides expose no public or anonymous write route", async () => {
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    assert.equal((await call(method, "/api/public/hero-slides")).status, 404, method);
  }
});

// ---- authentication and authorization -----------------------------------------

test("anonymous, invalid-token and disabled-account requests are rejected with 401", async () => {
  for (const method of ["GET", "PUT"]) {
    const body = method === "PUT" ? { slides: [] } : undefined;
    for (const options of [{}, { token: "not-a-token" }, { as: "disabled" }]) {
      const res = await call(method, ADMIN_ROUTE, { ...options, body });
      assert.equal(res.status, 401, `${method} ${JSON.stringify(options)}`);
    }
  }
  assert.deepEqual(db.writes, []);
});

test("an authenticated STAFF user is rejected with 403", async () => {
  assert.equal((await adminList("staff")).status, 403);
  assert.equal((await publish([on(A)], "staff")).status, 403);
  assert.deepEqual(db.writes, []);
});

test("ADMIN and MANAGER can both read and publish", async () => {
  for (const as of ["admin", "manager"]) {
    assert.equal((await adminList(as)).status, 200, as);
    assert.equal((await publish([on(A)], as)).status, 200, as);
  }
});

test("the account decides the role, not the token, and expired tokens are refused", async () => {
  const jwt = app.get(JwtService, { strict: false });
  const claims = (u, role = u.role) => ({ sub: u.id, email: u.email, role, name: u.name });

  const stale = jwt.sign(claims(USERS.staff, "ADMIN")); // demoted after the token was issued
  assert.equal((await call("PUT", ADMIN_ROUTE, { token: stale, body: { slides: [] } })).status, 403);

  const expired = jwt.sign(claims(USERS.admin), { expiresIn: -60 });
  assert.equal((await call("PUT", ADMIN_ROUTE, { token: expired, body: { slides: [] } })).status, 401);
  assert.deepEqual(db.writes, []);
});

// ---- reading ------------------------------------------------------------------

test("the admin list of an empty carousel is an empty list", async () => {
  const res = await adminList();
  const { revision, ...rest } = res.json.data;
  assert.match(revision, /^[0-9a-f]{64}$/);
  assert.deepEqual(rest, { slides: [] });
  assert.equal(res.json.success, true);
});

test("the admin list includes disabled slides with exactly the management fields", async () => {
  db.slides = [
    { id: "second", mediaAssetId: B, sortOrder: 1, enabled: false, focalX: 0, focalY: 1 },
    { id: "first", mediaAssetId: A, sortOrder: 0, enabled: true, focalX: 0.5, focalY: 0.5 },
  ];
  const { slides } = (await adminList()).json.data;
  assert.deepEqual(slides.map((s) => s.id), ["first", "second"]);
  assert.deepEqual(slides[1], {
    id: "second",
    mediaAssetId: B,
    sortOrder: 1,
    enabled: false,
    imageUrl: MEDIA[1].url,
    alt: MEDIA[1].altText,
    caption: null,
    focalPoint: { x: 0, y: 1 },
  });
});

// ---- publishing ---------------------------------------------------------------

test("publishing stores array order and defaults new slides to disabled and centred", async () => {
  const res = await publish([{ mediaAssetId: C }, on(A, { focalPoint: { x: 0, y: 1 } })]);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(
    res.json.data.slides.map((s) => [s.mediaAssetId, s.sortOrder, s.enabled, s.focalPoint]),
    [
      [C, 0, false, { x: 0.5, y: 0.5 }],
      [A, 1, true, { x: 0, y: 1 }],
    ],
  );
  assert.deepEqual(db.writes, ["lock", "deleteMany", "createMany"]);
});

test("republishing reorders, toggles, removes and updates the public carousel", async () => {
  await publish([on(A), on(B), on(C)]);
  assert.deepEqual((await publicList()).json.data.map((s) => s.imageUrl), [MEDIA[0].url, MEDIA[1].url, MEDIA[2].url]);

  const res = await publish([on(C), { mediaAssetId: A, enabled: false }]);
  assert.deepEqual(order(res), [C, A]);
  assert.deepEqual((await publicList()).json.data.map((s) => s.imageUrl), [MEDIA[2].url]);

  const enabled = await publish([on(C), on(A)]);
  assert.equal(enabled.status, 200);
  assert.equal((await publicList()).json.data.length, 2);
  assert.deepEqual(db.mediaWrites, [], "publishing must never change or delete media");
});

test("an empty list clears the carousel", async () => {
  await publish([on(A)]);
  const res = await publish([]);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json.data.slides, []);
  assert.deepEqual((await publicList()).json.data, []);
});

test("eight slides are accepted and nine are rejected", async () => {
  assert.equal((await publish(MEDIA.slice(0, 8).map((m) => on(m.id)))).status, 200);
  await assertRejected({ slides: MEDIA.map((m) => on(m.id)) }, 400, /8/);
});

// ---- validation ---------------------------------------------------------------

test("duplicate media assets are rejected", async () => {
  await assertRejected({ slides: [on(B), on(C), on(B)] }, 400, /repeat/);
});

test("missing media is rejected with the slide position", async () => {
  await assertRejected({ slides: [on(B), on(randomUUID())] }, 404, /slide 2/);
  await assertRejected({ slides: [{ mediaAssetId: randomUUID() }] }, 404, /slide 1/);
});

test("enabled slides need meaningful alternative text; disabled ones do not", async () => {
  for (const media of WEAK_ALT) {
    await assertRejected({ slides: [on(B), on(media.id)] }, 400, /slide 2.*alternative text/);
  }
  const res = await publish(WEAK_ALT.slice(0, 8).map((m) => ({ mediaAssetId: m.id })));
  assert.equal(res.status, 200, res.text);
});

test("short and non-Latin descriptions count as meaningful", async () => {
  for (const altText of ["Fern", "గులాబీ మొక్కలు", "गुलाब के पौधे"]) {
    const media = asset(altText);
    ALL_MEDIA.push(media);
    assert.equal((await publish([on(media.id)])).status, 200, altText);
  }
});

test("focal coordinates must be two numbers from 0 to 1", async () => {
  for (const focalPoint of [
    { x: -0.1, y: 0.5 },
    { x: 0.5, y: 1.1 },
    { x: "0.5", y: 0.5 },
    { x: 0.5 },
    {},
    null,
    [],
    "centre",
    [{ x: 0.5, y: 0.5 }],
  ]) {
    await assertRejected({ slides: [on(B, { focalPoint })] }, 400, /focalPoint/);
  }
});

test("malformed bodies are rejected before anything is written", async () => {
  for (const body of [
    {},
    { slides: null },
    { slides: "all" },
    { slides: [null] },
    { slides: ["x"] },
    { slides: [[on(B)]] },
    { slides: [{}] },
    { slides: [{ mediaAssetId: "not-a-uuid" }] },
    { slides: [{ mediaAssetId: B, enabled: "true" }] },
    { slides: [{ mediaAssetId: B, enabled: null }] },
  ]) {
    await assertRejected(body, 400);
  }
  const broken = await call("PUT", ADMIN_ROUTE, { as: "admin", raw: "{not json" });
  assert.equal(broken.status, 400);
});

test("a body that is not a carousel object is a 400, never a 500 or a wipe", async () => {
  // A bare array is the likely client mistake: the slides without their wrapper.
  for (const body of [[], [on(B)], [{ slides: [] }], [{ slides: [on(B)] }], [[]], undefined]) {
    await assertRejected(body, 400);
  }
});

test("each list problem is reported on its own, without false claims", async () => {
  const nine = MEDIA.map((m) => on(m.id));
  const revision = await revisionNow();
  const noRevision = "revision must be the value returned by the last GET";
  for (const [body, message] of [
    [{}, "slides must be an array"],
    // class-validator's nested check adds a second, redundant but true, sentence.
    [{ slides: null }, "slides must be an array, each value in nested property slides must be either object or array"],
    [undefined, `${noRevision}, slides must be an array`],
    [[on(B)], `property 0 should not exist, ${noRevision}, slides must be an array`],
    [{ slides: nine }, "slides must contain no more than 8 elements"],
    [{ slides: [on(B), on(B)] }, "slides must not repeat a media asset"],
    [{ slides: on(B) }, "slides must be an array"], // one slide, not a list
    [{ slides: [[on(B)]] }, "each value in slides must be an object"],
    // For a non-object element, Nest keeps only the nested validator's wording.
    [{ slides: [null] }, "slides.each value in nested property slides must be either object or array"],
  ]) {
    const isObject = body && !Array.isArray(body);
    const res = await call("PUT", ADMIN_ROUTE, { as: "admin", body: isObject ? { revision, ...body } : body });
    assert.equal(res.json.message, message, JSON.stringify(body)?.slice(0, 80));
  }
});

test("order, text and unknown fields cannot be smuggled in", async () => {
  for (const extra of [{ sortOrder: 3 }, { altText: "Changed" }, { caption: "Changed" }, { id: "x" }]) {
    await assertRejected({ slides: [on(B, extra)] }, 400, /should not exist/);
  }
  await assertRejected({ slides: [on(B)], draft: true }, 400, /should not exist/);
});

// ---- revisions ----------------------------------------------------------------

const STALE = /changed since it was loaded/;

test("a publish with the loaded revision succeeds and returns the next one", async () => {
  const first = await revisionNow();
  const res = await put(first, [on(A)]);
  assert.equal(res.status, 200, res.text);
  assert.notEqual(res.json.data.revision, first);
  assert.equal(res.json.data.revision, await revisionNow());
  assert.equal((await put(res.json.data.revision, [on(B)])).status, 200);
});

test("an outdated revision is a 409 that writes nothing", async () => {
  const loadedByBoth = await revisionNow();
  assert.equal((await put(loadedByBoth, [on(A)], "admin")).status, 200);
  const before = JSON.stringify(db.slides);
  db.writes = [];

  const res = await put(loadedByBoth, [on(B)], "manager");
  assert.equal(res.status, 409, res.text);
  assert.equal(res.json.success, false);
  assert.match(res.json.message, STALE);
  assert.equal(JSON.stringify(db.slides), before);
  assert.deepEqual(db.writes, ["lock"]);
});

test("a stale request is refused as stale even if it has other problems", async () => {
  const stale = await revisionNow();
  await publish([on(A)]);
  assert.equal((await put(stale, [on(randomUUID())])).status, 409);
});

test("a well-formed revision that never existed is a 409", async () => {
  assert.equal((await put("0".repeat(64), [])).status, 409);
});

test("a missing or malformed revision is a 400 before the database is touched", async () => {
  const good = await revisionNow();
  db.writes = [];
  for (const revision of [undefined, null, "", "latest", 1, good.toUpperCase(), good.slice(1), `${good}0`, [good]]) {
    const res = await put(revision, [on(A)]);
    assert.equal(res.status, 400, `${JSON.stringify(revision)} -> ${res.text}`);
    assert.match(res.json.message, /revision/);
  }
  assert.deepEqual(db.writes, []);
});

test("a valid revision does not bypass authentication or roles", async () => {
  const revision = await revisionNow();
  assert.equal((await call("PUT", ADMIN_ROUTE, { body: { revision, slides: [] } })).status, 401);
  assert.equal((await put(revision, [], "staff")).status, 403);
});

test("the revision follows order, membership, visibility and focal point only", async () => {
  const revisionOf = async (slides) => {
    const res = await publish(slides);
    assert.equal(res.status, 200, res.text);
    return res.json.data.revision;
  };
  const base = await revisionOf([on(A), on(B)]);
  const changed = [
    await revisionOf([on(B), on(A)]),
    await revisionOf([on(A)]),
    await revisionOf([on(A), on(C)]),
    await revisionOf([on(A), { mediaAssetId: B }]),
    await revisionOf([on(A), on(B, { focalPoint: { x: 0.4, y: 0.5 } })]),
    await revisionOf([on(A), on(B, { focalPoint: { x: 0.5, y: 0.4 } })]),
  ];
  assert.equal(new Set([base, ...changed]).size, changed.length + 1);

  // The same configuration again: new slide ids, same revision.
  assert.equal(await revisionOf([on(A), on(B)]), base);
  const ids = db.slides.map((s) => s.id).join();
  assert.equal(await revisionOf([on(A), on(B)]), base);
  assert.notEqual(db.slides.map((s) => s.id).join(), ids);

  // Media text is edited elsewhere and does not make the carousel stale.
  const original = { altText: MEDIA[0].altText, caption: MEDIA[0].caption };
  Object.assign(MEDIA[0], { altText: "Edited description", caption: "Edited caption" });
  try {
    assert.equal(await revisionNow(), base);
  } finally {
    Object.assign(MEDIA[0], original);
  }
});

test("the public carousel does not expose the revision", async () => {
  await publish([on(A)]);
  const res = await publicList();
  assert.ok(Array.isArray(res.json.data));
  assert.ok(!res.text.includes("revision"));
});

// ---- media protection ---------------------------------------------------------

test("media in the carousel cannot be deleted, even while its slide is disabled", async () => {
  await publish([{ mediaAssetId: A }]);
  const res = await call("DELETE", `/api/admin/media/${A}`, { as: "admin" });
  assert.equal(res.status, 409, res.text);
  assert.deepEqual(db.mediaWrites, []);
});
