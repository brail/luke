/**
 * Order-portfolio statistics, read from the replica only (#253):
 * - the report keeps only complete lines (owner #46 a): the colour exists in the line's variant group,
 *   the item exists with the colour in its own variant group, and a SKU of the model has the colour;
 * - item attributes are the item's own, carry-over and must-buy flags those of the lowest SKU number;
 * - the salesperson filter offers exactly the salespersons the report can return (#240);
 * - every reader (both reports, both filters, the weekly-sales widget) serves a season only once a
 *   completed run covers it, and never an inactive season (owner #47 a, L45).
 */

import { randomUUID } from 'crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import type { PrismaClient } from '@luke/db';
import { PORTAFOGLIO_STATE_TABLE, queryPortafoglioFromPg, type PortafoglioSeasonState } from '@luke/nav';

import { createCallerAs, setupTestDb } from './helpers';

let prisma: PrismaClient;

const uid = randomUUID().substring(0, 5).toUpperCase();
const BRAND = `PB${uid}`;
/** A brand with no order at all. */
const BRAND_EMPTY = `PE${uid}`;
const SEASON_1 = `P1${uid}`;
const SEASON_2 = `P2${uid}`;
/** A season the replica holds only an order with no reported line for. */
const SEASON_3 = `P3${uid}`;
const SEASON_NAMES = { [SEASON_1]: `Portfolio S1 ${uid}`, [SEASON_2]: `Portfolio S2 ${uid}`, [SEASON_3]: `Portfolio S3 ${uid}` };

// The line's variant group and the item's differ, both holding the colour (NAV joins each on its own).
const LINE_GROUP = `GL${uid}`;
const ITEM_GROUP = `GI${uid}`;
const COLOUR = `C${uid}`;
/** In the line's group only. */
const COLOUR_NOT_IN_ITEM_GROUP = `CI${uid}`;
/** In both groups, with no SKU of the model. */
const COLOUR_WITHOUT_SKU = `CS${uid}`;
const MODEL = `M${uid}`;
/** Two SKUs of (MODEL, COLOUR) with discordant flags: the lowest number's count. */
const SKU_LOW = `M${uid}A`;
const SKU_HIGH = `M${uid}B`;
/** A model with a SKU but no item row. */
const MISSING_MODEL = `MX${uid}`;

/** Salespersons the report returns for season 1. */
const SP_ORDER = `SA${uid}`;
const SP_RETURN = `SR${uid}`;
const SP_EMPTY_COLOUR = `SE${uid}`;
/** Salespersons the report leaves out of season 1. */
const SP_SEASON_2 = `SS${uid}`;
const SP_OTHER_DOCUMENT_TYPE = `SD${uid}`;
const SP_OTHER_LINE_TYPE = `SL${uid}`;
const SP_NO_LINE = `SN${uid}`;
const SP_NO_VARIANT = `XV${uid}`;
const SP_NO_ITEM_COLOUR = `XC${uid}`;
const SP_NO_ITEM = `XI${uid}`;
const SP_NO_CARRY_OVER = `XO${uid}`;
const SP_NULL_COLOUR = `XN${uid}`;
const SP_SKU_LINE = `XS${uid}`;

let brandId: string;
let brandEmptyId: string;
let season1Id: string;
let season2Id: string;
let season3Id: string;

const COMPLETE = { no_: MODEL, constantVariableCode: COLOUR, constantAssortmentVarGrp: LINE_GROUP };

