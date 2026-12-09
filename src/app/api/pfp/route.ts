import { NextRequest } from "next/server";
import { isPfpPlatform, normalizeUsername, resolvePfp } from "@/lib/pfp";
import { rateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/pfp?platform=instagram&username=kyliejenner
 * Streams the profile picture bytes. Platform is allowlisted, the username is
 * validated, and the image is fetched through the SSRF-safe fetcher and
 * magic-byte checked (PNG/JPEG/GIF/WebP only — never SVG/HTML on our origin).
 */
export async function GET(req: NextRequest) {
  const limited = rateLimit(req, "pfp", 60, 60_000);
  if (limited) return limited;

  const { searchParams } = new URL(req.url);
  const platform = (searchParams.get("platform") || "instagram").toLowerCase();
  const username = normalizeUsername(searchParams.get("username") || "");

  if (!isPfpPlatform(platform)) return new Response("unsupported platform", { status: 400 });
  if (!username) return new Response("invalid username", { status: 400 });

  const img = await resolvePfp(platform, username);
  if (!img) return new Response("not found", { status: 404 });

  return new Response(new Uint8Array(img.body), {
    headers: {
      "Content-Type": img.contentType,
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Pfp-Cache": img.cached ? "hit" : "miss",
    },
  });
}
