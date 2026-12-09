import "server-only";
import { fetchPublicImage, type FetchedImage } from "./safe-fetch";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";

// Public constant the instagram.com web app itself sends — not a secret / API key.
const IG_APP_ID = "936619743392459";

/** Platforms /api/pfp will resolve. Anything else is rejected (no open proxy). */
export const PFP_PLATFORMS = ["instagram", "x", "twitter", "github", "youtube"] as const;
export type PfpPlatform = (typeof PFP_PLATFORMS)[number];

export function isPfpPlatform(p: string): p is PfpPlatform {
  return (PFP_PLATFORMS as readonly string[]).includes(p);
}

/** Letters, digits, dot, underscore, hyphen; 1-64 chars; no "." / ".." path tricks. */
export function normalizeUsername(raw: string): string | null {
  const u = raw.trim().replace(/^@/, "");
  if (!/^[\p{L}\p{N}._-]{1,64}$/u.test(u) || /^\.+$/.test(u)) return null;
  return u;
}

/**
 * Resolve an Instagram username to its profile-picture URL using Instagram's own
 * public web endpoint. Keyless, no login.
 */
async function instagramPicUrl(username: string): Promise<string | null> {
  const res = await fetch(
    `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`,
    {
      headers: {
        "x-ig-app-id": IG_APP_ID,
        "User-Agent": UA,
        Accept: "*/*",
        // Node's fetch (undici) auto-adds Sec-Fetch-* headers that Instagram
        // rejects with "SecFetch Policy violation" — override them to mimic the
        // same-origin XHR the instagram.com web app makes.
        "Sec-Fetch-Site": "same-origin",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Dest": "empty",
        Referer: "https://www.instagram.com/",
        "X-Requested-With": "XMLHttpRequest",
      },
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    }
  );
  if (!res.ok) return null;
  const json = await res.json();
  const user = json?.data?.user;
  const url = user?.profile_pic_url_hd || user?.profile_pic_url;
  return typeof url === "string" ? url : null;
}

/**
 * Tiny in-memory LRU of recently resolved profile pictures, so repeated
 * previews/renders of the same handles don't re-hit Instagram/unavatar.
 */
interface PfpCacheEntry extends FetchedImage {
  ts: number;
}
const PFP_CACHE = new Map<string, PfpCacheEntry>();
const PFP_CACHE_MAX = 32;
const PFP_CACHE_TTL = 60 * 60 * 1000;

function cacheGet(key: string): PfpCacheEntry | null {
  const entry = PFP_CACHE.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > PFP_CACHE_TTL) {
    PFP_CACHE.delete(key);
    return null;
  }
  PFP_CACHE.delete(key);
  PFP_CACHE.set(key, entry);
  return entry;
}

function cacheSet(key: string, entry: PfpCacheEntry): void {
  PFP_CACHE.delete(key);
  PFP_CACHE.set(key, entry);
  while (PFP_CACHE.size > PFP_CACHE_MAX) {
    const oldest = PFP_CACHE.keys().next().value;
    if (oldest === undefined) break;
    PFP_CACHE.delete(oldest);
  }
}

export interface PfpResult extends FetchedImage {
  cached: boolean;
}

/** Resolve and download a profile picture. Inputs must already be validated. */
export async function resolvePfp(platform: PfpPlatform, username: string): Promise<PfpResult | null> {
  const key = `${platform}:${username.toLowerCase()}`;
  const hit = cacheGet(key);
  if (hit) return { body: hit.body, contentType: hit.contentType, cached: true };

  try {
    const picUrl =
      platform === "instagram"
        ? await instagramPicUrl(username)
        : `https://unavatar.io/${platform}/${encodeURIComponent(username)}?fallback=false`;
    if (!picUrl) return null;
    const img = await fetchPublicImage(picUrl, { "User-Agent": UA });
    if (!img) return null;
    cacheSet(key, { ...img, ts: Date.now() });
    return { ...img, cached: false };
  } catch {
    return null;
  }
}

/**
 * Recognise our own `/api/pfp?platform=..&username=..` links (what the UI puts
 * in avatar fields) so the renderer can resolve them in-process instead of
 * making an HTTP request back to itself.
 */
export function parseLocalPfpUrl(url: string): { platform: PfpPlatform; username: string } | null {
  if (!url.startsWith("/api/pfp?")) return null;
  const params = new URLSearchParams(url.slice("/api/pfp?".length));
  const platform = (params.get("platform") || "instagram").toLowerCase();
  const username = normalizeUsername(params.get("username") || "");
  if (!isPfpPlatform(platform) || !username) return null;
  return { platform, username };
}
