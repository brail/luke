import { fileURLToPath } from 'url';

import { defineConfig } from 'vitest/config';

/**
 * Unit tier of `apps/web`, deliberately restricted to **pure** modules under `src/lib/`:
 * formatting, style calculations, error mapping — plus the server-start hook `src/instrumentation.ts`,
 * which runs in Node by definition, the headers `next.config.js` declares, and the session cookie
 * Auth.js sets (`src/lib/__tests__/authCookies.test.ts`). They run in `node`, without jsdom.
 *
 * Components and hooks are tested elsewhere: in a real Chromium by the browser tier
 * (`vitest.browser.config.mts`, `*.browser.test.tsx`), and end to end by the Playwright smoke
 * suite (`tests/smoke/`). Keeping this tier Node-only is what lets `pnpm test` and
 * `.husky/pre-push` run it without provisioning a browser.
 *
 * The `test` task in `turbo.json` does not filter packages, so `pnpm test` and CI pick up this
 * suite with no other changes.
 */
export default defineConfig({
  test: {
    // Its own module cache: the shared default is cleared by every test task at once (#350).
    fsModuleCachePath: fileURLToPath(
      new URL('./node_modules/.vitest-cache/unit', import.meta.url)
    ),
    globals: true,
    environment: 'node',
    include: ['src/lib/**/*.test.ts', 'src/instrumentation.test.ts', 'src/nextConfig.test.ts'],
    // next-auth imports `next/server` without an extension, which Node's ESM loader refuses; inlined,
    // Vite resolves it as Next's own bundler does.
    server: { deps: { inline: ['next-auth'] } },
  },
});
