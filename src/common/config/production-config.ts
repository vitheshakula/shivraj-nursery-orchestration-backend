import { readClientIpSource, readJwtSecret, readTrustProxyHops } from "../security/security-config";
import { readRequireRequestId } from "../idempotency/idempotency.util";

/**
 * Startup check for NODE_ENV=production. Returns the problems found as plain sentences naming the variable;
 * values are never included, so the result is safe to log. Outside production nothing is enforced.
 */
export function productionConfigProblems(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.NODE_ENV !== "production") return [];
  const problems: string[] = [];
  const check = (name: string, run: () => void) => {
    try {
      run();
    } catch (error) {
      problems.push(error instanceof Error ? error.message : `${name} is invalid`);
    }
  };

  check("DATABASE_URL", () => {
    const value = env.DATABASE_URL?.trim();
    if (!value) throw new Error("DATABASE_URL is not configured");
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error("DATABASE_URL is not a valid URL");
    }
    if (!["postgresql:", "postgres:"].includes(url.protocol)) {
      throw new Error("DATABASE_URL must be a postgresql:// URL");
    }
    if (/^nursery_test_/.test(url.pathname.slice(1))) {
      throw new Error("DATABASE_URL points at a test database");
    }
  });
  check("JWT_SECRET", () => void readJwtSecret(env));
  check("CORS_ORIGINS", () => {
    const origins = (env.CORS_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);
    if (origins.length === 0) throw new Error("CORS_ORIGINS must list the website origin(s) in production");
    for (const origin of origins) {
      let url: URL;
      try {
        url = new URL(origin);
      } catch {
        throw new Error("CORS_ORIGINS contains an entry that is not a valid origin");
      }
      if (url.protocol !== "https:" || origin !== url.origin) {
        throw new Error("CORS_ORIGINS entries must be exact https origins (no path, no wildcard)");
      }
      if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
        throw new Error("CORS_ORIGINS must not include localhost in production");
      }
    }
  });
  check("CLIENT_IP_SOURCE", () => void readClientIpSource(env));
  check("TRUST_PROXY_HOPS", () => void readTrustProxyHops(env));
  check("IDEMPOTENCY_REQUIRE_REQUEST_ID", () => void readRequireRequestId(env));
  return problems;
}

export function assertProductionConfig(env: NodeJS.ProcessEnv = process.env) {
  const problems = productionConfigProblems(env);
  if (problems.length > 0) {
    throw new Error(`Invalid production configuration:\n- ${problems.join("\n- ")}`);
  }
}
