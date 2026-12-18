/**
 * Every response Next serves tells the browser not to show it inside another site's frame and, in a
 * production build, to keep to https, without relying on the reverse proxy in front, which is outside
 * this repository.
 */

import { createRequire } from 'node:module';

import { afterEach, describe, expect, it, vi } from 'vitest';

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

  describe('HSTS', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    const hsts = async () =>
      ((await nextConfig.headers?.()) ?? [])
        .flatMap(rule => rule.headers)
        .filter(header => header.key === 'Strict-Transport-Security');

    // Inert over plain HTTP (RFC 6797 §8.1). No subdomains: the RC is served on one of production's.
    it('is sent for 180 days by a production build', async () => {
      vi.stubEnv('NODE_ENV', 'production');

      expect(await hsts()).toEqual([{ key: 'Strict-Transport-Security', value: 'max-age=15552000' }]);
    });

    it('is not sent outside production', async () => {
      vi.stubEnv('NODE_ENV', 'development');

      expect(await hsts()).toEqual([]);
    });
  });
});
