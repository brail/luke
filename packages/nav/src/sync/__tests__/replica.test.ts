import { describe, expect, it, vi } from 'vitest';

import { syncKimoNow } from '../kimo.js';
import { syncPortafoglioNow } from '../portafoglio.js';
import { NAV_LONG_QUERY_TIMEOUT_MS } from '../utils.js';

import { fakeNavPool, fakeReplicaPrisma, timeoutOf } from './fixtures.js';

import type { Logger } from 'pino';

// Every replica read runs with the long timeout, and every incremental table reads inside its
// rowversion window (#107): the shared loop composes each page, so no table can leave it out.

const logger = { child: () => logger, info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger; // Only what the syncs call.

const replicaPrisma = () =>
  fakeReplicaPrisma(null, {
    season: { findMany: vi.fn(async () => [{ code: 'FW27' }]) },
    navPfSalesHeader: { findMany: vi.fn(async () => [{ no_: 'SO1' }]) },
  }).prisma;

const inWindow = (sql?: string) => sql?.includes('< CONVERT(binary(8), @rvMax) ORDER BY') ?? false;

describe('replica syncs', () => {
  it('portafoglio: six incremental tables in their window, every replica read under the long timeout', async () => {
    const { pool, replicaReads } = fakeNavPool();

    const result = await syncPortafoglioNow(pool, 'ACME', replicaPrisma(), logger);

    expect(result.error).toBeUndefined();
    expect(replicaReads().filter(r => inWindow(r.sql))).toHaveLength(6);
    expect(replicaReads().every(r => timeoutOf(r) === NAV_LONG_QUERY_TIMEOUT_MS)).toBe(true);
  });

  it('kimo: two incremental tables in their window, under the long timeout', async () => {
    const { pool, replicaReads } = fakeNavPool();

    const result = await syncKimoNow(pool, 'ACME', replicaPrisma(), logger);

    expect(result.error).toBeUndefined();
    expect(replicaReads().filter(r => inWindow(r.sql))).toHaveLength(2);
    expect(replicaReads().every(r => timeoutOf(r) === NAV_LONG_QUERY_TIMEOUT_MS)).toBe(true);
  });
});
