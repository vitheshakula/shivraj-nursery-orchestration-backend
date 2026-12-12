// Pure decision logic for scripts/deploy.mjs. No I/O here, so every refusal can be tested without touching
// version control, Prisma, Wrangler or any external service. Messages name variables, never their values.

export const COMMANDS = ["check", "migrate", "release"];

export function parseSecrets(text) {
  return Object.fromEntries(
    text
      .split(/\r?\n/)
      .filter((line) => line.trim() && !line.trim().startsWith("#") && line.includes("="))
      .map((line) => {
        const index = line.indexOf("=");
        return [line.slice(0, index).trim(), line.slice(index + 1).trim().replace(/^"|"$/g, "")];
      }),
  );
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  const problems = [];
  if (!COMMANDS.includes(command)) {
    problems.push(`First argument must be one of: ${COMMANDS.join(", ")}`);
  }
  for (const arg of rest) {
    const match = /^--(confirm|confirm-migrate)=(.+)$/.exec(arg);
    if (match) flags[match[1]] = match[2];
    else problems.push(`Unknown argument: ${arg.split("=")[0]}`);
  }
  return { command, flags, problems };
}

export function databaseHost(databaseUrl) {
  try {
    return new URL(databaseUrl).hostname;
  } catch {
    return null;
  }
}

/**
 * @param {{command: string, flags: Record<string,string>, secrets: Record<string,string>,
 *          gitPorcelain: string|null, workerName: string|undefined, route: string|undefined}} input
 * @returns {string[]} problems; empty means the guards pass.
 */
export function evaluateGuards({ command, flags, secrets, gitPorcelain, workerName, route }) {
  const problems = [];

  if (workerName !== "shivraj-nursery-api" || route !== "api.shivrajnursery.com") {
    problems.push("wrangler.jsonc does not describe the production Worker (name and route do not match the expected values)");
  }

  if (gitPorcelain === null) {
    problems.push("Could not read the repository status; refusing to continue");
  } else if (gitPorcelain.trim() !== "") {
    problems.push("The working tree has uncommitted or untracked changes. Commit (or discard) them so the release is exactly a known commit");
  }

  const url = secrets.DATABASE_URL;
  const host = url ? databaseHost(url) : null;
  if (!url) {
    problems.push("DATABASE_URL is missing from .production.secrets");
  } else if (!host) {
    problems.push("DATABASE_URL in .production.secrets is not a valid URL");
  } else {
    const parsed = new URL(url);
    if (!["postgresql:", "postgres:"].includes(parsed.protocol)) problems.push("DATABASE_URL is not a postgresql:// URL");
    if (["localhost", "127.0.0.1", "::1", "[::1]", "host.docker.internal"].includes(host)) {
      problems.push("DATABASE_URL points at this machine, not a production database");
    }
    if (/^nursery_test_/.test(parsed.pathname.slice(1))) problems.push("DATABASE_URL names a test database");
  }
  if (secrets.JWT_SECRET !== undefined && (secrets.JWT_SECRET.length < 32 || new Set(secrets.JWT_SECRET).size < 10)) {
    problems.push("JWT_SECRET in .production.secrets is too weak (32+ random characters required)");
  }

  if (command === "migrate" || command === "release") {
    if (flags.confirm !== `production:${workerName}`) {
      problems.push(`Missing or wrong --confirm. To act on production pass --confirm=production:${workerName}`);
    }
  }
  if (command === "migrate") {
    if (!host || flags["confirm-migrate"] !== host) {
      problems.push("Missing or wrong --confirm-migrate. Pass the database host you intend to migrate (it is not printed here; read it from your own records)");
    }
  }
  return problems;
}
