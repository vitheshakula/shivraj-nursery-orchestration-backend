// Applies pending Prisma migrations to the production database, then deploys
// the Worker and container. DATABASE_URL is read from .production.secrets so
// a local .env pointing at a dev database is never migrated by accident.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

const secrets = Object.fromEntries(
  readFileSync(new URL("../.production.secrets", import.meta.url), "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() && !line.trim().startsWith("#"))
    .map((line) => {
      const index = line.indexOf("=");
      return [line.slice(0, index).trim(), line.slice(index + 1).trim().replace(/^"|"$/g, "")];
    }),
);

if (!secrets.DATABASE_URL) {
  console.error("DATABASE_URL is missing from .production.secrets");
  process.exit(1);
}

const run = (command, env = process.env) => execSync(command, { stdio: "inherit", env });

run("npx prisma migrate deploy", { ...process.env, DATABASE_URL: secrets.DATABASE_URL });
run("npx wrangler deploy");
