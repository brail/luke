/**
 * Every response Next serves tells the browser not to show it inside another site's frame, without
 * relying on the reverse proxy in front, which is outside this repository.
 */

import { createRequire } from 'node:module';

import { describe, expect, it } from 'vitest';

import type { NextConfig } from 'next';

// next.config.js is CommonJS, read by Next itself: loaded here as Next loads it.
const nextConfig = createRequire(import.meta.url)('../next.config.js') as NextConfig;

describe('next.config.js headers', () => {
  it('forbid framing on every path', async () => {
    const rules = (await nextConfig.headers?.()) ?? [];

    expect(rules).toContainEqual({
      source: '/:path*',
      headers: expect.arrayContaining([
        { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
        { key: 'X-Frame-Options', value: 'DENY' },
      ]),
    });
  });
});
