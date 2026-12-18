/**
 * The repository root: where Turbopack resolves the workspace from, and where
 * standalone tracing starts. Next warns when the two differ, so they share it.
 */
const REPOSITORY_ROOT = require('path').resolve(__dirname, '../..');

/** @type {import('next').NextConfig} */
const nextConfig = {
  // The runtime image ships `.next/standalone`: the server and only the files
  // its traces name, instead of the workspace's whole node_modules
  // (apps/web/Dockerfile, tools/scripts/check-image-runtime.ts).
  output: 'standalone',
  outputFileTracingRoot: REPOSITORY_ROOT,
  transpilePackages: ['@luke/core'],
  typedRoutes: true,
  experimental: {
    proxyTimeout: 360_000, // 6 min: portfolio queries take ~3–4 min, plus 2 min of headroom
  },
  turbopack: {
    root: REPOSITORY_ROOT,
  },

  /**
   * Anti-framing on everything Next serves: no other site may show Luke's pages inside a frame.
   * CSP `frame-ancestors` is the standard control; `X-Frame-Options` covers the browsers that
   * ignore it. `'none'`/`DENY` because Luke frames none of its own pages; the API sends the same
   * values (helmet, `apps/api/src/lib/helmet.ts`: `X-Frame-Options` always, the CSP outside
   * development). Only this directive: a full CSP is a design of its own. Nothing here relies on
   * the reverse proxy, which this repository does not own.
   *
   * A production build also sends HSTS, as the API does: browsers ignore it over plain HTTP
   * (RFC 6797 §8.1), so it takes effect when the public URL switches to https. 180 days, without
   * `includeSubDomains`: the RC is served on a subdomain of production and may stay on HTTP.
   */
  async headers() {
    const hsts = process.env.NODE_ENV === 'production'
      ? [{ key: 'Strict-Transport-Security', value: 'max-age=15552000' }]
      : [];
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
          { key: 'X-Frame-Options', value: 'DENY' },
          ...hsts,
        ],
      },
    ];
  },

  /**
   * API proxy rewrites (Option B — single hostname via NPM → Next.js → API).
   *
   * In production, all traffic arrives on the public hostname (e.g. luke.febos.local).
   * The browser can only reach Next.js, so tRPC calls and downloads must be
   * forwarded to the API container via these rewrites.
   *
   * INTERNAL_API_URL points to the API container on the internal Docker network
   * (e.g. http://api:3001). The rewrites are generated at build time, so the image
   * takes it as a build argument (apps/web/Dockerfile); unset, it is the local
   * development API. The browser calls the API on the page's own origin
   * (`getApiBaseUrl()` in @luke/core), so these rewrites are what reaches it.
   *
   * Routes NOT proxied here (already handled by Next.js route handlers):
   *   /api/auth/...               → NextAuth
   *   /api/uploads/...            → app/api/uploads/[...path]/route.ts
   *   /upload/...                 → app/upload/[...path]/route.ts, which streams the body: this
   *                                 rewrite proxy forwards only the first
   *                                 `proxyClientMaxBodySize` bytes (10 MB) and drops the rest
   *
   * An API path missing from this list does NOT fail loudly: it falls through to Next's own
   * routing, which answers with the 404 page. A `fetch` caller sees `res.ok === false`, but an
   * `<a download>` caller just saves that HTML under the requested filename — which is how
   * backup downloads shipped 24KB of 404 page instead of the backup. To keep that impossible,
   * every raw browser-facing API route lives under `/download/` (GET, streamed responses),
   * wildcarded below, or `/upload/` (POST, streamed request bodies), served by its route handler, and
   * `apps/api/test/rawRouteProxy.spec.ts` fails the build on a route registered outside them.
   */
  async rewrites() {
    const apiUrl = process.env.INTERNAL_API_URL || 'http://localhost:3001';

    return [
      // tRPC batch/streaming
      { source: '/trpc/:path*',    destination: `${apiUrl}/trpc/:path*` },
      // Streamed downloads (backup blob/export, audit log CSV, season calendar exports)
      { source: '/download/:path*', destination: `${apiUrl}/download/:path*` },
      // SSE notifications push
      { source: '/api/sse',        destination: `${apiUrl}/api/sse` },
    ];
  },
};

module.exports = nextConfig;
