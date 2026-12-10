# Security audit: tools.tutla.net

**Date:** 2026-12-09
**Branch:** `security/hardening`
**Stack:** Next.js 15 (App Router), React 19, Puppeteer/Chromium, TypeScript
**Deployment:** Coolify. The repo had no Dockerfile, so it was built with **Nixpacks**, and Nixpacks containers run the app as **root**.

The app is one client page (a fake Instagram/Discord message generator) plus four API routes. There's no database, no auth, no file storage and no Server Actions.

---

## a) What was vulnerable (most severe first)

### 1. CRITICAL: React2Shell, unauthenticated RCE (CVE-2025-55182 / GHSA-9qr9-h5gf-34mp)
- **Where:** `package.json`, which pinned `next@15.5.2` and `react@19.1.0`.
- **What:** Any Next.js App Router app on an affected version deserializes React Flight payloads unsafely. A single crafted POST to **any page** (here `/`) with a `Next-Action` header runs arbitrary code in the Node process. The app needs no Server Actions of its own to be exploitable.
- **Exposure:** Version 15.5.2 was deployed from Sept 2025 until now, so it ran unpatched for about a year. Public exploits appeared within days of disclosure (Dec 2025), and bots mass-exploited the bug to drop XMRig-style miners.

### 2. CRITICAL: other Next.js CVEs in 15.5.2
`npm audit` reported 2 critical and 14 high issues in the production dependency tree:
- Image Optimization API RCEs through `sharp`/libvips: GHSA-2464-fhr4-w9xw (SVG, fixed in 15.5.28) and GHSA-2xp9-vwfh-vxw4 (AVIF, fixed in 15.5.24).
  - `/_next/image` was enabled by default.
  - `/api/pfp` is a local URL that streamed attacker-choosable images (any unavatar.io profile), and Next 15 allows any local path by default. That made `/_next/image?url=/api/pfp?...` a real path to the vulnerable decoder.
- Server Actions source code exposure (GHSA-w37m-7fhw-fmv9).
- Vulnerable transitive dependencies: `tar`, `tar-fs`, `ws`, `basic-ftp`, `cross-spawn`, `postcss` (pinned by Next), `zod` and others.

### 3. CRITICAL: HTML injection into an unsandboxed Chromium
- **Where:**
  - `src/app/api/insta/route.ts`: `name`, `avatar` and `text`
  - `src/app/api/message/route.ts`: `name`, `color`, `time`, `avatar` and `text`
- **What:** Query parameters were pasted raw into HTML, which Puppeteer then rendered with `--no-sandbox`, as root, with JavaScript and network access enabled. Anyone could make the server's Chromium run their own JavaScript with a GET request like `/api/insta?text=<script>...`. That gave them:
  - **Full-read SSRF.** An `<iframe>` or `fetch()` to internal addresses gets screenshotted back to the attacker. Reachable targets included the Coolify proxy and dashboard, other containers on the Docker network, `localhost` services and cloud metadata.
  - **Host code execution through any Chromium renderer n-day.** The sandbox was off, so a renderer exploit lands directly in a root process in the container.
  - **CPU and memory exhaustion.** There was no limit on concurrent browser launches.

### 4. HIGH: SSRF and CSS injection in `/api/render`
- **Where:** `src/app/api/render/route.ts`
- `inlineAvatar()` fetched **any** URL the client sent (including `localhost`, `169.254.169.254` and Docker-internal hostnames) and followed redirects. It also re-fetched relative URLs against `req.url`'s origin.
- `color` was only HTML-escaped and then placed in a `style` attribute, so `red;background:url(http://internal/)` triggered a fetch from Chromium.
- There was no input validation, body size limit, message count limit or avatar fan-out limit.

### 5. MEDIUM: `/api/pfp` was an open image proxy
- **Where:** `src/app/api/pfp/route.ts`
- The `platform` value was put into the unavatar URL path without an allowlist.
- Any `image/*` content type was served from the app's own origin, including `image/svg+xml`, which is stored XSS on the origin.

### 6. MEDIUM: no rate limiting, no security headers
- Every route that launches Chromium or fetches remote content was unlimited.
- The site sent no CSP, `frame-ancestors`, `nosniff` or Referrer-Policy headers, and it sent `X-Powered-By`.

### 7. LOW: build safety disabled
`typescript.ignoreBuildErrors: true` let type errors ship. Type checking now passes and is back on.

