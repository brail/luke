/**
 * The restore's reset inventory (#311): each entry runs on its own, and the copies with a fill in
 * flight do not store a read begun before the reset — the latest migration name, the idempotency
 * results (a running request keeps its reservation but stores no result).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PrismaClient } from '@luke/db';

import { forgetLatestMigrationName, getLatestMigrationName } from '../src/lib/backup/dumpPipeline';
import { runRestoreResets } from '../src/lib/backup/restoreResets';
import { IdempotencyStore } from '../src/lib/idempotency';

describe('runRestoreResets', () => {
  it('runs every entry, logging one that throws', async () => {
    const after = vi.fn();
    const log = { error: vi.fn() };
    await runRestoreResets({} as PrismaClient, log, [ // no entry here reads the client
      { name: 'broken', reset: () => { throw new Error('boom'); } },
      { name: 'after', reset: after },
    ]);
    expect(after).toHaveBeenCalledOnce();
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ reset: 'broken' }), expect.any(String));
  });
});

describe('latest migration name after a reset', () => {
  afterEach(() => forgetLatestMigrationName());

  it('does not store a read begun before the reset, and reads again after it', async () => {
    forgetLatestMigrationName();
    let answer!: (rows: { migration_name: string }[]) => void;
    const queryRaw = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }))
      .mockResolvedValueOnce([{ migration_name: 'restored' }]);
    const prisma = { $queryRaw: queryRaw } as unknown as PrismaClient; // only the call the reader makes

    const before = getLatestMigrationName(prisma);
    forgetLatestMigrationName();
    answer([{ migration_name: 'pre-restore' }]);
    expect(await before).toBe('pre-restore');

    expect(await getLatestMigrationName(prisma)).toBe('restored');
    expect(await getLatestMigrationName(prisma)).toBe('restored'); // now cached
    expect(queryRaw).toHaveBeenCalledTimes(2);
  });
});

describe('idempotency results after a reset', () => {
  const store = new IdempotencyStore();
  afterEach(() => store.clear());
  afterEach(() => store.stop());

  it('forgets stored results', () => {
    const reserved = store.begin('k1', 'POST', '/x', '{}');
    if (reserved.kind !== 'reserved') throw new Error(reserved.kind);
    store.complete('k1', reserved.token, 'done');
    expect(store.begin('k1', 'POST', '/x', '{}')).toEqual({ kind: 'hit', response: 'done' });

    store.forgetResults();
    expect(store.begin('k1', 'POST', '/x', '{}')).toMatchObject({ kind: 'reserved' });
  });

  it('keeps a running reservation, whose completion stores no result', () => {
    const reserved = store.begin('k2', 'POST', '/x', '{}');
    if (reserved.kind !== 'reserved') throw new Error(reserved.kind);
    store.forgetResults();
    expect(store.begin('k2', 'POST', '/x', '{}')).toEqual({ kind: 'inFlight' }); // still one execution

    store.complete('k2', reserved.token, 'computed before the restore');
    expect(store.begin('k2', 'POST', '/x', '{}')).toMatchObject({ kind: 'reserved' });
  });
});
