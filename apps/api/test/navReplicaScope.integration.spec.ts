/**
 * The order-portfolio replica follows its season scope (#107, N2c): a season entering the scope is
 * read from rowversion 0; a header moved into scope brings lines and extensions below their own
 * watermarks; an item first referenced by a line is fetched by key; each header page commits with its
 * children and checkpoint in one transaction; and the report serves a season only once a run covering
 * it has completed every step (`completedScope`, dated by `completedAt` in the same write), pending until
 * then (#253); a later failed run leaves it served, marked behind (#319, owner #128 b).
 *
 * NAV is an in-memory model answering the replica's queries by table, rowversion window and key list;
 * PostgreSQL is the real test database.
 */

import { randomUUID } from 'crypto';

import pino from 'pino';
import { beforeEach, describe, expect, it } from 'vitest';

import type { PrismaClient } from '@luke/db';
import { PORTAFOGLIO_STATE_TABLE, syncPortafoglioNow } from '@luke/nav';

import { recordReplicaFailure, type ReplicaState } from '../src/lib/replicaAvailability';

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
interface NavDoc {
  no: string;
  season: string;
  rv: number;
  extRv: number;
  lines: NavLine[];
  /** Document type: 1 (order), 5 (return), any other outside the replica. */
  type: number;
  /** Whether NAV holds a reservation for each of its lines. */
  reserved?: boolean;
  /** Whether NAV holds a DDT picking for each of its lines. */
  picked?: boolean;
}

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
          // The reconciliation's one statement (headers LEFT JOIN lines) is told apart from the header reads.
          const table = sql.includes('"headerNo"') ? 'reconciliation' : /FROM \[[^$]+\$([^\]]+)\]/.exec(sql)?.[1] ?? '';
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
          // A read binding no season (the reconciliation's key re-read) reads every season.
          const seasonal = seasons.length ? nav.docs.filter(d => seasons.includes(d.season)) : nav.docs;
          // The replica's document filter: orders and returns.
          const scoped = sql.includes('sh.[Document Type] IN (1, 5)') ? seasonal.filter(d => [1, 5].includes(d.type)) : seasonal;
          const docNos = values('d');

          switch (table) {
            case 'reconciliation': {
              // Only an outer join answers a header with no line.
              const outer = /LEFT JOIN \[[^$]+\$Sales Line\]/.test(sql);
              return {
                recordset: scoped.flatMap((d): Record<string, unknown>[] => {
                  const header = { headerType: d.type, headerNo: d.no };
                  if (d.lines.length) return d.lines.map(l => ({ ...header, documentType: d.type, documentNo: d.no, lineNo: l.lineNo }));
                  return outer ? [{ ...header, documentType: null, documentNo: null, lineNo: null }] : [];
                }),
              };
            }
            case 'Sales Header':
              return {
                recordset: select(
                  scoped.map(d => ({ no_: d.no, documentType: d.type, sellingSeasonCode: d.season, shortcutDimension2Code: BRAND, navRowversion: String(d.rv) })),
                  r => r.no_,
                ),
              };
            case 'Sales Line':
              return {
                recordset: select(
                  scoped.flatMap(d =>
                    d.lines.map(l => ({ documentType: d.type, documentNo: d.no, lineNo: l.lineNo, type: 19, no_: l.item, navRowversion: String(l.rv) }))
                  ),
                  r => r.documentNo,
                ),
              };
            case 'Sales Header Extension':
              return {
                recordset: select(scoped.map(d => ({ documentType: d.type, documentNo: d.no, navRowversion: String(d.extRv) })), r => r.documentNo),
              };
            case 'DDT_Picking Line':
              return {
                recordset: nav.docs
                  .filter(d => d.picked && docNos.includes(d.no))
                  .flatMap(d => d.lines.map(l => ({ orderNo: d.no, orderLineNo: l.lineNo, qtyTotale: 1 }))),
              };
            case 'Reserv__Assign_ Link':
              return {
                recordset: nav.docs
                  .filter(d => d.reserved && docNos.includes(d.no))
                  .flatMap(d => d.lines.map(l => ({ salesDocumentNo: d.no, salesLineNo: l.lineNo, dateReservation: new Date('2035-01-01') }))),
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
  type: 1,
  rv: rv(),
  extRv: rv(),
  lines: items.map((item, i) => ({ lineNo: (i + 1) * 10_000, item, rv: rv() })),
});
const docs = (count: number, season: string) => Array.from({ length: count }, (_, i) => doc(`SO${uid}${i}`, season));

