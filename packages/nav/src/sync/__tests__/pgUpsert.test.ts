import { describe, expect, it, vi } from 'vitest';

import type { PrismaClient } from '@luke/db';

import { PgParams } from '../../queries/pgParams.js';
import { bulkUpsert, incrementalPageSql, rowversionWindow, SS_CHUNK, syncIncremental } from '../pgUpsert.js';
import { NAV_LONG_QUERY_TIMEOUT_MS } from '../utils.js';

import { fakeNavPool, fakeReplicaPrisma, timeoutOf } from './fixtures.js';

import type mssql from 'mssql';
import type { Logger } from 'pino';

/** A Prisma client that records each raw statement and its parameters. */
function fakePrisma() {
  const executeRawUnsafe = vi.fn(async (_sql: string, ..._params: unknown[]) => 0);
  return { prisma: { $executeRawUnsafe: executeRawUnsafe } as unknown as PrismaClient, executeRawUnsafe }; // Only the method bulkUpsert calls.
}

describe('bulkUpsert', () => {
  it('inserts every column and updates only the non-key ones', async () => {
    const { prisma, executeRawUnsafe } = fakePrisma();
    await bulkUpsert(prisma, 'nav_pf_items', ['no'], [
      { no: 'A1', description: 'Coat', navRowversion: '42' },
      { no: 'A2', description: null, navRowversion: 43 },
    ]);

    expect(executeRawUnsafe).toHaveBeenCalledTimes(1);
    const [sql, ...params] = executeRawUnsafe.mock.calls[0]!;
    expect(sql).toBe(
      'INSERT INTO "nav_pf_items" ("no", "description", "navRowversion") VALUES ($1, $2, $3), ($4, $5, $6) ' +
        'ON CONFLICT ("no") DO UPDATE SET "description" = EXCLUDED."description", "navRowversion" = EXCLUDED."navRowversion"'
    );
    // Values are always bound, never inlined; bigint columns are converted, missing values are null.
    expect(params).toEqual(['A1', 'Coat', 42n, 'A2', null, 43n]);
  });

  it('converts the bigint columns the caller declares', async () => {
    const { prisma, executeRawUnsafe } = fakePrisma();
    await bulkUpsert(prisma, 't', ['entryNo'], [{ entryNo: '7', headerEntryNo: 8, name: 'x' }], ['entryNo', 'headerEntryNo']);
    expect(executeRawUnsafe.mock.calls[0]!.slice(1)).toEqual([7n, 8n, 'x']);
  });

  it('splits more than 500 rows into several statements', async () => {
    const { prisma, executeRawUnsafe } = fakePrisma();
    const rows = Array.from({ length: 1001 }, (_, i) => ({ id: i, value: `v${i}` }));
    await bulkUpsert(prisma, 't', ['id'], rows, []);
    expect(executeRawUnsafe.mock.calls.map(call => call.length - 1)).toEqual([1000, 1000, 2]);
  });

  it('inserts rows made only of key columns, leaving an existing row as it is', async () => {
    const { prisma, executeRawUnsafe } = fakePrisma();
    await bulkUpsert(prisma, 't', ['a', 'b'], [{ a: 1, b: 2 }], []);
    expect(executeRawUnsafe.mock.calls[0]![0]).toBe('INSERT INTO "t" ("a", "b") VALUES ($1, $2) ON CONFLICT ("a", "b") DO NOTHING');
  });

  it('refuses rows whose columns differ from the first row, writing nothing', async () => {
    const { prisma, executeRawUnsafe } = fakePrisma();
    await expect(bulkUpsert(prisma, 't', ['id'], [{ id: 1, a: 'x' }, { id: 2, b: 'y' }], [])).rejects.toThrow(
      'bulkUpsert t: rows do not all have the same columns'
    );
    expect(executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('writes nothing for no rows', async () => {
    const { prisma, executeRawUnsafe } = fakePrisma();
    await bulkUpsert(prisma, 't', ['id'], []);
    expect(executeRawUnsafe).not.toHaveBeenCalled();
  });
});

describe('PgParams', () => {
  it('numbers placeholders after the base values', () => {
    const params = new PgParams(['season', 'brand']);
    expect(params.add('X')).toBe('$3');
    expect(params.add(4)).toBe('$4');
    expect(params.values).toEqual(['season', 'brand', 'X', 4]);
  });
});

describe('syncIncremental', () => {
  const logger = { debug: vi.fn() } as unknown as Logger; // Only what the loop calls.
  // Past Number.MAX_SAFE_INTEGER, so a value taken through Number would lose its last digits.
  const STORED = 9_007_199_254_740_993n;
  const BOUND = 9_007_199_254_750_000n;

  const rows = (from: bigint, count: number) =>
    Array.from({ length: count }, (_, i) => ({ k: i, navRowversion: (from + BigInt(i)).toString() }));

  const spec = { table: 't', pk: ['k'], rowversionColumn: 'x.[timestamp]', select: 'x.k AS "k"', from: 'X x' };

  it('converts the parameters, not the column, and excludes the bound itself', () => {
    expect(rowversionWindow('x.[timestamp]')).toBe(
      'x.[timestamp] > CONVERT(binary(8), @rv) AND x.[timestamp] < CONVERT(binary(8), @rvMax)'
    );
  });

  it('composes each page: the table filter AND the window, rowversion added and ascending', () => {
    const req = {} as mssql.Request; // `where` below binds nothing.
    expect(incrementalPageSql({ ...spec, where: () => 'x.a = 1 OR x.b = 2' }, req)).toBe(
      `SELECT TOP (${SS_CHUNK}) x.k AS "k", CONVERT(BIGINT, x.[timestamp]) AS "navRowversion" FROM X x ` +
        `WHERE (x.a = 1 OR x.b = 2) AND ${rowversionWindow('x.[timestamp]')} ORDER BY x.[timestamp]`
    );
    expect(incrementalPageSql(spec, req)).toContain(`WHERE ${rowversionWindow('x.[timestamp]')} ORDER BY`);
  });

  it('reads every page under one bound taken at the start, and keeps the last row written as watermark', async () => {
    const full = rows(STORED + 1n, SS_CHUNK);
    const lastOfFull = BigInt(full.at(-1)!.navRowversion);
    const { pool, requests, replicaReads } = fakeNavPool([full, rows(lastOfFull + 1n, 2)], { bound: BOUND });
    const { prisma, upsert } = fakeReplicaPrisma(STORED);

    const stats = await syncIncremental(pool, prisma, logger, spec);

    expect(requests.length - replicaReads().length).toBe(1);
    expect(replicaReads().map(p => p.inputs)).toEqual([
      { rv: STORED, rvMax: BOUND },
      { rv: lastOfFull, rvMax: BOUND },
    ]);
    expect(replicaReads().every(p => timeoutOf(p) === NAV_LONG_QUERY_TIMEOUT_MS)).toBe(true);
    expect(stats.rowsUpserted).toBe(SS_CHUNK + 2);
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: expect.objectContaining({ lastRowversion: lastOfFull + 2n }) })
    );
  });

  it("stops after a full page followed by an empty one, keeping the full page's last row", async () => {
    const full = rows(STORED + 1n, SS_CHUNK);
    const { pool } = fakeNavPool([full, []], { bound: BOUND });
    const { prisma, upsert } = fakeReplicaPrisma(STORED);

    await syncIncremental(pool, prisma, logger, spec);

    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: expect.objectContaining({ lastRowversion: BigInt(full.at(-1)!.navRowversion) }) })
    );
  });

  it('logs how many rowversions an open NAV transaction kept out of the run', async () => {
    const debug = vi.fn();
    const { pool } = fakeNavPool([], { bound: BOUND, dbts: BOUND + 4n });
    await syncIncremental(pool, fakeReplicaPrisma(STORED).prisma, { debug } as unknown as Logger, spec); // Only `debug`.
    expect(debug).toHaveBeenCalledWith(expect.objectContaining({ table: 't', heldBack: '5' }), 'nav replica sync done');
  });
});
