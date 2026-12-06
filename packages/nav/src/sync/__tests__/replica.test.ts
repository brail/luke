import { describe, expect, it, vi } from 'vitest';

import { syncKimoNow } from '../kimo.js';
import { REPLICA_TX_OPTIONS } from '../pgUpsert.js';
import { syncPortafoglioNow } from '../portafoglio.js';
import { NAV_LONG_QUERY_TIMEOUT_MS } from '../utils.js';

import { fakeNavPool, fakeReplicaPrisma, timeoutOf } from './fixtures.js';

import type mssql from 'mssql';
import type { Logger } from 'pino';

// Every replica read runs with the long timeout, and every incremental table reads inside its
// rowversion window (#107): the shared loop composes each page, so no table can leave it out.

const logger = { child: () => logger, info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger; // Only what the syncs call.

const replicaPrisma = (seasons: string[] = ['FW27']) =>
  fakeReplicaPrisma(null, {
    season: { findMany: vi.fn(async () => seasons.map(code => ({ code }))) },
    navPfSalesHeader: { findMany: vi.fn(async () => [{ no_: 'SO1' }]), deleteMany: vi.fn(async () => ({ count: 0 })) },
    navPfSalesLine: { findMany: vi.fn(async () => []) },
    navPfSalesHeaderExt: { findMany: vi.fn(async () => []) },
    navPfDatePrenotazione: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    navPfDdtPicking: { deleteMany: vi.fn(async () => ({ count: 0 })) },
  });

const inWindow = (sql?: string) => sql?.includes('< CONVERT(binary(8), @rvMax) ORDER BY') ?? false;

describe('replica syncs', () => {
  it('portafoglio: six incremental tables in their window, every replica read under the long timeout', async () => {
    const { pool, replicaReads } = fakeNavPool();

    const result = await syncPortafoglioNow(pool, 'ACME', replicaPrisma().prisma, logger);

    expect(result.error).toBeUndefined();
    expect(replicaReads().filter(r => inWindow(r.sql))).toHaveLength(6);
    expect(replicaReads().every(r => timeoutOf(r) === NAV_LONG_QUERY_TIMEOUT_MS)).toBe(true);
  });

  it('portafoglio: reads the lines and extensions of each header page again, by document number', async () => {
    const { pool, replicaReads } = fakeNavPool([[{ no_: 'SO1', navRowversion: '5' }, { no_: 'SO2', navRowversion: '6' }]]);

    await syncPortafoglioNow(pool, 'ACME', replicaPrisma().prisma, logger);

    const byKey = replicaReads().filter(r => r.inputs['k0'] === 'SO1' && r.inputs['k1'] === 'SO2');
    expect(byKey.map(r => r.sql?.match(/(sl|she)\.\[Document No_\] IN/)?.[1])).toEqual(['sl', 'she']);
    expect(byKey.every(r => !r.sql?.includes('@rv'))).toBe(true);
  });

  it('portafoglio: lines and extensions take the header\'s document types (L50)', async () => {
    const { pool, replicaReads } = fakeNavPool();

    await syncPortafoglioNow(pool, 'ACME', replicaPrisma().prisma, logger);

    const table = (sql?: string) => /FROM \[ACME\$([^\]]+)\]/.exec(sql ?? '')?.[1];
    const children = replicaReads().filter(r => inWindow(r.sql) && ['Sales Line', 'Sales Header Extension'].includes(table(r.sql) ?? ''));
    expect(children).toHaveLength(2);
    expect(children.every(r => r.sql?.includes('sh.[Document Type] IN (1, 5)'))).toBe(true);
  });

  it('portafoglio: every replica write transaction carries the replica options', async () => {
    const { prisma } = replicaPrisma();

    await syncPortafoglioNow(fakeNavPool().pool, 'ACME', prisma, logger);

    const calls = vi.mocked(prisma.$transaction).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(call => call[1] === REPLICA_TX_OPTIONS)).toBe(true);
  });

  it('portafoglio: records the run seasons as completed, dated in the same write, only when every step succeeded', async () => {
    const ok = replicaPrisma(['FW27', 'SS28']);
    await syncPortafoglioNow(fakeNavPool().pool, 'ACME', ok.prisma, logger);
    expect(ok.update).toHaveBeenCalledWith({
      where: { tableName: 'nav_pf_sales_header' },
      data: { completedScope: ['FW27', 'SS28'], completedAt: expect.any(Date), failedAt: null },
    });

    const failing = replicaPrisma();
    vi.mocked(failing.prisma.$queryRaw).mockRejectedValueOnce(new Error('backfill failed'));
    const result = await syncPortafoglioNow(fakeNavPool().pool, 'ACME', failing.prisma, logger);
    expect(result.error).toContain('backfill failed');
    expect(failing.update).not.toHaveBeenCalled();
  });

  it('portafoglio: with no active season, records the empty scope and queries NAV for nothing', async () => {
    const { pool, requests } = fakeNavPool();
    const empty = replicaPrisma([]);

    const result = await syncPortafoglioNow(pool, 'ACME', empty.prisma, logger);

    expect(result.error).toBeUndefined();
    expect(requests).toHaveLength(0);
    expect(empty.updateMany).toHaveBeenCalledWith({
      where: { tableName: { in: ['nav_pf_sales_header', 'nav_pf_sales_line', 'nav_pf_sales_header_ext'] } },
      data: { scope: [] },
    });
  });

  it('kimo: two incremental tables in their window, under the long timeout', async () => {
    const { pool, replicaReads } = fakeNavPool();

    const result = await syncKimoNow(pool, 'ACME', replicaPrisma().prisma, logger);

    expect(result.error).toBeUndefined();
    expect(replicaReads().filter(r => inWindow(r.sql))).toHaveLength(2);
    expect(replicaReads().every(r => timeoutOf(r) === NAV_LONG_QUERY_TIMEOUT_MS)).toBe(true);
  });

  /** The KIMO completion marker: `completedAt` on the header row (#319, L58). */
  const kimoCompletion = {
    where: { tableName: 'nav_kimo_sales_header' },
    create: { tableName: 'nav_kimo_sales_header', completedAt: expect.any(Date) },
    update: { completedAt: expect.any(Date), failedAt: null },
  };

  it('kimo: records its completion once both tables synced', async () => {
    const ok = replicaPrisma();
    expect((await syncKimoNow(fakeNavPool().pool, 'ACME', ok.prisma, logger)).error).toBeUndefined();
    expect(ok.upsert).toHaveBeenCalledWith(kimoCompletion);
    // After the tables' own state writes: the marker comes last.
    expect(ok.upsert.mock.calls.at(-1)?.[0]).toEqual(kimoCompletion);
  });

  it('kimo: records no completion when the lines fail after the header table committed', async () => {
    const { pool } = fakeNavPool();
    const request = pool.request.bind(pool);
    // NAV refuses the lines read only: the header table has already synced.
    // The fake pool is a plain object: its `request` is replaced in place.
    (pool as { request: typeof pool.request }).request = (conf?: mssql.config) => {
      const req = request(conf);
      const query = req.query.bind(req);
      return Object.assign(req, {
        query: (sql: string) => (sql.includes('Sales Order Line]') ? Promise.reject(new Error('lines failed')) : query(sql)),
      });
    };
    const partial = replicaPrisma();
    const result = await syncKimoNow(pool, 'ACME', partial.prisma, logger);
    expect(result.error).toContain('lines failed');
    expect(result.stats).toHaveLength(1);
    expect(partial.upsert).not.toHaveBeenCalledWith(kimoCompletion);
  });

  it('kimo: fails the run when its completion cannot be recorded', async () => {
    const broken = replicaPrisma();
    // Only the completion write fails: the tables' state writes carry no `completedAt`.
    broken.upsert.mockImplementation(async (args: unknown) => {
      const update = typeof args === 'object' && args !== null && 'update' in args ? args.update : undefined;
      if (typeof update === 'object' && update !== null && 'completedAt' in update) throw new Error('state down');
      return {};
    });
    expect((await syncKimoNow(fakeNavPool().pool, 'ACME', broken.prisma, logger)).error).toBe('state down');
  });
});