const sync = (pool: NavPool, prune?: 'report' | 'apply') => syncPortafoglioNow(pool, 'ACME', prisma, logger, prune && { prune });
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

/** What the salesperson filter answers for a season: served from the replica, or why not. */
async function availability(seasonId: string): Promise<ReplicaState> {
  const caller = (await createCallerAs('admin')).sales.statistics.portafoglio;
  return (await caller.getFilters({ brandId, seasonId })).unavailable?.reason ?? 'ready';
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
    expect(await availability(seasonAId)).toBe('ready');
    const { completedAt, lastSyncedAt } = await headerState();

    await setActive(seasonAId, false);
    const empty = navPool(nav);
    expect((await sync(empty.pool)).error).toBeUndefined();
    expect(empty.sent).toEqual([]);
    // Nothing synced is no completion: the last one keeps its date.
    expect(await headerState()).toMatchObject({ scope: [], completedScope: [], completedAt, failedAt: null });
    // The run is an attempt all the same: the scheduler's interval counts from it (#311).
    expect((await headerState()).lastSyncedAt!.getTime()).toBeGreaterThan(lastSyncedAt!.getTime());
    expect(await availability(seasonAId)).toBe('inactive');

    await setActive(seasonAId, true);
    const back = navPool(nav);
    expect((await sync(back.pool)).error).toBeUndefined();
    expect(headerStart(back.sent)).toBe(0n);
    expect(await availability(seasonAId)).toBe('ready');
  });
});

describe('replica availability (completedScope)', () => {
  it('stays pending after a run that failed past its first header page, and is served once one completes', async () => {
    const nav: NavModel = { docs: docs(HEADER_PAGE + 1, SEASON_A), items: [] };
    breakLines(nav.docs.at(-1)!);
    expect(await runError(nav)).toBeDefined();
    expect(await prisma.navPfSalesHeader.count()).toBe(HEADER_PAGE);
    expect(await availability(seasonAId)).toBe('pending');

    nav.docs.at(-1)!.lines = [];
    expect(await runError(nav)).toBeUndefined();
    expect(await availability(seasonAId)).toBe('ready');
  });

  it('keeps a newly active season pending until a run covering it completes, the others served', async () => {
    const nav: NavModel = { docs: [doc(`SA${uid}`, SEASON_A), doc(`SB${uid}`, SEASON_B)], items: [] };
    expect(await runError(nav)).toBeUndefined();

    await setActive(seasonBId, true);
    // A run covering B that fails after B's headers are written does not complete it.
    nav.fail = table => table === 'Customer';
    expect(await runError(nav)).toBeDefined();
    expect(await prisma.navPfSalesHeader.count({ where: { sellingSeasonCode: SEASON_B } })).toBe(1);
    expect(await availability(seasonBId)).toBe('pending');
    expect(await availability(seasonAId)).toBe('ready');

    nav.fail = undefined;
    expect(await runError(nav)).toBeUndefined();
    expect(await availability(seasonBId)).toBe('ready');
  });

  it('stops serving a season left out of a run even when that run fails, and after it is activated again', async () => {
    const nav: NavModel = { docs: [doc(`SA${uid}`, SEASON_A), doc(`SB${uid}`, SEASON_B)], items: [] };
    await setActive(seasonBId, true);
    expect(await runError(nav)).toBeUndefined();
    expect(await availability(seasonBId)).toBe('ready');

    // B's replica rows stop following NAV once B leaves the scope, completed run or not.
    await setActive(seasonBId, false);
    nav.fail = table => table === 'Customer';
    expect(await runError(nav)).toBeDefined();
    expect(await availability(seasonBId)).toBe('inactive');

    // Active again, B waits for a run covering it: the failed run's start dropped it from the scope.
    await setActive(seasonBId, true);
    expect(await runError(nav)).toBeDefined();
    expect(await availability(seasonBId)).toBe('pending');
    expect(await availability(seasonAId)).toBe('ready');
  });
});

