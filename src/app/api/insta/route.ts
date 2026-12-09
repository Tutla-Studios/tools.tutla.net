import { NextRequest } from "next/server";
import { esc, pngResponse, renderErrorResponse, renderPng, safeImgSrc, wrapDocument } from "@/lib/render";
import { legacyAvatar } from "@/lib/legacy-avatar";
import { rateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CSS = `
  body { background:#000; padding:20px; font-family:Arial, sans-serif; }
  .message { display:flex; align-items:center; font-size:14px; line-height:18px; color:#fff; }
  .avatar { width:28px; height:28px; border-radius:50%; margin-right:8px; }
  .bubble { background:#262626; padding:10px 14px; border-radius:18px; }
  .name { font-size:12px; font-weight:600; margin-bottom:4px; }
`;

// Legacy single-message endpoint. Every parameter used to be pasted raw into
// HTML rendered by an unsandboxed Chromium — now escaped, length-capped, the
// avatar is fetched through the SSRF-safe fetcher, and the page has no JS/network.
export async function GET(req: NextRequest) {
  const limited = rateLimit(req, "render", 15, 60_000);
  if (limited) return limited;

  const { searchParams } = new URL(req.url);
  const name = (searchParams.get("name") || "Stuwart").slice(0, 100);
  const avatarUrl = searchParams.get("avatar") || "https://i.pravatar.cc/40";
  const text = (searchParams.get("text") || "is this chat always this dead?").slice(0, 2000);

  const avatar = await legacyAvatar(avatarUrl);
  const body = `
    <div class="message">
      <img src="${esc(safeImgSrc(avatar, ""))}" class="avatar"/>
      <div class="bubble">
        <div class="name">${esc(name)}</div>
        <div class="text">${esc(text)}</div>
      </div>
    </div>`;

  try {
    return pngResponse(await renderPng(wrapDocument(CSS, body)));
  } catch (err) {
    return renderErrorResponse(err);
  }
}
