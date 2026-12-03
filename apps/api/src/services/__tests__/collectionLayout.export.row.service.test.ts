/**
 * Regression tests for the single-row PDF/XLSX export OOM hotfix (v2.0.0):
 * large source photos must be downscaled before being embedded. Catalog-backed fields print the
 * item's label (#245).
 */

import { randomBytes } from 'node:crypto';

import ExcelJS from 'exceljs';
import sharp from 'sharp';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import type { PrismaClient } from '@luke/db';

import * as pdf from '../../lib/export/pdf';
import { readAssetBuffer } from '../asset.service';
import { buildCollectionRowPdf, buildCollectionRowXlsx } from '../collectionLayout.export.row.service';

import type { CollectionRowForExport, RowExportContext } from '../collectionLayout.export.row.service';

vi.mock('../asset.service', () => ({
  readAssetBuffer: vi.fn(),
  // Every fixture in this file uses `logoKey: null`, which real `resolveLogoDataUri`
  // short-circuits to `null` without touching storage — this mock mirrors exactly
  // that, so it needs no per-test setup.
  resolveLogoDataUri: vi.fn().mockResolvedValue(null),
}));

// Catalog labels (#245): a category and a line status renamed; the strategy `CORE` has no item.
const CATALOG = [
  { type: 'productCategory', value: 'BOOT', label: 'Stivale', isActive: true },
  { type: 'lineStatus', value: 'NEW', label: 'Nuovo', isActive: true },
];

const mockPrisma = {
  collectionCatalogItem: {
    findMany: vi.fn().mockResolvedValue(CATALOG),
  },
  phase: {
    findMany: vi.fn().mockResolvedValue([]),
  },
  companyProfile: {
    findUnique: vi.fn().mockResolvedValue(null),
  },
} as unknown as PrismaClient;

function makeRow(pictureKey: string | null): CollectionRowForExport {
  return {
    id: 'row-1',
    collectionLayoutId: 'layout-1',
    groupId: 'group-1',
    order: 0,
    line: 'Line',
    article: null,
    gender: null,
    productCategory: null,
    strategy: null,
    status: null,
    styleStatus: null,
    phaseId: null,
    skuForecast: 10,
    qtyForecast: 100,
    designer: null,
    toolingQuotation: null,
    styleNotes: null,
    materialNotes: null,
    colorNotes: null,
    toolingNotes: null,
    pictureKey,
    createdAt: new Date(),
    updatedAt: new Date(),
    vendor: null,
    quotations: [],
  } as unknown as CollectionRowForExport;
}

function makeCtx(pictureKey: string | null, row: Partial<CollectionRowForExport> = {}): RowExportContext {
  return {
    brand: { name: 'Brand', code: 'BR', logoKey: null },
    season: { name: 'Season', code: 'S1', year: 2026 },
    row: { ...makeRow(pictureKey), ...row },
  };
}

const LABELLED = { productCategory: 'BOOT', status: 'NEW', strategy: 'CORE' };

async function makeLargeJpeg(): Promise<Buffer> {
  return sharp(randomBytes(1500 * 1500 * 3), {
    raw: { width: 1500, height: 1500, channels: 3 },
  })
    .jpeg({ quality: 90 })
    .toBuffer();
}

describe('buildCollectionRowPdf', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('downscales a large source photo before embedding it (OOM regression)', async () => {
    const noise = await makeLargeJpeg();
    vi.mocked(readAssetBuffer).mockResolvedValue({ buffer: noise, contentType: 'image/jpeg', width: 1500, height: 1500 });

    const buffer = await buildCollectionRowPdf(makeCtx('huge.jpg'), mockPrisma, 'Tester', new Date(), 'Europe/Rome');

    // The full-size source photo (base64-encoded into the content stream) must
    // not survive into the output PDF — a single large photo embedded at
    // original resolution can exhaust the container's heap on its own.
    expect(buffer.length).toBeLessThan(noise.length);
    expect(buffer.subarray(0, 4).toString('ascii')).toBe('%PDF');
  });

  it("writes the header's extraction time in the requester's zone, and names it", async () => {
    vi.mocked(readAssetBuffer).mockResolvedValue(null);
    const header = vi.spyOn(pdf, 'buildBrandPageHeader');

    // 20:05Z on March 1 is 05:05 on March 2 in Tokyo.
    await buildCollectionRowPdf(makeCtx(null), mockPrisma, 'Tester', new Date('2032-03-01T20:05:00Z'), 'Asia/Tokyo');

    expect(header.mock.calls.map(call => call[3]?.extractedInfo)).toContain('Tester — 02/03/2032, 05:05 (Asia/Tokyo)');
    header.mockRestore();
  });

  it("prints a catalog value as its item's label, and a value no item has as itself", async () => {
    vi.mocked(readAssetBuffer).mockResolvedValue(null);
    const create = vi.spyOn(pdf, 'createPdfBuffer');

    await buildCollectionRowPdf(makeCtx(null, LABELLED), mockPrisma, 'Tester', new Date(), 'Europe/Rome');

    const doc = JSON.stringify(create.mock.calls[0][0]);
    for (const text of ['Stivale', 'Nuovo', 'CORE']) expect(doc).toContain(`"${text}"`);
    expect(doc).not.toContain('"BOOT"');
    create.mockRestore();
  });

  it('produces a valid non-empty PDF buffer when there is no photo (smoke test)', async () => {
    vi.mocked(readAssetBuffer).mockResolvedValue(null);

    const buffer = await buildCollectionRowPdf(makeCtx(null), mockPrisma, 'Tester', new Date(), 'Europe/Rome');

    expect(buffer.length).toBeGreaterThan(0);
    expect(buffer.subarray(0, 4).toString('ascii')).toBe('%PDF');
  });
});

describe('buildCollectionRowXlsx', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('downscales a large source photo before embedding it (OOM regression)', async () => {
    const noise = await makeLargeJpeg();
    vi.mocked(readAssetBuffer).mockResolvedValue({ buffer: noise, contentType: 'image/jpeg', width: 1500, height: 1500 });

    const buffer = await buildCollectionRowXlsx(makeCtx('huge.jpg'), mockPrisma);

    expect(buffer.length).toBeLessThan(noise.length);
  });

  it("prints a catalog value as its item's label, and a value no item has as itself", async () => {
    vi.mocked(readAssetBuffer).mockResolvedValue(null);

    const buffer = await buildCollectionRowXlsx(makeCtx(null, LABELLED), mockPrisma);

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer); // exceljs types `load` with ArrayBuffer; it reads a Buffer
    const values = workbook.worksheets.flatMap(sheet => sheet.getSheetValues().flat());
    expect(values).toEqual(expect.arrayContaining(['Stivale', 'Nuovo', 'CORE']));
    expect(values).not.toContain('BOOT');
  });

  it('produces a valid non-empty XLSX buffer when there is no photo (smoke test)', async () => {
    vi.mocked(readAssetBuffer).mockResolvedValue(null);

    const buffer = await buildCollectionRowXlsx(makeCtx(null), mockPrisma);

    expect(buffer.length).toBeGreaterThan(0);
  });
});