beforeAll(async () => {
  prisma = await setupTestDb();

  const [brand, brandEmpty, season1, season2, season3] = await Promise.all([
    prisma.brand.create({ data: { code: BRAND, name: `Portfolio brand ${uid}`, isActive: true } }),
    prisma.brand.create({ data: { code: BRAND_EMPTY, name: `Empty brand ${uid}`, isActive: true } }),
    prisma.season.create({ data: { code: SEASON_1, name: SEASON_NAMES[SEASON_1], year: 2032, isActive: true } }),
    prisma.season.create({ data: { code: SEASON_2, name: SEASON_NAMES[SEASON_2], year: 2033, isActive: true } }),
    prisma.season.create({ data: { code: SEASON_3, name: SEASON_NAMES[SEASON_3], year: 2034, isActive: true } }),
  ]);
  brandId = brand.id;
  brandEmptyId = brandEmpty.id;
  season1Id = season1.id;
  season2Id = season2.id;
  season3Id = season3.id;

  await prisma.navPfVariableCode.createMany({
    data: [
      // The report names the colour as the item's group describes it.
      { variableGroup: LINE_GROUP, variableCode: COLOUR, description: 'Line group colour' },
      { variableGroup: ITEM_GROUP, variableCode: COLOUR, description: 'Item group colour' },
    ],
  });
  await prisma.navPfVariableCode.createMany({
    data: [
      [LINE_GROUP, COLOUR_NOT_IN_ITEM_GROUP],
      [LINE_GROUP, COLOUR_WITHOUT_SKU], [ITEM_GROUP, COLOUR_WITHOUT_SKU],
      // An empty code is a value like any other: kept when its lookup rows exist.
      [LINE_GROUP, ''], [ITEM_GROUP, ''],
    ].map(([variableGroup, variableCode]) => ({ variableGroup, variableCode })),
  });
  const sku = (no_: string, modelItemNo: string, variableCode01: string, flag: number) => ({
    no_, modelItemNo, variableCode01, configuratorRelation: 3, constantAssortmentVarGrp: ITEM_GROUP,
    description: 'SKU description', carryOver: flag, mustBuy: flag,
  });
  await prisma.navPfItem.createMany({
    data: [
      { no_: MODEL, configuratorRelation: 2, constantAssortmentVarGrp: ITEM_GROUP, description: 'Model description' },
      // The higher number first: without the tie-break, insertion order would pick it.
      sku(SKU_HIGH, MODEL, COLOUR, 0),
      sku(SKU_LOW, MODEL, COLOUR, 1),
      sku(`M${uid}I`, MODEL, COLOUR_NOT_IN_ITEM_GROUP, 0),
      sku(`M${uid}E`, MODEL, '', 0),
      sku(`MX${uid}A`, MISSING_MODEL, COLOUR, 0),
    ],
  });

  // Document type 1 is a sales order, 5 a return; 0 (a quote) is outside the report.
  const orders = [
    { sp: SP_ORDER, season: SEASON_1, documentType: 1, line: { type: 19, quantity: 3, ...COMPLETE } },
    { sp: SP_RETURN, season: SEASON_1, documentType: 5, line: { type: 20, quantity: 2, ...COMPLETE } },
    { sp: SP_SEASON_2, season: SEASON_2, documentType: 1, line: { type: 19, ...COMPLETE } },
    { sp: SP_OTHER_DOCUMENT_TYPE, season: SEASON_1, documentType: 0, line: { type: 19, ...COMPLETE } },
    { sp: SP_OTHER_LINE_TYPE, season: SEASON_1, documentType: 1, line: { type: 1, ...COMPLETE } },
    { sp: SP_NO_LINE, season: SEASON_1, documentType: 1, line: null },
    { sp: SP_NO_LINE, season: SEASON_3, documentType: 1, line: null },
    // NAV stores a missing salesperson as '': the report reads '' as no filter, so it is not offered.
    { sp: '', season: SEASON_1, documentType: 1, line: { type: 19, quantity: 1, ...COMPLETE } },
    { sp: SP_EMPTY_COLOUR, season: SEASON_1, documentType: 1, line: { type: 19, quantity: 5, ...COMPLETE, constantVariableCode: '' } },
    // Incomplete lines, one missing piece each.
    { sp: SP_NO_VARIANT, season: SEASON_1, documentType: 1, line: { type: 19, ...COMPLETE, constantAssortmentVarGrp: `GX${uid}` } },
    { sp: SP_NO_ITEM_COLOUR, season: SEASON_1, documentType: 1, line: { type: 19, ...COMPLETE, constantVariableCode: COLOUR_NOT_IN_ITEM_GROUP } },
    { sp: SP_NO_ITEM, season: SEASON_1, documentType: 1, line: { type: 19, ...COMPLETE, no_: MISSING_MODEL } },
    { sp: SP_NO_CARRY_OVER, season: SEASON_1, documentType: 1, line: { type: 19, ...COMPLETE, constantVariableCode: COLOUR_WITHOUT_SKU } },
    { sp: SP_NULL_COLOUR, season: SEASON_1, documentType: 1, line: { type: 19, ...COMPLETE, constantVariableCode: null } },
    // A line naming a SKU: no SKU has it as model, and its model is not read in its place.
    { sp: SP_SKU_LINE, season: SEASON_1, documentType: 1, line: { type: 19, ...COMPLETE, no_: SKU_LOW } },
  ];

  await prisma.navPfSalesHeader.createMany({
    data: orders.map((o, i) => ({
      no_: `PO${uid}${i}`,
      documentType: o.documentType,
      sellingSeasonCode: o.season,
      shortcutDimension2Code: BRAND,
      salespersonCode: o.sp,
    })),
  });
  await prisma.navPfSalesLine.createMany({
    data: orders.flatMap((o, i) =>
      o.line === null ? [] : [{ documentType: o.documentType, documentNo: `PO${uid}${i}`, lineNo: 10000, ...o.line }]
    ),
  });
  await prisma.navPfSalesperson.createMany({
    data: [...new Set(orders.map(o => o.sp).filter(Boolean))].map(code => ({ code, name: `Agent ${code}` })),
  });
  // A portfolio sync covering the three seasons completed: the replica serves them (#107).
  await prisma.navPfSyncState.create({
    data: { tableName: PORTAFOGLIO_STATE_TABLE, completedScope: [SEASON_1, SEASON_2, SEASON_3] },
  });
});

