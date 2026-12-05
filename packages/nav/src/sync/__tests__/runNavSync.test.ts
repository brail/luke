import { describe, expect, it, vi } from 'vitest';

import type { PrismaClient } from '@luke/db';

import { runNavSync } from '../index.js';

import type { Logger } from 'pino';

// A failed entity must reach the caller as a failure (#107): before, it came back as an empty success.
vi.mock('../../config.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../config.js')>()),
  getNavDbConfig: vi.fn(async () => ({ company: 'ACME' })),
}));
// A pool that connects, whose query records its SQL and then fails.
const queries = vi.hoisted(() => [] as string[]);
vi.mock('../../client.js', () => ({
  getPool: vi.fn(async () => ({
    request: () => ({
      input: vi.fn(),
      query: async (sql: string) => {
        queries.push(sql);
        throw new Error('Invalid object name');
      },
    }),
  })),
}));

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger; // Only what the sync calls.
const prisma = {
  navSyncFilter: { findUnique: vi.fn(async () => ({ mode: 'all', navNos: [], active: true })) },
} as unknown as PrismaClient; // Only the filter the sync reads before its query.

describe('runNavSync', () => {
  it.each([
    ['vendor', '[ACME$Vendor]'],
    ['brand', '[ACME$Brand]'],
    ['season', '[ACME$Season]'],
  ] as const)('syncs %s from its own table, and throws when its query fails instead of reporting zero records', async (entity, table) => {
    queries.length = 0;
    await expect(runNavSync(prisma, vi.fn(), logger, entity)).rejects.toThrow('Invalid object name');
    expect(queries[0]).toContain(table);
  });
});
