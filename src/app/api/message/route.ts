import { NextRequest } from "next/server";
import { esc, pngResponse, renderErrorResponse, renderPng, safeColor, safeImgSrc, wrapDocument } from "@/lib/render";
import { legacyAvatar } from "@/lib/legacy-avatar";
import { rateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CSS = `
  body { background:#313338; padding:20px; font-family:sans-serif; color:#dbdee1; }
  .message { display:flex; align-items:flex-start; font-size:16px; line-height:22px; }
  .avatar { width:40px; height:40px; border-radius:50%; margin-right:12px; }
  .content { display:flex; flex-direction:column; margin-top:-2px; }
  .header { display:flex; align-items:baseline; margin-bottom:2px; }
  .username { font-size:16px; margin-right:6px; }
  .timestamp { font-size:12px; color:#a3a6aa; }
  .text { font-size:16px; color:#dbdee1; white-space:pre-wrap; }
`;

// Legacy Discord single-message endpoint (see /api/insta for the hardening notes).
export async function GET(req: NextRequest) {
  const limited = rateLimit(req, "render", 15, 60_000);
  if (limited) return limited;

  const { searchParams } = new URL(req.url);
  const name = (searchParams.get("name") || "User").slice(0, 100);
  const color = safeColor(searchParams.get("color"), "white");
  const time = (searchParams.get("time") || "9/3/25, 9:24 PM").slice(0, 100);
  const avatarUrl = searchParams.get("avatar") || "https://cdn.discordapp.com/embed/avatars/0.png";
  const text = (searchParams.get("text") || "Hello, world!").slice(0, 2000);

  const avatar = await legacyAvatar(avatarUrl);
  const body = `
    <div class="message">
      <img src="${esc(safeImgSrc(avatar, ""))}" class="avatar"/>
      <div class="content">
        <div class="header">
          <span class="username" style="color:${esc(color)}">${esc(name)}</span>
          <span class="timestamp">${esc(time)}</span>
        </div>
        <div class="text">${esc(text)}</div>
      </div>
    </div>`;

  try {
    return pngResponse(await renderPng(wrapDocument(CSS, body)));
  } catch (err) {
    return renderErrorResponse(err);
  }
}
