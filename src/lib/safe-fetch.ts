import "server-only";
import { lookup as dnsLookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { LookupFunction } from "node:net";

/**
 * SSRF-safe image fetcher.
 *
 * - only http/https on the default ports (80/443)
 * - every hostname is resolved and EVERY resolved address must be public;
 *   the check runs inside the socket's `lookup`, so the address we validate is
 *   the address we connect to (no DNS-rebinding window)
 * - redirects are followed manually (max 3) and each hop is re-validated
 * - hard size cap and timeout
 * - the body must actually be PNG / JPEG / GIF / WebP (magic bytes); the
 *   upstream Content-Type is ignored. SVG and everything else is rejected.
 */

const MAX_REDIRECTS = 3;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 8000;

const blocked = new net.BlockList();
// IPv4 special-purpose ranges (RFC 6890 and friends).
for (const [a, p] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(a, p, "ipv4");
}

// IPv6: only global unicast (2000::/3) minus special-purpose blocks.
const globalV6 = new net.BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [a, p] of [
  ["2001::", 23], // IETF protocol assignments incl. Teredo
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4 (embeds arbitrary IPv4)
  ["3fff::", 20], // documentation
] as const) {
  blocked.addSubnet(a, p, "ipv6");
}

export function isPublicIp(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return !blocked.check(ip, "ipv4");
  if (family !== 6) return false;
  // IPv4-mapped (::ffff:a.b.c.d) -> judge the embedded IPv4 address.
  const mapped = ip.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPublicIp(mapped[1]);
  return globalV6.check(ip, "ipv6") && !blocked.check(ip, "ipv6");
}

class BlockedAddressError extends Error {}

const safeLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    const list = addresses as unknown as { address: string; family: number }[];
    if (!list.length || !list.every((a) => isPublicIp(a.address))) {
      return callback(new BlockedAddressError(`blocked address for ${hostname}`), "", 0);
    }
    if ((options as { all?: boolean }).all) {
      return (callback as unknown as (e: null, a: typeof list) => void)(null, list);
    }
    callback(null, list[0].address, list[0].family);
  });
};

function checkUrl(raw: string): URL | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password) return null;
  if (u.port && u.port !== "80" && u.port !== "443") return null;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  // IP literals never go through `lookup`, so check them here.
  if (net.isIP(host) && !isPublicIp(host)) return null;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) {
    return null;
  }
  return u;
}

/** Detect the image type from magic bytes. SVG is deliberately not accepted. */
export function sniffImage(buf: Buffer): string | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 6 && (buf.subarray(0, 6).toString("latin1") === "GIF87a" || buf.subarray(0, 6).toString("latin1") === "GIF89a")) {
    return "image/gif";
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") {
    return "image/webp";
  }
  return null;
}

interface RawResponse {
  status: number;
  location?: string;
  body?: Buffer;
}

function requestOnce(u: URL, headers: Record<string, string>, deadline: number): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.request(
      u,
      {
        method: "GET",
        headers: { Accept: "image/png,image/jpeg,image/gif,image/webp,*/*;q=0.1", ...headers },
        lookup: safeLookup,
        timeout: Math.max(1, deadline - Date.now()),
        agent: false,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          return resolve({ status, location: res.headers.location });
        }
        if (status !== 200) {
          res.resume();
          return resolve({ status });
        }
        const declared = Number(res.headers["content-length"] || 0);
        if (declared > MAX_IMAGE_BYTES) {
          res.destroy();
          return reject(new Error("too large"));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > MAX_IMAGE_BYTES) {
            res.destroy(new Error("too large"));
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => resolve({ status, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });
}

export interface FetchedImage {
  body: Buffer;
  contentType: string;
}

/** Fetch a remote image safely. Returns null on any failure / policy violation. */
export async function fetchPublicImage(
  rawUrl: string,
  headers: Record<string, string> = {}
): Promise<FetchedImage | null> {
  const deadline = Date.now() + TIMEOUT_MS;
  let current = checkUrl(rawUrl);
  try {
    for (let hop = 0; current && hop <= MAX_REDIRECTS; hop++) {
      const res = await requestOnce(current, headers, deadline);
      if (res.location) {
        current = checkUrl(new URL(res.location, current).toString());
        continue;
      }
      if (!res.body) return null;
      const contentType = sniffImage(res.body);
      return contentType ? { body: res.body, contentType } : null;
    }
  } catch {
    return null;
  }
  return null;
}

/** Validate a `data:` image URI (from the client's upload button). */
export function parseDataImage(uri: string): FetchedImage | null {
  const m = uri.match(/^data:image\/(png|jpeg|jpg|gif|webp);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!m) return null;
  const body = Buffer.from(m[2], "base64");
  if (body.length === 0 || body.length > MAX_IMAGE_BYTES) return null;
  const contentType = sniffImage(body);
  return contentType ? { body, contentType } : null;
}

export const toDataUri = (img: FetchedImage) => `data:${img.contentType};base64,${img.body.toString("base64")}`;
