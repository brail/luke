/**
 * Regression tests for the XLSX export OOM hotfix (v2.0.0):
 * - image fetch concurrency bounded by IMAGE_FETCH_CONCURRENCY
 * - single image fetch failure doesn't break the row
 * - large source photos are downscaled before being embedded
 * - an undecodable photo is dropped, never re-embedded at full size
 * - end-to-end smoke test produces a valid XLSX buffer
 * - catalog-backed cells print the item's label (#245)
 */

import { randomBytes } from 'node:crypto';

import ExcelJS from 'exceljs';
import sharp from 'sharp';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import type { PrismaClient } from '@luke/db';

import { IMAGE_FETCH_CONCURRENCY } from '../../lib/export/concurrency';
import { readAssetBuffer } from '../asset.service';
import { buildCollectionLayoutXlsx } from '../collectionLayout.export.xlsx.service';

import type { CollectionLayoutForExport } from '../collectionLayout.export.xlsx.service';

vi.mock('../asset.service', () => ({
  readAssetBuffer: vi.fn(),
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
} as unknown as PrismaClient;

function makeRow(id: string, pictureKey: string | null) {
  return {
    id,
    collectionLayoutId: 'layout-1',
    groupId: 'group-1',
    order: 0,
    line: 'Line',
    gender: null,
    productCategory: null,
    strategy: null,
    status: null,
    styleStatus: null,
    phaseId: null,
    skuForecast: 10,
    qtyForecast: 100,
    designer: null,
    styleNotes: null,
    materialNotes: null,
    colorNotes: null,
    toolingNotes: null,
    pictureKey,
    createdAt: new Date(),
    updatedAt: new Date(),
    vendor: null,
    quotations: [],
  } as unknown as CollectionLayoutForExport['groups'][number]['rows'][number];
}

function makeLayout(rows: ReturnType<typeof makeRow>[]): CollectionLayoutForExport {
  return {
    id: 'layout-1',
    brandId: 'brand-1',
    seasonId: 'season-1',
    createdAt: new Date(),
    updatedAt: new Date(),
    brand: { name: 'Brand', code: 'BR', logoKey: null },
    season: { name: 'Season', code: 'S1', year: 2026 },
    groups: [
      { id: 'group-1', collectionLayoutId: 'layout-1', name: 'Group 1', order: 0, skuBudget: null, createdAt: new Date(), updatedAt: new Date(), rows } as unknown as CollectionLayoutForExport['groups'][number],
    ],
  } as unknown as CollectionLayoutForExport;
}

describe('buildCollectionLayoutXlsx', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('bounds image fetch concurrency to IMAGE_FETCH_CONCURRENCY', async () => {
    const uniqueKeyCount = IMAGE_FETCH_CONCURRENCY * 3;
    const rows = Array.from({ length: uniqueKeyCount }, (_, i) => makeRow(`row-${i}`, `key-${i}.jpg`));

    let inFlight = 0;
    let peak = 0;
    vi.mocked(readAssetBuffer).mockImplementation(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise(resolve => setTimeout(resolve, 5));
      inFlight--;
      return null;
    });

    await buildCollectionLayoutXlsx(makeLayout(rows), mockPrisma);

    expect(peak).toBeLessThanOrEqual(IMAGE_FETCH_CONCURRENCY);
    expect(readAssetBuffer).toHaveBeenCalledTimes(uniqueKeyCount);
  });

  it('renders a row without a photo when its image fetch fails', async () => {
    vi.mocked(readAssetBuffer).mockResolvedValue(null);
    const rows = [makeRow('row-1', 'missing.jpg')];

    const buffer = await buildCollectionLayoutXlsx(makeLayout(rows), mockPrisma);

    expect(buffer.length).toBeGreaterThan(0);
  });

  it('downscales a large source photo before embedding it (OOM regression)', async () => {
    const noise = await sharp(randomBytes(1500 * 1500 * 3), {
      raw: { width: 1500, height: 1500, channels: 3 },
    })
      .jpeg({ quality: 90 })
      .toBuffer();

    vi.mocked(readAssetBuffer).mockResolvedValue({ buffer: noise, contentType: 'image/jpeg', width: 1500, height: 1500 });
    const rows = [makeRow('row-1', 'huge.jpg')];

    const buffer = await buildCollectionLayoutXlsx(makeLayout(rows), mockPrisma);

    // The full-size source photo must not survive into the output workbook —
    // this is the actual bug: a single large photo embedded at original
    // resolution can exhaust the container's heap on its own.
    expect(buffer.length).toBeLessThan(noise.length);
  });

  it('drops a picture sharp cannot decode instead of embedding it', async () => {
    // `readAssetBuffer` serves the uncapped master whenever the background-generated
    // `export` variant isn't ready, so an undecodable buffer here can be arbitrarily
    // large. Passing it through would put those bytes straight into the workbook.
    const undecodable = randomBytes(256 * 1024);
    vi.mocked(readAssetBuffer).mockResolvedValue({ buffer: undecodable, contentType: 'image/jpeg', width: null, height: null });
    const rows = [makeRow('row-1', 'corrupt.jpg')];

    const buffer = await buildCollectionLayoutXlsx(makeLayout(rows), mockPrisma);

    expect(buffer.length).toBeGreaterThan(0);
    expect(buffer.length).toBeLessThan(undecodable.length);
  });

  it("prints a catalog value as its item's label, and a value no item has as itself", async () => {
    vi.mocked(readAssetBuffer).mockResolvedValue(null);
    const row = { ...makeRow('row-1', null), productCategory: 'BOOT', status: 'NEW', strategy: 'CORE' };

    const buffer = await buildCollectionLayoutXlsx(makeLayout([row]), mockPrisma);

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer); // exceljs types `load` with ArrayBuffer; it reads a Buffer
    const values = workbook.worksheets[0].getSheetValues().flat();
    expect(values).toEqual(expect.arrayContaining(['Stivale', 'Nuovo', 'CORE']));
    expect(values).not.toContain('BOOT');
  });

  it('produces a valid non-empty XLSX buffer (smoke test)', async () => {
    vi.mocked(readAssetBuffer).mockResolvedValue(null);
    const rows = [makeRow('row-1', null), makeRow('row-2', 'key.jpg')];

    const buffer = await buildCollectionLayoutXlsx(makeLayout(rows), mockPrisma);

    expect(buffer.length).toBeGreaterThan(0);
    // XLSX is a zip container -> "PK" local file header signature
    expect(buffer.subarray(0, 2).toString('ascii')).toBe('PK');

    // The auto-filter spans exactly the header row.
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer); // exceljs types `load` with ArrayBuffer; it reads a Buffer
    const sheet = workbook.worksheets[0];
    expect(sheet.autoFilter).toBe(`A1:${sheet.getRow(1).getCell(sheet.getRow(1).cellCount).address}`);
  });
});
