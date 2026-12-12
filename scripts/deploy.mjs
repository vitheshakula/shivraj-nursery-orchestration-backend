// Controlled production release. Nothing here runs by accident:
//
//   node scripts/deploy.mjs check
//       guards only; changes nothing and contacts no external service
//   node scripts/deploy.mjs migrate --confirm=production:shivraj-nursery-api --confirm-migrate=<db host>
//       applies pending Prisma migrations, nothing else
//   node scripts/deploy.mjs release --confirm=production:shivraj-nursery-api
//       verifies, checks migrations are already applied, then deploys the Worker
//
// Migration and release are separate on purpose: take and verify a backup (docs/operations/production-runbook.md),
// run `migrate`, confirm it, and only then `release`. Neither implies the other, and any failing step stops the
// run with a non-zero exit status. Production values are read from .production.secrets and never printed.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { evaluateGuards, parseArgs, parseSecrets } from "./deploy-guard.mjs";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const fail = (lines) => {
  console.error(["Refusing to continue:", ...lines.map((l) => `  - ${l}`)].join("\n"));
  process.exit(1);
};

const { command, flags, problems: argProblems } = parseArgs(process.argv.slice(2));
if (argProblems.length) fail(argProblems);

const wranglerText = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
const workerName = /"name"\s*:\s*"([^"]+)"/.exec(wranglerText)?.[1];
const route = /"pattern"\s*:\s*"([^"]+)"/.exec(wranglerText)?.[1];

// Cheapest refusal first: without the confirmation, production secrets are not even read.
if (command !== "check" && flags.confirm !== `production:${workerName}`) {
  fail([`Missing or wrong --confirm. To act on production pass --confirm=production:${workerName}`]);
}

const secretsPath = new URL("../.production.secrets", import.meta.url);
const secrets = existsSync(secretsPath) ? parseSecrets(readFileSync(secretsPath, "utf8")) : {};

const status = spawnSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" });
const gitPorcelain = status.status === 0 ? status.stdout : null;

const problems = evaluateGuards({ command, flags, secrets, gitPorcelain, workerName, route });
if (problems.length) fail(problems);

const head = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd, encoding: "utf8" }).stdout.trim();
console.log(`Guards passed for "${command}" (commit ${head}, worker ${workerName}).`);
if (command === "check") process.exit(0);

const run = (label, cmd, args, env = process.env) => {
  console.log(`\n== ${label}`);
  const result = spawnSync(cmd, args, { cwd, stdio: "inherit", env, shell: process.platform === "win32" });
  if (result.error || result.status !== 0) {
    console.error(`\n"${label}" failed (${result.error ? result.error.message : `exit ${result.status}`}). Nothing after it was run.`);
    process.exit(result.status || 1);
  }
};
const prodEnv = { ...process.env, DATABASE_URL: secrets.DATABASE_URL };

if (command === "migrate") {
  run("prisma migrate deploy", "npx", ["prisma", "migrate", "deploy"], prodEnv);
  run("prisma migrate status", "npx", ["prisma", "migrate", "status"], prodEnv);
  console.log("\nMigrations applied. Verify the checks in the runbook, then run `release`.");
} else {
  run("build", "npm", ["run", "build"]);
  run("worker typecheck", "npm", ["run", "typecheck:worker"]);
  run("default tests", "npm", ["test"]);
  run("migrations are applied", "npx", ["prisma", "migrate", "status"], prodEnv);
  run("wrangler deploy", "npx", ["wrangler", "deploy"]);
}
