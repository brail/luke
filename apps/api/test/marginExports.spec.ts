/**
 * Every export writes a quotation's margin the way the screen does (#136): one decimal, rounded once
 * from the unrounded margin (`formatMarginPct` / `roundMarginPct`), and coloured from one palette —
 * the light status tokens for text, their 100-level tints for fills. The exports used to round to two
 * decimals first and carried four colour maps of their own.
 *
 * Checked on what each export renders: the PDF document definitions and the written workbooks.
 */

import ExcelJS from 'exceljs';
import { describe, it, expect, vi, afterEach } from 'vitest';

import type { PrismaClient } from '@luke/db';

import * as pdf from '../src/lib/export/pdf';
import { buildCollectionLayoutPdf } from '../src/services/collectionLayout.export.pdf.service';
import { buildCollectionRowPdf, buildCollectionRowXlsx } from '../src/services/collectionLayout.export.row.service';
import { buildCollectionLayoutXlsx } from '../src/services/collectionLayout.export.xlsx.service';

import type { CollectionLayoutForPdf } from '../src/services/collectionLayout.export.pdf.service';
import type { CollectionRowForExport } from '../src/services/collectionLayout.export.row.service';
import type { CollectionLayoutForExport } from '../src/services/collectionLayout.export.xlsx.service';

vi.mock('../src/services/asset.service', () => ({
  readAssetBuffer: vi.fn().mockResolvedValue(null),
  resolveLogoDataUri: vi.fn().mockResolvedValue(null),
}));

// Only the reads the exports make: catalog, phases and company profile.
const prisma = {
  collectionCatalogItem: { findMany: vi.fn().mockResolvedValue([]) },
  phase: { findMany: vi.fn().mockResolvedValue([]) },
  companyProfile: { findUnique: vi.fn().mockResolvedValue(null) },
} as unknown as PrismaClient;

// A neutral parameter set: landed cost = quotation, wholesale = retail.
const PARAMETER_SET = {
  name: 'Standard',
  countryCode: 'CN',
  purchaseCurrency: 'USD',
  sellingCurrency: 'EUR',
  qualityControlPercent: 0,
  tools: 0,
  transportInsuranceCost: 0,
  duty: 0,
  exchangeRate: 1,
  italyAccessoryCosts: 0,
  retailMultiplier: 1,
  optimalMargin: 52,
};

// (100000 − 48051) / 100000 = 0.51949: shown 51.9%, yellow against 52%. Rounded to two decimals
// first (51.95), a one-decimal rounding of that would read 52.0%.
const QUOTATION = { supplierQuotation: 48051, retailPrice: 100000, sku: null, notes: null, pricingParameterSet: PARAMETER_SET };

const YELLOW = { text: '#D97706', fill: '#FEF3C7' };

// Only the fields the exports read; the rest of the Prisma rows is irrelevant here.
const ROW = {
  id: 'row-1', collectionLayoutId: 'layout-1', groupId: 'group-1', order: 0, line: 'Line', article: null,
  gender: null, productCategory: null, strategy: null, status: null, styleStatus: null, phaseId: null,
  skuForecast: 10, qtyForecast: 100, designer: null, toolingQuotation: null, styleNotes: null, materialNotes: null,
  colorNotes: null, toolingNotes: null, pictureKey: null, createdAt: new Date(), updatedAt: new Date(), vendor: null,
  quotations: [QUOTATION],
};

// Cast where used to the PDF and the workbook layout types: the fixture carries the fields both read.
const LAYOUT = {
  id: 'layout-1', brandId: 'brand-1', seasonId: 'season-1', createdAt: new Date(), updatedAt: new Date(),
  brand: { name: 'Brand', code: 'BR', logoKey: null },
  season: { name: 'Season', code: 'S1', year: 2026 },
  groups: [{ id: 'group-1', collectionLayoutId: 'layout-1', name: 'Group 1', order: 0, skuBudget: null, rows: [ROW] }],
};

const ROW_CONTEXT = {
  brand: LAYOUT.brand,
  season: LAYOUT.season,
  row: ROW as unknown as CollectionRowForExport, // the fixture above carries the fields the export reads
};