describe('run outcome (#319, owner #128 b)', () => {
  it('dates a completion in the same write as its scope, and keeps both through a run that fails after writing', async () => {
    const nav: NavModel = { docs: [doc(`SA${uid}`, SEASON_A)], items: [] };
    const before = new Date();
    expect(await runError(nav)).toBeUndefined();
    const { completedAt } = await headerState();
    expect(completedAt!.getTime()).toBeGreaterThanOrEqual(before.getTime());

    // A later run writes headers, then fails; the scheduler records the failure.
    nav.docs.push(doc(`SN${uid}`, SEASON_A));
    nav.fail = table => table === 'Customer';
    expect(await runError(nav)).toBeDefined();
    expect(await prisma.navPfSalesHeader.count({ where: { no_: `SN${uid}` } })).toBe(1);
    await recordReplicaFailure(prisma, PORTAFOGLIO_STATE_TABLE, logger);

    expect(await headerState()).toMatchObject({ completedScope: [SEASON_A], completedAt });
    const filters = await (await createCallerAs('admin')).sales.statistics.portafoglio.getFilters({ brandId, seasonId: seasonAId });
    expect(filters.unavailable).toBeNull();
    expect(filters.freshness).toEqual([{ source: 'orders', completedAt, behind: true }]);

    // The next completed run clears the failure, and with it the notice.
    nav.fail = undefined;
    expect(await runError(nav)).toBeUndefined();
    expect((await headerState()).failedAt).toBeNull();
    expect((await (await createCallerAs('admin')).sales.statistics.portafoglio.getFilters({ brandId, seasonId: seasonAId })).freshness)
      .toMatchObject([{ behind: false }]);
  });

  it('a failed first run creates a row that never looks synced, and keeps its failure until a run completes', async () => {
    const nav: NavModel = { docs: [doc(`SA${uid}`, SEASON_A)], items: [] };
    await recordReplicaFailure(prisma, PORTAFOGLIO_STATE_TABLE, logger);
    const { failedAt } = await headerState();
    expect(await headerState()).toMatchObject({ lastSyncedAt: null, rowCount: 0, completedAt: null, failedAt: expect.any(Date) });
    expect(await availability(seasonAId)).toBe('failing');
    expect((await (await createCallerAs('admin')).sales.statistics.portafoglio.getSyncState()).tables).toEqual([]);

    // A run that writes pages, then fails: the pages' state writes keep the failure.
    nav.fail = table => table === 'Customer';
    expect(await runError(nav)).toBeDefined();
    expect(await headerState()).toMatchObject({ failedAt, completedAt: null });

    nav.fail = undefined;
    expect(await runError(nav)).toBeUndefined();
    expect(await headerState()).toMatchObject({ failedAt: null, completedAt: expect.any(Date) });
    expect(await availability(seasonAId)).toBe('ready');
  });

  it('dates the next automatic sync one interval after the last attempt, a failed one included (#320)', async () => {
    const nextSyncAt = async () => (await (await createCallerAs('admin')).sales.statistics.portafoglio.getSyncState()).nextSyncAt;
    const plusInterval = (at: Date | null) => new Date(at!.getTime() + 30 * 60_000);
    const schedule = await prisma.navSyncFilter.create({
      data: { entity: 'portafoglio', mode: 'all', navNos: [], autoSyncEnabled: true, intervalMinutes: 30 },
    });
    expect(await nextSyncAt()).toBeNull(); // no attempt yet

    // Failures that wrote nothing: each moves the next sync on.
    await recordReplicaFailure(prisma, PORTAFOGLIO_STATE_TABLE, logger);
    const first = (await headerState()).failedAt;
    expect(await nextSyncAt()).toEqual(plusInterval(first));
    await new Promise(resolve => setTimeout(resolve, 5));
    await recordReplicaFailure(prisma, PORTAFOGLIO_STATE_TABLE, logger);
    const second = (await headerState()).failedAt;
    expect(second!.getTime()).toBeGreaterThan(first!.getTime());
    expect(await nextSyncAt()).toEqual(plusInterval(second));

    // A completed run clears the failure: the next sync counts from its write.
    expect(await runError({ docs: [doc(`SA${uid}`, SEASON_A)], items: [] })).toBeUndefined();
    expect(await nextSyncAt()).toEqual(plusInterval((await headerState()).lastSyncedAt));

    // An attempt in the future (a restored backup, a clock set back) counts as due now, as the scheduler reads it (#311).
    await prisma.navPfSyncState.update({
      where: { tableName: PORTAFOGLIO_STATE_TABLE },
      data: { failedAt: new Date(Date.now() + 24 * 60 * 60_000) },
    });
    const before = Date.now();
    const dueAt = await nextSyncAt();
    expect(dueAt!.getTime()).toBeGreaterThanOrEqual(before);
    expect(dueAt!.getTime()).toBeLessThanOrEqual(Date.now());

    await prisma.navSyncFilter.update({ where: { id: schedule.id }, data: { autoSyncEnabled: false } });
    expect(await nextSyncAt()).toBeNull();
  });
});

