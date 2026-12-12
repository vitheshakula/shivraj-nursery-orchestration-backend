"use strict";
// Test-only: boots the real AppModule (real guards, validation, interceptors) against the guarded disposable
// database, with generated credentials and mocked-by-configuration media storage (no network is contacted).
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
require("reflect-metadata");
require("ts-node/register/transpile-only");

const ROOT = path.resolve(__dirname, "..");

async function startApp(db, t, label = "http") {
  const bcrypt = require("bcrypt");
  const jwt = require("jsonwebtoken");
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), `${label}-`));
  const saved = { ...process.env };
  const jwtSecret = crypto.randomBytes(32).toString("hex");
  Object.assign(process.env, {
    NODE_ENV: "test",
    DATABASE_URL: process.env.TEST_DATABASE_URL,
    JWT_SECRET: jwtSecret,
    JWT_EXPIRES_IN: "1h",
    CORS_ORIGINS: "http://localhost:3000",
    CLIENT_IP_SOURCE: "cf-connecting-ip",
    MEDIA_STORAGE_PROVIDER: "r2",
    MEDIA_R2_ACCOUNT_ID: "0".repeat(32),
    MEDIA_R2_ACCESS_KEY_ID: "test-only",
    MEDIA_R2_SECRET_ACCESS_KEY: "test-only",
    MEDIA_R2_BUCKET: "test-only",
    MEDIA_R2_PUBLIC_BASE_URL: "https://media.example.test",
  });
  const cwd = process.cwd();
  process.chdir(sandbox);
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require(path.join(ROOT, "src", "app.module.ts"));
  const { configureApp } = require(path.join(ROOT, "src", "app.setup.ts"));
  process.chdir(cwd);
  const app = await NestFactory.create(AppModule, { logger: false });
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  const url = await app.getUrl();
  t.after(async () => {
    await app.close();
    await db.close();
    fs.rmSync(sandbox, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });

  const password = crypto.randomBytes(12).toString("hex");
  const hash = await bcrypt.hash(password, 4);
  let clientN = 0;
  const call = async (method, route, { body, token } = {}) => {
    const headers = { "cf-connecting-ip": `198.51.100.${(clientN += 1) % 250 + 1}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (token) headers.authorization = `Bearer ${token}`;
    const response = await fetch(`${url}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: response.status, text, json };
  };
  const uuid = () => crypto.randomUUID();

  /** Resets the database and creates one ADMIN, MANAGER and STAFF user, each logged in through the real login route. */
  async function users() {
    await db.reset();
    const make = (role) => db.prisma.user.create({ data: { name: role, email: `${role.toLowerCase()}-${uuid().slice(0, 8)}@example.test`, password: hash, role } });
    const rows = { admin: await make("ADMIN"), manager: await make("MANAGER"), staff: await make("STAFF") };
    const tokens = {};
    for (const [key, user] of Object.entries(rows)) {
      tokens[key] = (await call("POST", "/api/auth/login", { body: { email: user.email, password } })).json.data.accessToken;
    }
    return { users: rows, tokens };
  }
  /** A token signed with the run's secret, for expiry cases the login route cannot produce. */
  const sign = (user, options) => jwt.sign({ sub: user.id, email: user.email, role: user.role, name: user.name }, jwtSecret, { algorithm: "HS256", ...options });

  return { call, url, uuid, users, sign, jwtSecret };
}

module.exports = { startApp };