/** The PDF document definition an export handed to pdfmake. */
async function pdfDefinition(build: () => Promise<Buffer>): Promise<string> {
  const create = vi.spyOn(pdf, 'createPdfBuffer');
  await build();
  expect(create).toHaveBeenCalledOnce();
  const definition = JSON.stringify(create.mock.calls[0][0]);
  create.mockRestore();
  return definition;
}

/** Every cell of the workbook whose number format is a percentage. */
async function percentCells(buffer: Buffer): Promise<ExcelJS.Cell[]> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ArrayBuffer); // exceljs types `load` with ArrayBuffer; it reads a Buffer
  const cells: ExcelJS.Cell[] = [];
  workbook.eachSheet(sheet => sheet.eachRow(row => row.eachCell(cell => {
    if (typeof cell.numFmt === 'string' && cell.numFmt.includes('%')) cells.push(cell);
  })));
  return cells;
}

function fillOf(cell: ExcelJS.Cell): string | undefined {
  return cell.fill?.type === 'pattern' ? cell.fill.fgColor?.argb : undefined;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('margin in the exports', () => {
  it('layout PDF: one decimal, the palette text and fill', async () => {
    const doc = await pdfDefinition(() =>
      // The fixture carries the fields the PDF reads.
      buildCollectionLayoutPdf(LAYOUT as unknown as CollectionLayoutForPdf, prisma, 'Tester', new Date(), 'Europe/Rome'),
    );

    expect(doc).toContain(`"text":"51.9%"`);
    expect(doc).toMatch(new RegExp(`"text":"51\\.9%"[^}]*"color":"${YELLOW.text}"[^}]*"fillColor":"${YELLOW.fill}"`));
  });

  it('row PDF: one decimal for the margin and the target, the palette text', async () => {
    const doc = await pdfDefinition(() => buildCollectionRowPdf(ROW_CONTEXT, prisma, 'Tester', new Date(), 'Europe/Rome'));

    expect(doc).toMatch(new RegExp(`"text":"51\\.9%"[^}]*"color":"${YELLOW.text}"`));
    expect(doc).not.toMatch(/"text":"5\d\.\d\d%"/);
  });

  it('layout workbook: the margin as a fraction rounded once, 0.0%, the palette fill', async () => {
    // The fixture carries the fields the workbook reads.
    const [margin] = await percentCells(await buildCollectionLayoutXlsx(LAYOUT as unknown as CollectionLayoutForExport, prisma));

    expect(margin.value).toBe(0.519);
    expect(margin.numFmt).toBe('0.0%');
    expect(fillOf(margin)).toBe(YELLOW.fill.slice(1));
  });

  it('row workbook: margin and target as fractions rounded once, 0.0%, the palette fill on the margin', async () => {
    const [margin, target] = await percentCells(await buildCollectionRowXlsx(ROW_CONTEXT, prisma));

    expect(margin.value).toBe(0.519);
    expect(margin.numFmt).toBe('0.0%');
    expect(fillOf(margin)).toBe(YELLOW.fill.slice(1));
    expect(target.value).toBe(0.52);
    expect(target.numFmt).toBe('0.0#%');
  });
});

describe('target margin in the row exports', () => {
  // A target is stored with any decimals and the screen writes it as stored: never rounded.
  const context = (optimalMargin: number) => ({
    ...ROW_CONTEXT,
    row: { ...ROW, quotations: [{ ...QUOTATION, pricingParameterSet: { ...PARAMETER_SET, optimalMargin } }] },
  }) as unknown as typeof ROW_CONTEXT; // the overridden fixture keeps the fields the export reads

  it('PDF: the target as stored', async () => {
    expect(await pdfDefinition(() => buildCollectionRowPdf(context(52), prisma, 'Tester', new Date(), 'Europe/Rome'))).toContain(`"text":"52%"`);
    expect(await pdfDefinition(() => buildCollectionRowPdf(context(52.25), prisma, 'Tester', new Date(), 'Europe/Rome'))).toContain(`"text":"52.25%"`);
  });

  it('workbook: the target as stored', async () => {
    const [, target] = await percentCells(await buildCollectionRowXlsx(context(52.25), prisma));
    expect(target.value).toBe(0.5225);
  });
});
