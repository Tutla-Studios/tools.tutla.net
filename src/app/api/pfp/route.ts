import { NextRequest } from "next/server";

export const runtime = "nodejs";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";

// Public constant the instagram.com web app itself sends — not a secret / API key.
const IG_APP_ID = "936619743392459";

/**
 * Resolve an Instagram username to its profile-picture URL using Instagram's own
 * public web endpoint. Keyless, no login — much higher usage headroom than
 * unavatar's free tier, and not gated behind a pro plan.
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
      signal: AbortSignal.timeout(8000),
    }
  );
  if (!res.ok) return null;
  const json = await res.json();
  const user = json?.data?.user;
  return user?.profile_pic_url_hd || user?.profile_pic_url || null;
}

/** Non-Instagram networks still resolve fine through unavatar's free tier. */
function unavatarUrl(provider: string, username: string): string {
  return `https://unavatar.io/${provider}/${encodeURIComponent(username)}`;
}

/**
 * Tiny in-memory LRU that keeps the last 3 resolved profile pictures, so
 * repeated previews/renders of the same handful of handles don't re-hit
 * Instagram/unavatar. Process-local and dependency-free — no db/redis/setup.
 * Lives at module scope so it survives across requests in a warm server.
 */
interface PfpCacheEntry {
  body: Buffer;
  contentType: string;
  ts: number;
}
const PFP_CACHE = new Map<string, PfpCacheEntry>();
const PFP_CACHE_MAX = 3;
const PFP_CACHE_TTL = 60 * 60 * 1000; // 1h — matches the Cache-Control below.

function cacheGet(key: string): PfpCacheEntry | null {
  const entry = PFP_CACHE.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > PFP_CACHE_TTL) {
    PFP_CACHE.delete(key);
    return null;
  }
  // Touch: reinsert so it ranks as most-recently-used.
  PFP_CACHE.delete(key);
  PFP_CACHE.set(key, entry);
  return entry;
}

function cacheSet(key: string, entry: PfpCacheEntry): void {
  PFP_CACHE.delete(key);
  PFP_CACHE.set(key, entry);
  // Evict least-recently-used (Map preserves insertion order) beyond the cap.
  while (PFP_CACHE.size > PFP_CACHE_MAX) {
    const oldest = PFP_CACHE.keys().next().value;
    if (oldest === undefined) break;
    PFP_CACHE.delete(oldest);
  }
}

/**
 * GET /api/pfp?platform=instagram&username=kyliejenner
 * Streams the profile picture bytes. Being a stable local URL, it re-resolves
 * on every fetch, so the underlying (expiring) CDN link never goes stale.
 */
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const platform = (searchParams.get("platform") || "instagram").toLowerCase();
  const username = (searchParams.get("username") || "").trim().replace(/^@/, "");

  if (!username) {
    return new Response("missing username", { status: 400 });
  }

  const cacheKey = `${platform}:${username.toLowerCase()}`;
  const cached = cacheGet(cacheKey);
  if (cached) {
    return new Response(new Uint8Array(cached.body), {
      headers: {
        "Content-Type": cached.contentType,
        "Cache-Control": "public, max-age=3600",
        "X-Pfp-Cache": "hit",
      },
    });
  }

  try {
    let picUrl: string | null = null;
    if (platform === "instagram") {
      picUrl = await instagramPicUrl(username);
    } else {
      picUrl = unavatarUrl(platform, username);
    }
    if (!picUrl) return new Response("not found", { status: 404 });

    const img = await fetch(picUrl, {
      headers: { "User-Agent": UA },
      redirect: "follow",
      signal: AbortSignal.timeout(8000),
    });
    const ct = img.headers.get("content-type") || "";
    if (!img.ok || !ct.startsWith("image/")) {
      return new Response("upstream error", { status: 502 });
    }

    const body = Buffer.from(await img.arrayBuffer());
    cacheSet(cacheKey, { body, contentType: ct, ts: Date.now() });

    return new Response(new Uint8Array(body), {
      headers: {
        "Content-Type": ct,
        // Cache briefly so repeated previews/renders don't re-hit Instagram.
        "Cache-Control": "public, max-age=3600",
        "X-Pfp-Cache": "miss",
      },
    });
  } catch {
    return new Response("resolve failed", { status: 502 });
  }
}
