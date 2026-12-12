import { isIP } from "node:net";

/** The only JWT signing algorithm this API issues or accepts. */
export const JWT_ALGORITHM = "HS256" as const;

const MIN_JWT_SECRET_LENGTH = 32;
const MIN_JWT_SECRET_DISTINCT_CHARACTERS = 10;

/**
 * Fails startup (never at the first login) when the signing secret is missing or weak. The value is
 * never included in the error. `openssl rand -hex 32` gives a suitable secret.
 */
export function readJwtSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret = env.JWT_SECRET;
  if (!secret) {
    throw new Error("JWT_SECRET is not configured");
  }
  if (
    secret.length < MIN_JWT_SECRET_LENGTH ||
    new Set(secret).size < MIN_JWT_SECRET_DISTINCT_CHARACTERS
  ) {
    throw new Error(
      `JWT_SECRET is too weak: use at least ${MIN_JWT_SECRET_LENGTH} random characters (for example the output of "openssl rand -hex 32")`,
    );
  }
  return secret;
}

export type ClientIpSource = "socket" | "cf-connecting-ip";

/**
 * Where the rate limiter takes the client address from.
 * - "socket" (default): the connection's peer address (after TRUST_PROXY_HOPS, if set). Nothing a client
 *   sends can change it.
 * - "cf-connecting-ip": trust the Cloudflare header. Only correct when the origin can be reached solely
 *   through Cloudflare (for example the Worker -> Container deployment); otherwise a caller who reaches the
 *   origin directly can forge it and rotate rate-limit buckets.
 */
export function readClientIpSource(env: NodeJS.ProcessEnv = process.env): ClientIpSource {
  const value = env.CLIENT_IP_SOURCE?.trim().toLowerCase();
  if (!value || value === "socket") return "socket";
  if (value === "cf-connecting-ip") return "cf-connecting-ip";
  throw new Error('CLIENT_IP_SOURCE must be "socket" or "cf-connecting-ip"');
}

/** Number of reverse proxies in front of the app whose X-Forwarded-For entries may be trusted (0 = none). */
export function readTrustProxyHops(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.TRUST_PROXY_HOPS?.trim();
  if (!raw) return 0;
  if (!/^\d+$/.test(raw) || Number(raw) > 5) {
    throw new Error("TRUST_PROXY_HOPS must be a whole number from 0 to 5");
  }
  return Number(raw);
}

/** The client address used as the rate-limit identity. */
export function resolveClientIp(
  req: { ip?: string; socket?: { remoteAddress?: string }; headers?: Record<string, string | string[] | undefined> },
  source: ClientIpSource,
): string {
  const peer = req.ip ?? req.socket?.remoteAddress ?? "unknown";
  if (source !== "cf-connecting-ip") return peer;
  const header = req.headers?.["cf-connecting-ip"];
  const value = (Array.isArray(header) ? header[0] : header)?.trim();
  return value && isIP(value) ? value : peer;
}