describe('reconciliation (#124 b)', () => {
  /** One run in `prune` mode: its result. */
  const run = (nav: NavModel, prune: 'report' | 'apply') => sync(navPool(nav).pool, prune);
  const rows = async (no: string) => ({
    header: await prisma.navPfSalesHeader.findUnique({ where: { no_: no }, select: { documentType: true, sellingSeasonCode: true } }),
    lines: await prisma.navPfSalesLine.count({ where: { documentNo: no } }),
    exts: await prisma.navPfSalesHeaderExt.count({ where: { documentNo: no } }),
    dates: await prisma.navPfDatePrenotazione.count({ where: { salesDocumentNo: no } }),
    picks: await prisma.navPfDdtPicking.count({ where: { orderNo: no } }),
  });
  /** `d` with a reservation and a DDT picking in NAV for each of its lines. */
  const withAggregates = (d: NavDoc): NavDoc => ({ ...d, reserved: true, picked: true });

  it('removes a document NAV no longer holds, with its children: counted, then applied', async () => {
    const gone = doc(`GO${uid}`, SEASON_A, ['I1', 'I2']);
    const kept = doc(`KE${uid}`, SEASON_A, ['I1']);
    const nav: NavModel = { docs: [gone, kept], items: [] };
    expect((await run(nav, 'apply')).pruned).toEqual({ headers: 0, lines: 0, moved: 0, applied: true });
    const before = await rows(gone.no);

    nav.docs = [kept];
    const report = await run(nav, 'report');
    expect(report.error).toBeUndefined();
    expect(report.pruned).toEqual({ headers: 1, lines: 2, moved: 0, applied: false });
    expect(await rows(gone.no)).toEqual(before);

    const applied = await run(nav, 'apply');
    expect(applied.pruned).toEqual({ headers: 1, lines: 2, moved: 0, applied: true });
    expect(await rows(gone.no)).toEqual({ header: null, lines: 0, exts: 0, dates: 0, picks: 0 });
    expect(await rows(kept.no)).toMatchObject({ lines: 1, exts: 1 });
    expect(await availability(seasonAId)).toBe('ready');
  });

  it('removes the aggregates of a removed document, which no later batch reads again', async () => {
    const gone = withAggregates(doc(`GA${uid}`, SEASON_A, ['I1']));
    const kept = withAggregates(doc(`KA${uid}`, SEASON_A, ['I1']));
    const nav: NavModel = { docs: [gone, kept], items: [] };
    await run(nav, 'apply');
    expect((await rows(gone.no)).dates).toBe(1);

    nav.docs = [kept];
    await run(nav, 'apply');
    expect(await rows(gone.no)).toMatchObject({ dates: 0, picks: 0 });
    expect(await rows(kept.no)).toMatchObject({ dates: 1, picks: 1 });
  });

  it('keeps a document NAV moved to an inactive season, with NAV row, lines, extension and aggregates, in either mode', async () => {
    const moved = withAggregates(doc(`MO${uid}`, SEASON_A, ['I1']));
    const nav: NavModel = { docs: [moved], items: [] };
    await run(nav, 'apply');

    moved.season = SEASON_B;
    moved.rv = rv();
    // Updating a moved document removes nothing: report mode writes it too, once.
    const result = await run(nav, 'report');
    expect(result.pruned).toEqual({ headers: 0, lines: 0, moved: 1, applied: false });
    expect((await run(nav, 'report')).pruned).toMatchObject({ moved: 0 });
    expect(await rows(moved.no)).toEqual({ header: { documentType: 1, sellingSeasonCode: SEASON_B }, lines: 1, exts: 1, dates: 1, picks: 1 });
  });

  it('removes one line NAV deleted, and the lines of a document left with none, keeping both headers', async () => {
    const one = doc(`ON${uid}`, SEASON_A, ['I1', 'I2']);
    const empty = doc(`EM${uid}`, SEASON_A, ['I1']);
    const nav: NavModel = { docs: [one, empty], items: [] };
    await run(nav, 'apply');

    one.lines.pop();
    empty.lines = [];
    expect((await run(nav, 'apply')).pruned).toEqual({ headers: 0, lines: 2, moved: 0, applied: true });
    expect(await rows(one.no)).toMatchObject({ header: { documentType: 1 }, lines: 1, exts: 1 });
    expect(await rows(empty.no)).toMatchObject({ header: { documentType: 1 }, lines: 0, exts: 1 });
  });

  it('keeps the lines and extensions NAV lists for a header the run has not replicated yet', async () => {
    const nav: NavModel = { docs: [doc(`SO${uid}`, SEASON_A)], items: [] };
    await run(nav, 'apply');
    // Headers below the header watermark (committed after its bound), children above theirs.
    const lined = { ...doc(`TL${uid}`, SEASON_A, ['I1']), rv: 0 };
    const bare = { ...doc(`TB${uid}`, SEASON_A), rv: 0 };
    nav.docs.push(lined, bare);

    expect((await run(nav, 'apply')).pruned).toEqual({ headers: 0, lines: 0, moved: 0, applied: true });
    expect(await rows(lined.no)).toMatchObject({ header: null, lines: 1, exts: 1 });
    expect(await rows(bare.no)).toMatchObject({ header: null, exts: 1 });
  });

  it('touches only the identity NAV lacks when one number exists under two document types', async () => {
    const order = doc(`TW${uid}`, SEASON_A, ['I1']);
    const nav: NavModel = { docs: [order], items: [] };
    await run(nav, 'apply');
    // Lines of the return with the same number, which NAV does not hold.
    await prisma.navPfSalesLine.create({ data: { documentType: 5, documentNo: order.no, lineNo: 10_000 } });

    expect((await run(nav, 'apply')).pruned).toMatchObject({ headers: 0, lines: 1 });
    expect(await prisma.navPfSalesLine.findMany({ where: { documentNo: order.no }, select: { documentType: true } })).toEqual([
      { documentType: 1 },
    ]);
  });

  it('removes a header whose number NAV now holds only under the other type, out of the active seasons', async () => {
    const order = doc(`TY${uid}`, SEASON_A, ['I1']);
    const nav: NavModel = { docs: [order], items: [] };
    await run(nav, 'apply');

    nav.docs = [{ ...doc(order.no, SEASON_B), type: 5 }];
    expect((await run(nav, 'apply')).pruned).toEqual({ headers: 1, lines: 1, moved: 0, applied: true });
    expect(await rows(order.no)).toMatchObject({ header: null, lines: 0 });
  });

  it('removes lines and extensions of other document types (L50), and leaves inactive seasons alone', async () => {
    const inactive = doc(`IN${uid}`, SEASON_B, ['I1']);
    const nav: NavModel = { docs: [doc(`SO${uid}`, SEASON_A), inactive], items: [] };
    await setActive(seasonBId, true);
    await run(nav, 'apply');
    await setActive(seasonBId, false);
    nav.docs = nav.docs.filter(d => d !== inactive);
    // An invoice NAV still holds in the active season, copied before lines took the header's filter.
    nav.docs.push({ ...doc(`IV${uid}`, SEASON_A, ['I1']), type: 3 });
    await prisma.navPfSalesLine.create({ data: { documentType: 3, documentNo: `IV${uid}`, lineNo: 10_000 } });
    await prisma.navPfSalesHeaderExt.create({ data: { documentType: 3, documentNo: `IV${uid}` } });

    expect((await run(nav, 'apply')).pruned).toMatchObject({ headers: 0, lines: 1 });
    expect(await rows(`IV${uid}`)).toMatchObject({ lines: 0, exts: 0 });
    expect(await rows(inactive.no)).toMatchObject({ header: { sellingSeasonCode: SEASON_B }, lines: 1, exts: 1 });
  });

  it('deletes nothing and completes nothing when its NAV read fails', async () => {
    const gone = doc(`GF${uid}`, SEASON_A, ['I1']);
    const nav: NavModel = { docs: [gone, doc(`SO${uid}`, SEASON_A)], items: [] };
    await run(nav, 'apply');
    await prisma.navPfSyncState.update({ where: { tableName: PORTAFOGLIO_STATE_TABLE }, data: { completedScope: [] } });

    nav.docs = nav.docs.filter(d => d !== gone);
    nav.fail = table => table === 'reconciliation';
    const result = await run(nav, 'apply');
    expect(result.error).toContain('reconciliation');
    expect(result.pruned).toBeUndefined();
    expect(await rows(gone.no)).toMatchObject({ header: { documentType: 1 }, lines: 1 });
    expect((await headerState()).completedScope).toEqual([]);
  });

  it('replaces the aggregates of a document whose reservation and picking NAV dropped (L46)', async () => {
    const d = withAggregates(doc(`RS${uid}`, SEASON_A, ['I1', 'I2']));
    const nav: NavModel = { docs: [d], items: [] };
    await run(nav, 'report');
    expect((await rows(d.no)).dates).toBe(2);

    d.reserved = false;
    d.picked = false;
    await run(nav, 'report');
    expect(await rows(d.no)).toMatchObject({ dates: 0, picks: 0 });
  });

  it('only counts by default: a run with no mode removes nothing', async () => {
    const gone = doc(`DF${uid}`, SEASON_A, ['I1']);
    const nav: NavModel = { docs: [gone, doc(`SO${uid}`, SEASON_A)], items: [] };
    await run(nav, 'apply');

    nav.docs = nav.docs.filter(d => d !== gone);
    expect((await sync(navPool(nav).pool)).pruned).toEqual({ headers: 1, lines: 1, moved: 0, applied: false });
    expect(await rows(gone.no)).toMatchObject({ header: { documentType: 1 }, lines: 1, exts: 1 });
  });

  it('removes nothing when the key read of a candidate fails, keeping a moved document whole', async () => {
    const moved = withAggregates(doc(`RF${uid}`, SEASON_A, ['I1']));
    const nav: NavModel = { docs: [moved], items: [] };
    await run(nav, 'apply');
    await prisma.navPfSyncState.update({ where: { tableName: PORTAFOGLIO_STATE_TABLE }, data: { completedScope: [] } });

    moved.season = SEASON_B;
    moved.rv = rv();
    nav.fail = (table, keyed) => table === 'Sales Header' && keyed;
    const result = await run(nav, 'apply');
    expect(result.error).toContain('reconciliation');
    expect(result.pruned).toBeUndefined();
    expect(await rows(moved.no)).toEqual({ header: { documentType: 1, sellingSeasonCode: SEASON_A }, lines: 1, exts: 1, dates: 1, picks: 1 });
    expect((await headerState()).completedScope).toEqual([]);
  });

  it('fails the run only in apply mode when PostgreSQL refuses a removal, and reports no partial count', async () => {
    const gone = doc(`PF${uid}`, SEASON_A, ['I1']);
    const nav: NavModel = { docs: [gone, doc(`SO${uid}`, SEASON_A)], items: [] };
    await run(nav, 'apply');
    nav.docs = nav.docs.filter(d => d !== gone);
    // Only the reconciliation deletes extensions: refuse that statement.
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION refuse_ext_delete() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'extension delete refused'; END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER refuse_ext_delete BEFORE DELETE ON nav_pf_sales_header_ext
      FOR EACH STATEMENT EXECUTE FUNCTION refuse_ext_delete()`);
    try {
      const report = await run(nav, 'report');
      expect(report.error).toBeUndefined();
      expect(report.pruned).toBeUndefined();

      const applied = await run(nav, 'apply');
      expect(applied.error).toContain('reconciliation');
      expect(applied.pruned).toBeUndefined();
      expect(await rows(gone.no)).toMatchObject({ header: { documentType: 1 }, lines: 1, exts: 1 });
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS refuse_ext_delete ON nav_pf_sales_header_ext');
      await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS refuse_ext_delete()');
    }
  });
});