const filterCodes = async (seasonId: string) =>
  (await (await createCallerAs('admin')).sales.statistics.portafoglio.getFilters({ brandId, seasonId }))
    .salespersons.map(s => s.code).sort();

const report = () => queryPortafoglioFromPg(prisma, { seasonCode: SEASON_1, trademarkCode: BRAND });

describe('portafoglio.getFilters — salespersons', () => {
  it('lists the salespersons with a complete sales or return line in the season, no one else', async () => {
    expect(await filterCodes(season1Id)).toEqual([SP_ORDER, SP_RETURN, SP_EMPTY_COLOUR].sort());
    expect(await filterCodes(season2Id)).toEqual([SP_SEASON_2]);
  });

  it('lists the same salespersons the report returns', async () => {
    // Rows with no salesperson are in the report too, but there is nobody to offer for them.
    const reported = [...new Set((await report()).map(r => r['Salesperson Code']).filter(code => !!code))].sort();

    expect(await filterCodes(season1Id)).toEqual(reported);
  });

  it('answers from the replica for a covered season, even with nobody to offer', async () => {
    expect(await filterCodes(season3Id)).toEqual([]);
  });
});

describe('portafoglio report — complete lines and their attributes', () => {
  it('keeps one row per complete line, with their quantities, and drops every incomplete one', async () => {
    const rows = await report();
    expect(rows.map(r => r['Salesperson Code']).sort()).toEqual(['', SP_ORDER, SP_RETURN, SP_EMPTY_COLOUR].sort());
    // Two SKUs of one model and colour add no row: 3 - 2 (the return) + 1 + 5.
    expect(rows.reduce((sum, r) => sum + Number(r['QuantitySold']), 0)).toBe(7);
  });

  it('reads the item\'s own attributes and the lowest SKU number\'s carry-over and must-buy flags', async () => {
    const order = (await report()).find(r => r['Salesperson Code'] === SP_ORDER);
    expect(order).toMatchObject({ Description: 'Model description', Color: 'Item group colour', 'Carry Over': 1, 'Must Buy': 1 });
  });
});

describe('portafoglio report — header extension', () => {
  it('joins the extension of the line\'s own document type, not another document with the same number', async () => {
    const no = `PO${uid}0`; // the season-1 sales order
    await prisma.navPfSalesHeaderExt.createMany({
      data: [
        { documentType: 1, documentNo: no, specialRequests: 'A' },
        { documentType: 5, documentNo: no, specialRequests: 'B' },
      ],
    });
    try {
      expect((await report()).filter(r => r['Document No_'] === no).map(r => r['Special Requests'])).toEqual(['A']);
    } finally {
      await prisma.navPfSalesHeaderExt.deleteMany({ where: { documentNo: no } });
    }
  });
});

// ─── Availability (#253, L45) ─────────────────────────────────────────────────

type Caller = Awaited<ReturnType<typeof createCallerAs>>;

const TEXT = {
  pending: (name: string) =>
    `I dati di ${name} non sono ancora sincronizzati. Riprova al termine della sincronizzazione del portafoglio, ` +
    'oppure chiedi a un amministratore di avviarla da Sincronizzazione NAV › Aggiorna ora.',
  inactive: (name: string) => `La stagione ${name} non è attiva: il portafoglio si sincronizza solo per le stagioni attive.`,
};

/** A filter's answer: `unavailable` carries the reason and the download's text, and offers nobody. */
function fromFilters(
  seasonName: string,
  r: { salespersons: unknown[]; unavailable: { reason: Exclude<PortafoglioSeasonState, 'ready'>; message: string } | null },
): PortafoglioSeasonState {
  if (!r.unavailable) return 'ready';
  expect(r.unavailable.message).toBe(TEXT[r.unavailable.reason](seasonName));
  expect(r.salespersons).toEqual([]);
  return r.unavailable.reason;
}

