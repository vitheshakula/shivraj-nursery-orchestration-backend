import { Injectable } from "@nestjs/common";
import { ThrottlerGuard } from "@nestjs/throttler";

/**
 * In production every request reaches the container through the Cloudflare
 * Worker, so `req.ip` is the same internal peer for all clients. Key rate
 * limits on `cf-connecting-ip`, which Cloudflare's edge sets and clients
 * cannot override, and fall back to `req.ip` for local development.
 */
@Injectable()
export class ClientIpThrottlerGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    const header = req.headers?.["cf-connecting-ip"];
    const cfIp = Array.isArray(header) ? header[0] : header;
    if (typeof cfIp === "string" && cfIp.trim()) return cfIp.trim();
    return req.ip ?? "unknown";
  }
}
