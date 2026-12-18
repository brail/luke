/**
 * The production header set, which the shared test server cannot show: it registers helmet with the
 * `test` configuration, where HSTS is off.
 */
import helmet from '@fastify/helmet';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildHelmetConfig } from '../helmet';

import type { FastifyInstance } from 'fastify';

describe('helmet in production', () => {
  let server: FastifyInstance;

  beforeAll(async () => {
    server = Fastify();
    await server.register(helmet, buildHelmetConfig('production'));
    server.get('/', async () => ({ ok: true }));
    await server.ready();
  });

  afterAll(async () => {
    await server.close();
  });

  // The RC is served on a subdomain of production: `includeSubDomains` would force it onto https.
  it('sends HSTS for 180 days, without subdomains or preload', async () => {
    const response = await server.inject({ method: 'GET', url: '/' });

    expect(response.headers['strict-transport-security']).toBe('max-age=15552000');
  });
});
