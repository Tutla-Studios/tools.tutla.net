import { NextRequest } from "next/server";
import { z } from "zod";
import { esc, pngResponse, renderErrorResponse, renderPng, safeColor, safeImgSrc, wrapDocument } from "@/lib/render";
import { fetchPublicImage, parseDataImage, toDataUri } from "@/lib/safe-fetch";
import { parseLocalPfpUrl, resolvePfp } from "@/lib/pfp";
import { rateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 16 * 1024 * 1024; // room for a few uploaded (base64) avatars
const MAX_DISTINCT_AVATARS = 12;

// data: URIs from the upload button can be large; plain URLs can't.
const avatarField = z.string().max(8 * 1024 * 1024).optional();
const shortText = z.string().max(100).optional();

const MessageSchema = z.object({
  side: z.enum(["me", "them"]),
  text: z.string().max(2000),
  time: shortText,
  name: shortText,
  avatar: avatarField,
  color: z.string().max(40).optional(),
  seen: z.boolean().optional(),
  seenText: shortText,
});

const PayloadSchema = z.object({
  platform: z.enum(["instagram", "discord"]),
  contact: z
    .object({
      name: z.string().max(100),
      avatar: avatarField.default(""),
      verified: z.boolean().optional(),
      active: z.boolean().optional(),
    })
    .optional(),
  messages: z.array(MessageSchema).max(100),
  options: z
    .object({ showProfile: z.boolean().optional(), showTimestamps: z.boolean().optional() })
    .optional(),
});

type Payload = z.infer<typeof PayloadSchema>;

// Neutral gray "person" avatar, inlined so a blocked/broken URL never renders
// as a broken-image icon.
const FALLBACK_AVATAR =
  "data:image/svg+xml;base64," +
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96"><rect width="96" height="96" fill="#4a4a52"/><circle cx="48" cy="38" r="18" fill="#b9bbbe"/><path d="M16 86c0-17 14-28 32-28s32 11 32 28z" fill="#b9bbbe"/></svg>`
  ).toString("base64");

/**
 * Turn an avatar (uploaded data URI, our own /api/pfp link, or a public image
 * URL) into a verified PNG/JPEG/GIF/WebP data URI. Anything else -> fallback.
 * Remote URLs go through the SSRF-safe fetcher (public IPs only, no redirects
 * to internal hosts, size cap, magic-byte check).
 */
async function inlineAvatar(url: string | undefined): Promise<string> {
  if (!url) return FALLBACK_AVATAR;
  if (url.startsWith("data:")) {
    const img = parseDataImage(url);
    return img ? toDataUri(img) : FALLBACK_AVATAR;
  }
  const local = parseLocalPfpUrl(url);
  if (local) {
    const img = await resolvePfp(local.platform, local.username);
    return img ? toDataUri(img) : FALLBACK_AVATAR;
  }
  if (url.length > 2048) return FALLBACK_AVATAR;
  const img = await fetchPublicImage(url);
  return img ? toDataUri(img) : FALLBACK_AVATAR;
}