---

## b) What changed

| Commit | Change |
|---|---|
| `ea8c0bb` (your commit) | `next` 15.5.2 → **15.5.29**, `react`/`react-dom` 19.1.0 → **19.3.1**, `puppeteer` 24 → **26.0.0**, `eslint-config-next` 15.5.29, `postcss` override ≥ 8.5.34, `zod` added. **`npm audit`: 0 vulnerabilities.** |
| `9fa2f2f` | New `src/lib/safe-fetch.ts`: an SSRF-safe image fetcher. Details below. New `src/lib/pfp.ts`: a platform allowlist and username validation. |
| `eda2b58` | All three render routes rebuilt on `src/lib/render.ts`. Details below. `/api/render` now uses a zod schema, a 16 MB body cap and at most 12 distinct avatars. `/api/pfp` links are resolved in-process (no self-request). |
| `cfea552` | Rate limits: 15 renders per minute per IP, 60 pfp lookups per minute per IP. `/api/pfp` responses send `nosniff` and a sandbox CSP. Fixed the broken "titter" provider (it now uses `x`). |
| `170bdac` | Security headers: CSP, `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`/`frame-ancestors`, HSTS, `Permissions-Policy` and COOP. `X-Powered-By` removed. **The image optimizer is disabled** (`images.unoptimized`), so `/_next/image` and its sharp/libvips attack surface are gone. Type checking is back on. |
| `e02600c` | Hardened `Dockerfile`, `.dockerignore` and `docker-compose.yml`. Details below. |

**SSRF-safe fetcher (`safe-fetch.ts`):**
- Only http/https on ports 80 and 443.
- DNS is resolved inside the socket's `lookup`, and **every** resolved IP must be public. Private, loopback, link-local, CGNAT, metadata, IPv4-mapped, 6to4 and NAT64 addresses are blocked. Because the check happens in the lookup, DNS rebinding can't slip past it.
- Redirects are followed manually and each hop is re-validated.
- 5 MB size cap and 8 s timeout.
- The body must pass a magic-byte check for PNG, JPEG, GIF or WebP. SVG and HTML are never accepted.

**Render routes (`render.ts`):**
- Every value is escaped, colours are allowlisted, and images must be verified `data:` URIs.
- Inside Chromium: page JavaScript is off, a CSP sits in the document, **every network request is aborted**, and DNS and the proxy are black-holed.
- Chromium gets a minimal environment, so none of the app's environment variables reach it.
- At most 2 browsers run at once, with a small queue, and output height is capped.
- Errors return a generic message; no stack traces are returned.

**Docker files:**
- Multi-stage build on `node:24-trixie-slim`, using Debian's `chromium` package (which gets security updates).
- `npm ci --ignore-scripts`, standalone output, **`USER node`**, and a `HEALTHCHECK`.
- npm, npx and corepack are removed from the runtime image; there's no curl, wget or git.
- Compose: no published ports, `read_only`, **`noexec` tmpfs for /tmp**, `cap_drop: [ALL]`, `no-new-privileges`, `cpus: 1.5`, `mem_limit: 1g` and `pids_limit`.

**Verified locally:**
- The production build passes.
- Instagram and Discord renders still work, including GitHub, Discord CDN and uploaded avatars.
- Injection payloads (`<script>`, `<iframe>`, `<img>`, CSS `url()`) render as plain text.
- SSRF attempts got **zero hits** on a canary listener. The attempts covered `127.0.0.1`, `localhost`, `169.254.169.254`, `[::ffff:127.0.0.1]`, decimal IPs, DNS names resolving to 127.0.0.1, `file://`, and SVG with external refs.
- The rate limit returns 429 after the limit.
- In the container: uid 1000, the filesystem is read-only, and a binary copied into /tmp **cannot be executed**.

---

## c) Most likely entry point for the miner

**React2Shell (CVE-2025-55182) on `next@15.5.2`. This is by far the most likely.**

- It needs nothing but the URL: one unauthenticated POST to `/`, with no app-specific knowledge.
- This exact version range was mass-scanned and exploited from early December 2025. Dropping XMRig disguised as a system process (`redis-server`, `kswapd0`, etc.) was the dominant payload in those campaigns.
- The app ran 15.5.2 unpatched for about a year, in a Nixpacks container **running as root**, with no CPU limit.
- The `/.env`, `/tmp/.env` and `/phpinfo.php` probes in your logs are the same generic scanner families that also fire React2Shell payloads.

