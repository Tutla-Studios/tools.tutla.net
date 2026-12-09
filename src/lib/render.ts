import "server-only";
import puppeteer from "puppeteer";

/**
 * Locked-down HTML -> PNG renderer.
 *
 * Every byte of the HTML is built server-side from escaped/validated input, but
 * we still treat it as hostile:
 *  - JavaScript is disabled in the page and a CSP forbids scripts/frames/objects
 *  - every network request is aborted (images must already be data: URIs)
 *  - Chromium gets a minimal environment (no app secrets in its process env)
 *  - at most MAX_CONCURRENT browsers run at once; extra requests queue briefly
 *    and are then refused, so the box can't be pinned by render spam
 *  - the output height is capped
 */

const MAX_CONCURRENT = Number(process.env.RENDER_CONCURRENCY || 2);
const MAX_QUEUE = 8;
const MAX_HEIGHT_PX = 6000;

export class BusyError extends Error {}
export class TooLargeError extends Error {}

let active = 0;
const waiters: (() => void)[] = [];

async function acquire(): Promise<void> {
  if (active < MAX_CONCURRENT) {
    active++;
    return;
  }
  if (waiters.length >= MAX_QUEUE) throw new BusyError("renderer busy");
  await new Promise<void>((resolve) => waiters.push(resolve));
  active++;
}

function release(): void {
  active--;
  const next = waiters.shift();
  if (next) next();
}

/** HTML-escape text for element content and double/single-quoted attributes. */
export const esc = (s: unknown = "") =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** Only #rgb/#rrggbb(aa) or a bare CSS colour keyword can reach a style attribute. */
export function safeColor(c: unknown, fallback = "#ffffff"): string {
  if (typeof c !== "string") return fallback;
  const v = c.trim();
  if (/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v)) return v;
  if (/^[a-z]{3,20}$/i.test(v)) return v;
  return fallback;
}

/** Only data:image URIs may be used as <img src> inside the renderer. */
export const safeImgSrc = (src: string, fallback: string) =>
  /^data:image\/(png|jpeg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(src) ? src : fallback;

const PAGE_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; script-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

export function wrapDocument(css: string, body: string, extraBodyCss = ""): string {
  return `<!doctype html><html><head><meta charset="utf-8"/>
<meta http-equiv="Content-Security-Policy" content="${PAGE_CSP}"/>
<style>* { box-sizing: border-box; } body { margin:0; padding:0; ${extraBodyCss} } ${css}</style>
</head><body>${body}</body></html>`;
}

function chromiumArgs(): string[] {
  const args = [
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--no-first-run",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-sync",
    "--disable-default-apps",
    "--mute-audio",
    // Belt and braces on top of request interception: nothing resolves, and
    // anything that tries to connect goes to a dead proxy.
    "--host-resolver-rules=MAP * ~NOTFOUND",
    "--proxy-server=127.0.0.1:9",
    "--proxy-bypass-list=<-loopback>",
  ];
  // Chromium's sandbox needs user namespaces, which Docker's default seccomp
  // profile denies, and it refuses to start sandboxed as root. Keep it on where
  // it can work; turn it off only when explicitly told to or forced to (root).
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  if (process.env.CHROMIUM_NO_SANDBOX === "1" || isRoot) {
    args.push("--no-sandbox", "--disable-setuid-sandbox");
  }
  return args;
}

/** Minimal env for the browser process: never hand it the app's secrets. */
function chromiumEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ["PATH", "HOME", "TMPDIR", "LANG", "FONTCONFIG_PATH", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"]) {
    const v = process.env[k];
    if (v) env[k] = v;
  }
  return env;
}

export interface RenderOptions {
  /** Screenshot only this element (CSS selector); default: full page. */
  selector?: string;
  viewport?: { width: number; height: number; deviceScaleFactor?: number };
  omitBackground?: boolean;
}

export async function renderPng(html: string, opts: RenderOptions = {}): Promise<Uint8Array> {
  await acquire();
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
  try {
    browser = await puppeteer.launch({
      headless: true,
      pipe: true,
      args: chromiumArgs(),
      env: chromiumEnv(),
      timeout: 20_000,
    });
    const page = await browser.newPage();
    page.setDefaultTimeout(15_000);
    await page.setJavaScriptEnabled(false);
    await page.setRequestInterception(true);
    page.on("request", (r) => {
      const url = r.url();
      if (url.startsWith("data:") || url === "about:blank") r.continue();
      else r.abort("blockedbyclient");
    });
    await page.setViewport(opts.viewport ?? { width: 900, height: 700, deviceScaleFactor: 1 });
    await page.setContent(html, { waitUntil: "load" });

    const el = opts.selector ? await page.$(opts.selector) : null;
    const box = el ? await el.boundingBox() : null;
    const height = box ? box.height : await page.evaluate(() => document.documentElement.scrollHeight);
    if (height > MAX_HEIGHT_PX) throw new TooLargeError("output too tall");

    const shot = el
      ? await el.screenshot({ type: "png", omitBackground: opts.omitBackground })
      : await page.screenshot({ type: "png", omitBackground: opts.omitBackground, fullPage: true });
    return new Uint8Array(shot);
  } finally {
    if (browser) await browser.close().catch(() => {});
    release();
  }
}

/** Map renderer errors to HTTP responses without leaking internals. */
export function renderErrorResponse(err: unknown): Response {
  if (err instanceof BusyError) return new Response("Renderer busy, try again shortly", { status: 503, headers: { "Retry-After": "5" } });
  if (err instanceof TooLargeError) return new Response("Conversation too long to render", { status: 413 });
  console.error("render failed:", err instanceof Error ? err.message : err);
  return new Response("Render failed", { status: 500 });
}

export const pngResponse = (png: Uint8Array) =>
  new Response(png as BodyInit, {
    headers: { "Content-Type": "image/png", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