/** Read the request body with a hard size cap (route handlers have none by default). */
async function readJsonCapped(req: NextRequest, limit: number): Promise<unknown> {
  const declared = Number(req.headers.get("content-length") || 0);
  if (declared > limit) throw new RangeError("too large");
  if (!req.body) throw new SyntaxError("empty body");
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new RangeError("too large");
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const verifiedBadge = (size = 18) => `
  <svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" style="flex:none;">
    <path d="M12 1l2.6 2.1 3.3-.4 1 3.2 3 1.6-1.1 3.1L23 15l-2.2 2.5.4 3.3-3.2 1L16.4 25 12 23.9 7.6 25l-1.6-3.2-3.2-1 .4-3.3L1 15l2.2-2.4L2.1 9.5l3-1.6 1-3.2 3.3.4L12 1z" fill="#3897F0"/>
    <path d="M10.6 15.6l-2.8-2.8 1.3-1.3 1.5 1.5 3.9-3.9 1.3 1.3-5.2 5.2z" fill="#fff"/>
  </svg>`;

const icon = (path: string, size = 24) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;

const icons = {
  phone: icon(
    `<path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3 19.5 19.5 0 0 1-6-6 19.8 19.8 0 0 1-3-8.6A2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8.1 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2z"/>`
  ),
  video: icon(`<path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14" rx="2"/>`),
  mic: icon(
    `<path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/>`
  ),
  image: icon(
    `<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/>`
  ),
  plus: icon(`<circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/>`),
};

function instagramHtml(payload: Payload): string {
  const contact = payload.contact ?? { name: "user", avatar: FALLBACK_AVATAR };
  const avatar = esc(safeImgSrc(contact.avatar || "", FALLBACK_AVATAR));
  const name = esc(contact.name || "user");
  const badge = contact.verified ? verifiedBadge(18) : "";
  const bigBadge = contact.verified ? verifiedBadge(22) : "";
  const activeLabel = contact.active ? "Active now" : "Active recently";

  const opts = payload.options ?? {};
  const showProfile = opts.showProfile !== false;
  const showTimestamps = opts.showTimestamps !== false;

  // Instagram-style radii: outer corners stay round (20px), the corners where a
  // bubble meets its neighbour in the same group tighten to 7px.
  const R = 20;
  const r = 7;
  const msgs = payload.messages;

  const rows = msgs
    .map((m, i) => {
      const prev = msgs[i - 1];
      const next = msgs[i + 1];
      // Consecutive messages from the same side form a visual "group".
      const firstOfGroup = !prev || prev.side !== m.side;
      const lastOfGroup = !next || next.side !== m.side;

      // Only show a timestamp at the start of a group (never between grouped
      // messages), and only when timestamps are enabled and one was provided.
      const ts =
        showTimestamps && m.time && firstOfGroup
          ? `<div class="ts">${esc(m.time)}</div>`
          : "";
      // Extra breathing room before a new group — unless a timestamp already
      // separates it.
      const gap = firstOfGroup && i > 0 && !ts ? ` style="margin-top:10px"` : "";

      if (m.side === "me") {
        const radius = `border-radius:${R}px ${firstOfGroup ? R : r}px ${lastOfGroup ? R : r}px ${R}px`;
        // "Seen" hangs off the last message of the group only.
        const seen =
          lastOfGroup && m.seen
            ? `<div class="seen">${esc(m.seenText || "Seen")}</div>`
            : "";
        return `${ts}<div class="row me"${gap}><div class="bubble me" style="${radius}">${esc(m.text)}</div></div>${seen}`;
      }

      // Their avatar sits at the bottom of the group; earlier messages get a
      // same-width spacer so every bubble in the group stays aligned.
      const av = esc(safeImgSrc(m.avatar || contact.avatar || "", FALLBACK_AVATAR));
      const avatarEl = lastOfGroup
        ? `<img class="msg-ava" src="${av}"/>`
        : `<div class="msg-ava-spacer"></div>`;
      const radius = `border-radius:${firstOfGroup ? R : r}px ${R}px ${R}px ${lastOfGroup ? R : r}px`;
      return `${ts}<div class="row them"${gap}>${avatarEl}<div class="bubble them" style="${radius}">${esc(m.text)}</div></div>`;
    })
    .join("");

  const profile = showProfile
    ? `
    <div class="profile">
      <img class="pf-ava" src="${avatar}"/>
      <div class="pf-name">${name}${bigBadge}</div>
      <div class="pf-sub">${activeLabel} &middot; Instagram</div>
      <div class="pf-btn">View profile</div>
    </div>`
    : "";

  return `
  <div class="card ig">
    <div class="topbar">
      <div class="tb-left">
        <img class="tb-ava" src="${avatar}"/>
        <div class="tb-meta">
          <div class="tb-name">${name}${badge}</div>
          <div class="tb-sub">${activeLabel}</div>
        </div>
      </div>
      <div class="tb-icons">${icons.phone}${icons.video}</div>
    </div>
${profile}
    <div class="chat">${rows}</div>

    <div class="inputbar">
      <div class="input">Message...</div>
      <div class="ib-icons">${icons.mic}${icons.image}${icons.plus}</div>
    </div>
  </div>`;
}

const IG_CSS = `
  .card.ig {
    width: 380px;
    background: #000;
    color: #fff;
    border-radius: 22px;
    overflow: hidden;
    font-family: -apple-system, "Segoe UI", Helvetica, Arial, sans-serif;
    display: flex;
    flex-direction: column;
  }
  .topbar { display:flex; align-items:center; justify-content:space-between; padding:12px 14px; }
  .tb-left { display:flex; align-items:center; gap:10px; }
  .tb-ava { width:36px; height:36px; border-radius:50%; object-fit:cover; }
  .tb-name { display:flex; align-items:center; gap:5px; font-weight:600; font-size:15px; }
  .tb-sub { font-size:12px; color:#a8a8a8; margin-top:1px; }
  .tb-icons { display:flex; gap:16px; color:#fff; }
  .profile { display:flex; flex-direction:column; align-items:center; padding:14px 0 22px; }
  .pf-ava { width:92px; height:92px; border-radius:50%; object-fit:cover; margin-bottom:12px; }
  .pf-name { display:flex; align-items:center; gap:6px; font-weight:700; font-size:20px; }
  .pf-sub { font-size:14px; color:#a8a8a8; margin-top:6px; }
  .pf-btn { margin-top:16px; background:#363636; color:#fff; font-weight:600; font-size:14px; padding:8px 18px; border-radius:9px; }
  .chat { display:flex; flex-direction:column; padding:0 14px 8px; gap:2px; }
  .ts { text-align:center; color:#a8a8a8; font-size:12px; font-weight:600; margin:14px 0 8px; }
  .row { display:flex; align-items:flex-end; gap:8px; margin:2px 0; }
  .row.me { justify-content:flex-end; }
  .row.them { justify-content:flex-start; }
  .msg-ava { width:26px; height:26px; border-radius:50%; object-fit:cover; }
  .msg-ava-spacer { width:26px; flex:none; }
  .bubble { max-width:72%; padding:9px 14px; border-radius:20px; font-size:15px; line-height:19px; word-wrap:break-word; }
  .bubble.them { background:#262626; color:#fff; }
  .bubble.me { background:#4f46f5; color:#fff; }
  .seen { text-align:right; font-size:11px; color:#a8a8a8; margin:2px 2px 4px; }
  .inputbar { display:flex; align-items:center; gap:10px; padding:12px 14px 16px; }
  .input { flex:1; background:#1c1c1c; border:1px solid #303030; color:#a8a8a8; font-size:14px; padding:10px 16px; border-radius:22px; }
  .ib-icons { display:flex; gap:14px; color:#fff; }
`;

function discordHtml(payload: Payload): string {
  const rows = payload.messages
    .map((m) => {
      const name = esc(m.name || "User");
      const color = esc(safeColor(m.color));
      const avatar = esc(safeImgSrc(m.avatar || "", FALLBACK_AVATAR));
      const time = esc(m.time || "Today at 9:24 PM");
      return `
        <div class="d-msg">
          <img src="${avatar}" class="d-ava"/>
          <div class="d-content">
            <div class="d-header">
              <span class="d-name" style="color:${color}">${name}</span>
              <span class="d-time">${time}</span>
            </div>
            <div class="d-text">${esc(m.text)}</div>
          </div>
        </div>`;
    })
    .join("");
  return `<div class="card discord">${rows}</div>`;
}

const DISCORD_CSS = `
  .card.discord {
    width: 520px;
    background:#313338;
    color:#dbdee1;
    padding:20px;
    font-family: "gg sans", "Segoe UI", Helvetica, Arial, sans-serif;
    display:flex;
    flex-direction:column;
    gap:14px;
  }
  .d-msg { display:flex; align-items:flex-start; font-size:16px; line-height:22px; }
  .d-ava { width:40px; height:40px; border-radius:50%; margin-right:14px; object-fit:cover; flex:none; }
  .d-content { display:flex; flex-direction:column; margin-top:-2px; }
  .d-header { display:flex; align-items:baseline; margin-bottom:2px; }
  .d-name { font-weight:600; font-size:16px; margin-right:8px; }
  .d-time { font-size:12px; color:#a3a6aa; }
  .d-text { font-size:16px; color:#dbdee1; white-space:pre-wrap; }
`;

export async function POST(req: NextRequest) {
  const limited = rateLimit(req, "render", 15, 60_000);
  if (limited) return limited;

  let raw: unknown;
  try {
    raw = await readJsonCapped(req, MAX_BODY_BYTES);
  } catch (e) {
    return new Response(e instanceof RangeError ? "Payload too large" : "Invalid JSON", {
      status: e instanceof RangeError ? 413 : 400,
    });
  }
  const parsed = PayloadSchema.safeParse(raw);
  if (!parsed.success) return new Response("Invalid payload", { status: 400 });
  const input = parsed.data;

  // Resolve every distinct avatar once (bounded), so the screenshot is fully
  // self-contained and a request can't fan out into hundreds of fetches.
  const resolved = new Map<string, Promise<string>>();
  const resolve = (url: string | undefined): Promise<string> => {
    if (!url) return Promise.resolve(FALLBACK_AVATAR);
    let p = resolved.get(url);
    if (!p) {
      p = resolved.size < MAX_DISTINCT_AVATARS ? inlineAvatar(url) : Promise.resolve(FALLBACK_AVATAR);
      resolved.set(url, p);
    }
    return p;
  };

  const payload: Payload = {
    ...input,
    contact: input.contact ? { ...input.contact, avatar: await resolve(input.contact.avatar) } : undefined,
    messages: await Promise.all(
      input.messages.map(async (m) => ({ ...m, avatar: m.avatar ? await resolve(m.avatar) : "" }))
    ),
  };

  const isIg = payload.platform === "instagram";
  const html = wrapDocument(isIg ? IG_CSS : DISCORD_CSS, isIg ? instagramHtml(payload) : discordHtml(payload), "background:transparent;");

  try {
    const png = await renderPng(html, {
      selector: ".card",
      viewport: { width: 900, height: 700, deviceScaleFactor: 2 },
      omitBackground: true,
    });
    return pngResponse(png);
  } catch (err) {
    return renderErrorResponse(err);
  }
}