The other candidates:
- The Chromium HTML injection (#3) would need a working renderer exploit chain.
- The sharp/libvips RCEs (#2) were disclosed later (Oct 2026) and need a crafted image routed through `/_next/image`.

Both were real, but neither is the drive-by, one-request bug that bots spray. To confirm, search the Coolify/Traefik access logs for POSTs to `/` carrying a `Next-Action` header and a multipart body. Those would be the first requests before the miner appeared.

---

## d) Secrets to rotate

**No secrets were found in the code or anywhere in the git history.** I checked all 21 commits, including deleted files, for keys, tokens, passwords, connection strings and private keys. The app reads no environment variables except the optional ones this audit added. `IG_APP_ID` is Instagram's public web-app constant, not a secret.

Because an attacker had code execution, **as root, inside this app's container**, treat these as exposed anyway:
1. **Every environment variable Coolify set on this application**, including build-time variables. Process env is readable by RCE.
2. **Anything this container could reach over the network without credentials**: other services on the same Coolify Docker network. If any of them trust "internal" traffic (Redis/DB without a password, admin panels), rotate their credentials and add passwords.
3. **If the miner process was running on the host** rather than only inside this container: the Coolify instance itself. That means `APP_KEY` and the DB/Redis passwords in `/data/coolify/source/.env`, **the SSH keys Coolify uses to manage servers** (`/data/coolify/ssh/keys`), every other app's env vars, and any registry or Git tokens configured in Coolify. On a host-level compromise, rebuilding the VPS is the only trustworthy fix. Check with `docker ps -q | xargs -n1 docker top` to see which container the `redis-server` process belongs to.

---

## e) Not fixed automatically: what you need to do

1. **Clean the server before deploying.** Redeploying doesn't remove a host-level foothold.
   - Kill the miner.
   - Check the host for persistence: crontabs (`/etc/cron*`, `crontab -l` for every user), systemd units, `~/.ssh/authorized_keys`, `/etc/ld.so.preload`, unknown binaries in `/tmp`, `/var/tmp` and `/dev/shm`.
   - Rebuild the VPS if the miner ran outside a container.
2. **Switch the Coolify build pack from Nixpacks to Dockerfile** (or to Docker Compose using `docker-compose.yml`). Without this the app still runs as root with no limits. (`nixpacks.toml` + `engines` pin Node 22 so Nixpacks builds keep working meanwhile — its default Node 18 can't build the upgraded dependencies.)
   - With the Dockerfile build pack, set the CPU and memory limits in Coolify's *Resource Limits*.
   - Add `--cap-drop=ALL --security-opt=no-new-privileges=true` under *Custom Docker Options*. Check that your Coolify version accepts `--read-only` and `--tmpfs` there; if it doesn't, use the compose build pack instead.
3. **Next.js 15 reaches end of life on 2027-01-31.** After that date it gets no security patches. Plan the upgrade to Next 16 within the next 7 weeks.
4. **Chromium's own sandbox is off in Docker.** Docker's default seccomp profile blocks the user namespaces it needs. The renderer now only ever sees inert, escaped HTML with JS and network disabled, and the container is locked down, so the remaining risk is a crafted-image bug in Chromium's decoders. To close that too, run the container with a seccomp profile that allows `clone`/`unshare` user namespaces, and set `CHROMIUM_NO_SANDBOX=0`.
5. **Rate limiting is in memory, per instance.** It reads the last `X-Forwarded-For` entry, which Traefik appends. If you put Cloudflare in front, set `TRUSTED_IP_HEADER=cf-connecting-ip` and allow only Cloudflare IPs to reach the origin. Otherwise every request looks like it comes from a Cloudflare IP.
6. **The CSP allows `'unsafe-inline'` scripts.** Next's inline hydration needs it unless you add nonce middleware, which would make the page dynamic. The page has no user-generated HTML, so the practical risk is low.
7. **Third-party font:** `@tutla/design/styles` imports Google Fonts at runtime. The CSP allows `fonts.googleapis.com` and `fonts.gstatic.com` for it. Bundle the font in the design package to drop that dependency.
8. **No auth is possible here.** The app is public by design. Abuse is bounded by the rate limits, the render concurrency cap and the container resource limits.