/** A download's answer: refused with PRECONDITION_FAILED and the text of its reason. */
async function fromDownload(seasonName: string, download: Promise<unknown>): Promise<PortafoglioSeasonState> {
  try {
    await download;
    return 'ready';
  } catch (err) {
    expect(err).toMatchObject({ code: 'PRECONDITION_FAILED' });
    const message = (err as Error).message;
    const reason = (['pending', 'inactive'] as const).find(k => message === TEXT[k](seasonName));
    expect(reason, message).toBeDefined();
    return reason!;
  }
}

const READERS: [string, (c: Caller, ids: { brandId: string; seasonId: string }, name: string) => Promise<PortafoglioSeasonState>][] = [
  ['portafoglio.getFilters', async (c, ids, name) => fromFilters(name, await c.sales.statistics.portafoglio.getFilters(ids))],
  ['portafoglio.download', (c, ids, name) => fromDownload(name, c.sales.statistics.portafoglio.download(ids))],
  ['kimo.getFilters', async (c, ids, name) => fromFilters(name, await c.sales.statistics.kimo.getFilters(ids))],
  ['kimo.download', (c, ids, name) => fromDownload(name, c.sales.statistics.kimo.download(ids))],
  ['dashboard.getWeeklySales', async (c, ids) => (await c.dashboard.getWeeklySales(ids)).state],
];

const stateRow = { where: { tableName: PORTAFOGLIO_STATE_TABLE } };
const ALL_COVERED = [SEASON_1, SEASON_2, SEASON_3];

/** Runs `body` with the state row changed by `arrange`, then puts the covered seasons back. */
async function withState(arrange: () => Promise<unknown>, body: () => Promise<void>) {
  await arrange();
  try {
    await body();
  } finally {
    await prisma.navPfSyncState.upsert({
      ...stateRow,
      create: { tableName: PORTAFOGLIO_STATE_TABLE, completedScope: ALL_COVERED },
      update: { completedScope: ALL_COVERED },
    });
    await prisma.season.update({ where: { id: season1Id }, data: { isActive: true } });
  }
}

describe.each(READERS)('%s — availability', (_name, read) => {
  const readSeason1 = async () => read(await createCallerAs('admin'), { brandId, seasonId: season1Id }, SEASON_NAMES[SEASON_1]);

  it('serves a season a completed run covers', async () => {
    expect(await readSeason1()).toBe('ready');
  });

  it.each([
    ['a completed run covers other seasons only', () => prisma.navPfSyncState.update({ ...stateRow, data: { completedScope: [SEASON_2] } })],
    ['the scope was reset', () => prisma.navPfSyncState.update({ ...stateRow, data: { completedScope: [] } })],
    ['no run ever recorded a state', () => prisma.navPfSyncState.delete(stateRow)],
  ])('is pending when %s', async (_case, arrange) => {
    await withState(arrange, async () => expect(await readSeason1()).toBe('pending'));
  });

  it('refuses a season deactivated with no run since, still in the completed scope', async () => {
    await withState(
      () => prisma.season.update({ where: { id: season1Id }, data: { isActive: false } }),
      async () => expect(await readSeason1()).toBe('inactive'),
    );
  });

  it('answers an inactive season outside the completed scope as inactive, not pending', async () => {
    await withState(
      async () => {
        await prisma.navPfSyncState.update({ ...stateRow, data: { completedScope: [SEASON_2] } });
        await prisma.season.update({ where: { id: season1Id }, data: { isActive: false } });
      },
      async () => expect(await readSeason1()).toBe('inactive'),
    );
  });

  it('serves a covered season for a brand with no order: empty, not refused', async () => {
    const caller = await createCallerAs('admin');
    expect(await read(caller, { brandId: brandEmptyId, seasonId: season1Id }, SEASON_NAMES[SEASON_1])).toBe('ready');
  });
});

it('a covered season with no order for the brand is an empty export and an empty week', async () => {
  const caller = await createCallerAs('admin');
  const ids = { brandId: brandEmptyId, seasonId: season1Id };
  expect((await caller.sales.statistics.portafoglio.download(ids)).rowCount).toBe(0);
  const week = await caller.dashboard.getWeeklySales(ids);
  expect(week.state === 'ready' ? week.days.map(d => d.count) : week.state).toEqual([0, 0, 0, 0, 0, 0, 0]);
});

it('answers the weekly sales of an unknown season as an empty week, not pending (which would poll forever)', async () => {
  const caller = await createCallerAs('admin');
  expect(await caller.dashboard.getWeeklySales({ brandId, seasonId: randomUUID() })).toEqual({ state: 'ready', days: [] });
});
