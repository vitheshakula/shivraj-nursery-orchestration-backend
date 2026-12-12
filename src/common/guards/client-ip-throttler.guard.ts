import { ExecutionContext, Injectable, SetMetadata } from "@nestjs/common";
import { ThrottlerGuard, ThrottlerLimitDetail } from "@nestjs/throttler";
import { createHash } from "node:crypto";
import {
  ClientIpSource,
  readClientIpSource,
  resolveClientIp,
} from "../security/security-config";

/** Marks the handler that the per-account login throttler applies to. */
export const LOGIN_ACCOUNT_THROTTLE = "loginAccountThrottle";
export const LoginAccountThrottle = () => SetMetadata(LOGIN_ACCOUNT_THROTTLE, true);

export const skipUnlessLoginAccountThrottle = (context: ExecutionContext) =>
  !Reflect.getMetadata(LOGIN_ACCOUNT_THROTTLE, context.getHandler());

/**
 * Rate limits are keyed on the client address chosen by CLIENT_IP_SOURCE (socket peer by default;
 * Cloudflare's header only when explicitly configured, and only if it is a valid IP address).
 * The counters live in this process's memory: they reset on restart and are not shared between instances.
 */
@Injectable()
export class ClientIpThrottlerGuard extends ThrottlerGuard {
  private readonly source: ClientIpSource = readClientIpSource();

  protected async getTracker(req: Record<string, any>): Promise<string> {
    return resolveClientIp(req, this.source);
  }

  // One standard Retry-After, whichever named throttler blocked the request.
  protected async throwThrottlingException(
    context: ExecutionContext,
    detail: ThrottlerLimitDetail,
  ): Promise<void> {
    context
      .switchToHttp()
      .getResponse()
      .header("Retry-After", String(Math.max(1, detail.timeToBlockExpire || detail.timeToExpire || 1)));
    return super.throwThrottlingException(context, detail);
  }
}

/** Tracker for the per-account login throttler: client address plus a hash of the submitted email. */
export function loginAccountTracker(source: ClientIpSource) {
  return (req: Record<string, any>): string => accountKey(req, source);
}

function accountKey(req: Record<string, any>, source: ClientIpSource): string {
  const email = typeof req.body?.email === "string" ? req.body.email.slice(0, 254) : "";
  const normalized = email.trim().replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  const digest = createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  return `${resolveClientIp(req, source)}|${digest}`;
}
