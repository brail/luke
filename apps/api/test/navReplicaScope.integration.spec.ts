/**
 * The order-portfolio replica follows its season scope (#107, N2c): a season entering the scope is
 * read from rowversion 0; a header moved into scope brings lines and extensions below their own
 * watermarks; an item first referenced by a line is fetched by key; each header page commits with its
 * children and checkpoint in one transaction; and the report reads the replica for a season only once
 * a run covering it has completed every step (`completedScope`).
 *
 * NAV is an in-memory model answering the replica's queries by table, rowversion window and key list;
 * PostgreSQL is the real test database.
 */

import { randomUUID } from 'crypto';

import pino from 'pino';
import { beforeEach, describe, expect, it } from 'vitest';

import type { PrismaClient } from '@luke/db';
import { PORTAFOGLIO_STATE_TABLE, syncPortafoglioNow } from '@luke/nav';

import { createCallerAs, setupTestDb } from './helpers';

/** The mssql pool the sync reads NAV through (`mssql` is `@luke/nav`'s dependency, not the API's). */
type NavPool = Parameters<typeof syncPortafoglioNow>[0];

const logger = pino({ level: 'silent' });
const uid = randomUUID().substring(0, 5).toUpperCase();
const BRAND = `RB${uid}`;
const SEASON_A = `RA${uid}`;
const SEASON_B = `RX${uid}`;
/** Headers per page in the sync (`HEADER_CHUNK`): one more makes a second page. */
const HEADER_PAGE = 1_000;

interface NavLine { lineNo: number | string; item: string; rv: number }
interface NavDoc { no: string; season: string; rv: number; extRv: number; lines: NavLine[] }

/** The NAV tables the portfolio replica reads; every other table answers no row. */
interface NavModel {
  docs: NavDoc[];
  items: { no: string; rv: number }[];
  /** Fails a read of `table` when it returns true. */
  fail?: (table: string, keyed: boolean) => boolean;
}

/** One request the sync sent: its table, its inputs, and whether it read by key or by window. */
interface SentRead { table: string; keyed: boolean; inputs: Record<string, unknown> }

let nextRv = 1;
/** A NAV rowversion, always above the previous one: every edit takes the next. */
const rv = () => nextRv++;

/** An mssql pool over `nav`: answers by `FROM` table, `@rv`/`@rvMax` window, `@k…` keys and `@s…` seasons. */
function navPool(nav: NavModel) {
  const sent: SentRead[] = [];
  const pool = {
    request: () => {
      const inputs: Record<string, unknown> = {};
      const req = {
        input: (name: string, _type: unknown, value: unknown) => ((inputs[name] = value), req),
        query: async (sql: string) => {
          if (sql.includes('MIN_ACTIVE_ROWVERSION()')) {
            return { recordset: [{ bound: String(nextRv), dbts: String(nextRv - 1) }] };
          }
          const table = /FROM \[[^$]+\$([^\]]+)\]/.exec(sql)?.[1] ?? '';
          const values = (prefix: string) =>
            Object.entries(inputs).filter(([k]) => new RegExp(`^${prefix}\\d+$`).test(k)).map(([, v]) => v);
          const keys = values('k');
          const keyed = keys.length > 0;
          sent.push({ table, keyed, inputs });
          if (nav.fail?.(table, keyed)) throw new Error(`NAV read of ${table} failed`);

          const seasons = values('s');
          const top = Number(/TOP \((\d+)\)/.exec(sql)?.[1] ?? Infinity);
          const inWindow = (v: number) => keyed || (v > Number(inputs['rv']) && v < Number(inputs['rvMax']));
          const select = <T extends { navRowversion: string }>(rows: T[], key: (r: T) => string) =>
            rows
              .filter(r => (keyed ? keys.includes(key(r)) : inWindow(Number(r.navRowversion))))
              .sort((a, b) => Number(a.navRowversion) - Number(b.navRowversion))
              .slice(0, top);
          const scoped = nav.docs.filter(d => seasons.includes(d.season));

          switch (table) {
            case 'Sales Header':
              return {
                recordset: select(
                  scoped.map(d => ({ no_: d.no, documentType: 1, sellingSeasonCode: d.season, shortcutDimension2Code: BRAND, navRowversion: String(d.rv) })),
                  r => r.no_,
                ),
              };
            case 'Sales Line':
              return {
                recordset: select(
                  scoped.flatMap(d =>
                    d.lines.map(l => ({ documentType: 1, documentNo: d.no, lineNo: l.lineNo, type: 19, no_: l.item, navRowversion: String(l.rv) }))
                  ),
                  r => r.documentNo,
                ),
              };
            case 'Sales Header Extension':
              return {
                recordset: select(scoped.map(d => ({ documentType: 1, documentNo: d.no, navRowversion: String(d.extRv) })), r => r.documentNo),
              };
            case 'Item': {
              // The item filter: items some sales line references, in any season.
              const referenced = new Set(nav.docs.flatMap(d => d.lines.map(l => l.item)));
              const items = nav.items.filter(i => referenced.has(i.no));
              return { recordset: select(items.map(i => ({ no_: i.no, navRowversion: String(i.rv) })), r => r.no_) };
            }
            default:
              return { recordset: [] };
          }
        },
      };
      return req;
    },
  } as unknown as NavPool; // Only `request()`, with `input` and `query`.
  return { pool, sent };
}

