import "server-only";
import type { NextRequest } from "next/server";

/**
 * Minimal in-memory fixed-window rate limiter (single instance, no Redis).
 * Good enough to stop one client from pinning the CPU with Chromium renders.
 */

interface Bucket {
  count: number;
  reset: number;
}

const buckets = new Map<string, Bucket>();
const MAX_KEYS = 10_000;

/**
 * Client IP. Behind Coolify's Traefik the proxy appends the real peer address
 * as the LAST X-Forwarded-For entry; earlier entries are client-controlled.
 * Set TRUSTED_IP_HEADER (e.g. "cf-connecting-ip") if you sit behind Cloudflare
 * AND the origin only accepts Cloudflare traffic.
 */
export function clientIp(req: NextRequest): string {
  const custom = process.env.TRUSTED_IP_HEADER;
  if (custom) {
    const v = req.headers.get(custom);
    if (v) return v.trim();
  }
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return req.headers.get("x-real-ip")?.trim() || "unknown";
}

/** Returns null when allowed, otherwise a 429 Response. */
export function rateLimit(req: NextRequest, scope: string, limit: number, windowMs: number): Response | null {
  const now = Date.now();
  const key = `${scope}:${clientIp(req)}`;
  let b = buckets.get(key);
  if (!b || b.reset <= now) {
    if (buckets.size >= MAX_KEYS) {
      for (const [k, v] of buckets) if (v.reset <= now) buckets.delete(k);
      if (buckets.size >= MAX_KEYS) buckets.clear();
    }
    b = { count: 0, reset: now + windowMs };
    buckets.set(key, b);
  }
  b.count++;
  if (b.count > limit) {
    return new Response("Too many requests", {
      status: 429,
      headers: { "Retry-After": String(Math.ceil((b.reset - now) / 1000)) },
    });
  }
  return null;
}
