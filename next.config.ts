import path from "node:path";
import type { NextConfig } from "next";

const isDev = process.env.NODE_ENV !== "production";

// The app is a single client page that only talks to its own /api routes.
// Inline scripts are needed for Next's hydration payload (no nonce middleware,
// so the page stays static); the important parts are no third-party script
// origins, no framing, no plugins and no base-uri hijacking.
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  // Avatar previews show whatever URL the user pastes, plus blob: for the result.
  "img-src 'self' data: blob: https: http:",
  `connect-src 'self'${isDev ? " ws: wss:" : ""}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  ...(isDev ? [] : [{ key: "Strict-Transport-Security", value: "max-age=31536000" }]),
];

const nextConfig: NextConfig = {
  // Docker build sets NEXT_OUTPUT=standalone; nixpacks/`next start` keeps the default.
  output: process.env.NEXT_OUTPUT === "standalone" ? "standalone" : undefined,
  outputFileTracingRoot: path.resolve("."),
  poweredByHeader: false,
  productionBrowserSourceMaps: false,
  // The app never uses next/image: turn the optimizer (and its sharp/libvips
  // attack surface, which has had several RCEs) off entirely.
  images: { unoptimized: true },
  serverExternalPackages: ["puppeteer", "puppeteer-core"],
  transpilePackages: ["@tutla/design"],
  eslint: { ignoreDuringBuilds: true },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