let prisma: PrismaClient;
let brandId: string;
let seasonAId: string;
let seasonBId: string;

beforeEach(async () => {
  prisma = await setupTestDb();
  nextRv = 1;
  const [brand, a, b] = await Promise.all([
    prisma.brand.create({ data: { code: BRAND, name: `Replica brand ${uid}`, isActive: true } }),
    prisma.season.create({ data: { code: SEASON_A, name: `Replica A ${uid}`, year: 2035, isActive: true } }),
    prisma.season.create({ data: { code: SEASON_B, name: `Replica B ${uid}`, year: 2036, isActive: false } }),
  ]);
  brandId = brand.id;
  seasonAId = a.id;
  seasonBId = b.id;
});

const doc = (no: string, season: string, items: string[] = []): NavDoc => ({
  no,
  season,
  rv: rv(),
  extRv: rv(),
  lines: items.map((item, i) => ({ lineNo: (i + 1) * 10_000, item, rv: rv() })),
});
const docs = (count: number, season: string) => Array.from({ length: count }, (_, i) => doc(`SO${uid}${i}`, season));

const sync = (pool: NavPool) => syncPortafoglioNow(pool, 'ACME', prisma, logger);
/** One run against `nav`: its error, if any. */
const runError = async (nav: NavModel) => (await sync(navPool(nav).pool)).error;
/** Gives `d` a line PostgreSQL refuses, so the page writing it fails. */
const breakLines = (d: NavDoc) => {
  d.lines = [{ lineNo: 'not a number', item: '', rv: rv() }];
};
const setActive = (seasonId: string, isActive: boolean) => prisma.season.update({ where: { id: seasonId }, data: { isActive } });
const headerState = () => prisma.navPfSyncState.findUniqueOrThrow({ where: { tableName: PORTAFOGLIO_STATE_TABLE } });
/** The `@rv` the run's first windowed sales-header read started from. */
const headerStart = (sent: SentRead[]) => sent.find(r => r.table === 'Sales Header' && !r.keyed)?.inputs['rv'];

/** Whether the salesperson filter answers from the replica: the NAV path refuses here, with no NAV configured. */
async function readsReplica(seasonId: string): Promise<boolean> {
  const caller = (await createCallerAs('admin')).sales.statistics.portafoglio;
  return caller.getFilters({ brandId, seasonId }).then(
    () => true,
    (err: { code?: string }) => {
      expect(err.code).toBe('PRECONDITION_FAILED');
      return false;
    }
  );
}

