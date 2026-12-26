/**
 * The brand-logo upload route checks `brands:create` on the real session.
 * `brandLogo.routes.integration.spec.ts` mocks that check to an admin, so it proves nothing for the
 * other roles: here a real signed token goes through `requireSessionWithPermission`. Editor and
 * viewer get 403 before the file is read, and nothing is stored. Admin gets past the check — a
 * request without a file answers 400, not 403 — without touching storage.
 */

import multipart from '@fastify/multipart';
import fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { PrismaClient } from '@luke/db';

import { createToken } from '../src/lib/auth';
import brandLogoRoutes from '../src/routes/brandLogo.routes';

import { createTestUser, setupTestDb } from './helpers';
import { multipartRequest, pngPart } from './helpers/multipart';

let prisma: PrismaClient;
let app: FastifyInstance;

beforeAll(async () => {
  prisma = await setupTestDb();
  app = fastify({ logger: false });
  await app.register(multipart);
  await app.register(brandLogoRoutes, { prisma });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

async function bearer(role: 'admin' | 'editor' | 'viewer') {
  const { user } = await createTestUser(role);
  return `Bearer ${createToken({ ...user, tokenVersion: user.tokenVersion ?? 0 }, Math.floor(Date.now() / 1000))}`;
}

const URL = '/upload/brand-logo/temp';

describe('the brand-logo upload route', () => {
  it.each(['editor', 'viewer'] as const)('refuses %s with 403 and stores nothing', async role => {
    const response = await app.inject({
      method: 'POST',
      url: URL,
      ...(await multipartRequest([pngPart('logo.png')], { authorization: await bearer(role) })),
    });

    expect(response.statusCode).toBe(403);
    expect(await prisma.fileObject.count()).toBe(0);
  });

  it('lets admin through the permission check', async () => {
    const response = await app.inject({
      method: 'POST',
      url: URL,
      ...(await multipartRequest([{ name: 'note', value: 'no file' }], { authorization: await bearer('admin') })),
    });

    expect(response.statusCode).toBe(400);
  });
});