describe('season scope', () => {
  it('brings the lines and extension of a header moved into scope, below their own watermarks', async () => {
    const moved = doc(`MV${uid}`, SEASON_B, [`IT${uid}`]);
    const nav: NavModel = { docs: [doc(`SO${uid}`, SEASON_A, [`IT${uid}`]), moved], items: [{ no: `IT${uid}`, rv: rv() }] };
    expect(await runError(nav)).toBeUndefined();
    const lineWatermark = (await prisma.navPfSyncState.findUniqueOrThrow({ where: { tableName: 'nav_pf_sales_line' } })).lastRowversion;

    // An edit moves the header into the active season: only its own rowversion changes.
    moved.season = SEASON_A;
    moved.rv = rv();
    expect(await runError(nav)).toBeUndefined();

    expect(await prisma.navPfSalesLine.count({ where: { documentNo: moved.no } })).toBe(1);
    expect(await prisma.navPfSalesHeaderExt.count({ where: { documentNo: moved.no } })).toBe(1);
    const lineState = await prisma.navPfSyncState.findUniqueOrThrow({ where: { tableName: 'nav_pf_sales_line' } });
    expect(lineState.lastRowversion).toBe(lineWatermark);
  });

  it('fetches an item first referenced by a line, below the item watermark, also after a failed run', async () => {
    // The item watermark passes an item no line references yet.
    const old = { no: `OLD${uid}`, rv: rv() };
    const recent = { no: `NEW${uid}`, rv: rv() };
    const nav: NavModel = { docs: [doc(`SN${uid}`, SEASON_A, [recent.no])], items: [old, recent] };
    expect(await runError(nav)).toBeUndefined();
    expect(await prisma.navPfItem.count({ where: { no_: old.no } })).toBe(0);

    nav.docs.push(doc(`SO${uid}`, SEASON_A, [old.no]));
    nav.fail = (table, keyed) => table === 'Item' && keyed;
    expect(await runError(nav)).toContain('NAV read of Item failed');
    expect(await prisma.navPfItem.count({ where: { no_: old.no } })).toBe(0);

    nav.fail = undefined;
    expect(await runError(nav)).toBeUndefined();
    expect(await prisma.navPfItem.count({ where: { no_: old.no } })).toBe(1);
  });

  it('rolls back a header page whose children fail to write, keeps the earlier page, and resumes after it', async () => {
    const nav: NavModel = { docs: docs(HEADER_PAGE + 1, SEASON_A), items: [] };
    const last = nav.docs.at(-1)!;
    breakLines(last);

    expect(await runError(nav)).toBeDefined();
    const firstPageEnd = BigInt(nav.docs[HEADER_PAGE - 1]!.rv);
    expect((await headerState()).lastRowversion).toBe(firstPageEnd);
    expect(await prisma.navPfSalesHeader.count()).toBe(HEADER_PAGE);

    last.lines = [{ lineNo: 10_000, item: '', rv: rv() }];
    const { pool, sent } = navPool(nav);
    expect((await sync(pool)).error).toBeUndefined();
    expect(headerStart(sent)).toBe(firstPageEnd);
    expect(await prisma.navPfSalesHeader.count()).toBe(HEADER_PAGE + 1);
  });

  it('reads from 0 a season added back after a run that dropped it failed past its first page', async () => {
    const nav: NavModel = { docs: [...docs(HEADER_PAGE + 1, SEASON_A), doc(`B${uid}`, SEASON_B)], items: [] };
    await setActive(seasonBId, true);
    expect(await runError(nav)).toBeUndefined();

    // B leaves the scope; A changes enough for two pages; the second page fails.
    await setActive(seasonBId, false);
    for (const d of nav.docs.filter(d => d.season === SEASON_A)) d.rv = rv();
    breakLines(nav.docs.at(-2)!);
    expect(await runError(nav)).toBeDefined();
    expect((await headerState()).scope).toEqual([SEASON_A]);

    nav.docs.at(-2)!.lines = [];
    await setActive(seasonBId, true);
    const { pool, sent } = navPool(nav);
    expect((await sync(pool)).error).toBeUndefined();
    expect(headerStart(sent)).toBe(0n);
  });

  it('records an empty scope with no active season, querying NAV for nothing, and reads a season back from 0', async () => {
    const nav: NavModel = { docs: [doc(`SO${uid}`, SEASON_A)], items: [] };
    expect(await runError(nav)).toBeUndefined();
    expect(await readsReplica(seasonAId)).toBe(true);

    await setActive(seasonAId, false);
    const empty = navPool(nav);
    expect((await sync(empty.pool)).error).toBeUndefined();
    expect(empty.sent).toEqual([]);
    expect(await headerState()).toMatchObject({ scope: [], completedScope: [] });
    expect(await readsReplica(seasonAId)).toBe(false);

    await setActive(seasonAId, true);
    const back = navPool(nav);
    expect((await sync(back.pool)).error).toBeUndefined();
    expect(headerStart(back.sent)).toBe(0n);
    expect(await readsReplica(seasonAId)).toBe(true);
  });
});

describe('replica availability (completedScope)', () => {
  it('stays on NAV after a run that failed past its first header page, and moves to the replica once one completes', async () => {
    const nav: NavModel = { docs: docs(HEADER_PAGE + 1, SEASON_A), items: [] };
    breakLines(nav.docs.at(-1)!);
    expect(await runError(nav)).toBeDefined();
    expect(await prisma.navPfSalesHeader.count()).toBe(HEADER_PAGE);
    expect(await readsReplica(seasonAId)).toBe(false);

    nav.docs.at(-1)!.lines = [];
    expect(await runError(nav)).toBeUndefined();
    expect(await readsReplica(seasonAId)).toBe(true);
  });

  it('keeps a newly active season on NAV until a run covering it completes, the others on the replica', async () => {
    const nav: NavModel = { docs: [doc(`SA${uid}`, SEASON_A), doc(`SB${uid}`, SEASON_B)], items: [] };
    expect(await runError(nav)).toBeUndefined();

    await setActive(seasonBId, true);
    // A run covering B that fails after B's headers are written does not complete it.
    nav.fail = table => table === 'Customer';
    expect(await runError(nav)).toBeDefined();
    expect(await prisma.navPfSalesHeader.count({ where: { sellingSeasonCode: SEASON_B } })).toBe(1);
    expect(await readsReplica(seasonBId)).toBe(false);
    expect(await readsReplica(seasonAId)).toBe(true);

    nav.fail = undefined;
    expect(await runError(nav)).toBeUndefined();
    expect(await readsReplica(seasonBId)).toBe(true);
  });

  it('stops serving a season left out of a run even when that run fails, and after it is activated again', async () => {
    const nav: NavModel = { docs: [doc(`SA${uid}`, SEASON_A), doc(`SB${uid}`, SEASON_B)], items: [] };
    await setActive(seasonBId, true);
    expect(await runError(nav)).toBeUndefined();
    expect(await readsReplica(seasonBId)).toBe(true);

    // B's replica rows stop following NAV once B leaves the scope, completed run or not.
    await setActive(seasonBId, false);
    nav.fail = table => table === 'Customer';
    expect(await runError(nav)).toBeDefined();
    expect(await readsReplica(seasonBId)).toBe(false);

    await setActive(seasonBId, true);
    expect(await runError(nav)).toBeDefined();
    expect(await readsReplica(seasonBId)).toBe(false);
    expect(await readsReplica(seasonAId)).toBe(true);
  });
});
