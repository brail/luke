/**
 * Regression tests for the PDF export OOM hotfix companion (v2.0.0):
 * - image fetch concurrency bounded by IMAGE_FETCH_CONCURRENCY
 * - single image fetch failure doesn't break the row
 * - large source photos are downscaled before being embedded
 * - an undecodable photo is dropped, never re-embedded at full size
 * - end-to-end smoke test produces a valid PDF buffer
 * - catalog-backed cells print the item's label (#245)
 */

import { randomBytes } from 'node:crypto';

import sharp from 'sharp';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import type { PrismaClient } from '@luke/db';

import { IMAGE_FETCH_CONCURRENCY } from '../../lib/export/concurrency';
import * as pdf from '../../lib/export/pdf';
import { readAssetBuffer } from '../asset.service';
import { buildCollectionLayoutPdf } from '../collectionLayout.export.pdf.service';

import type { CollectionLayoutForPdf } from '../collectionLayout.export.pdf.service';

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
  } as unknown as CollectionLayoutForPdf['groups'][number]['rows'][number];
}

function makeLayout(rows: ReturnType<typeof makeRow>[]): CollectionLayoutForPdf {
  return {
    id: 'layout-1',
    brandId: 'brand-1',
    seasonId: 'season-1',
    createdAt: new Date(),
    updatedAt: new Date(),
    brand: { name: 'Brand', code: 'BR', logoKey: null },
    season: { name: 'Season', code: 'S1', year: 2026 },
    groups: [
      { id: 'group-1', collectionLayoutId: 'layout-1', name: 'Group 1', order: 0, skuBudget: null, createdAt: new Date(), updatedAt: new Date(), rows } as unknown as CollectionLayoutForPdf['groups'][number],
    ],
  } as unknown as CollectionLayoutForPdf;
}

describe('buildCollectionLayoutPdf', () => {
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

    await buildCollectionLayoutPdf(makeLayout(rows), mockPrisma, 'Tester', new Date(), 'Europe/Rome');

    expect(peak).toBeLessThanOrEqual(IMAGE_FETCH_CONCURRENCY);
    expect(readAssetBuffer).toHaveBeenCalledTimes(uniqueKeyCount);
  });

  it('renders a row without a photo when its image fetch fails', async () => {
    vi.mocked(readAssetBuffer).mockResolvedValue(null);
    const rows = [makeRow('row-1', 'missing.jpg')];

    const buffer = await buildCollectionLayoutPdf(makeLayout(rows), mockPrisma, 'Tester', new Date(), 'Europe/Rome');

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

    const buffer = await buildCollectionLayoutPdf(makeLayout(rows), mockPrisma, 'Tester', new Date(), 'Europe/Rome');

    // The full-size source photo (base64-encoded into the content stream)
    // must not survive into the output PDF — this is the actual bug: a
    // single large photo embedded at original resolution can exhaust the
    // container's heap on its own.
    expect(buffer.length).toBeLessThan(noise.length);
  });

  it('drops a picture sharp cannot decode instead of embedding it', async () => {
    // `readAssetBuffer` serves the uncapped master whenever the background-generated
    // `export` variant isn't ready, so an undecodable buffer here can be arbitrarily
    // large. Passing it through would base64 those bytes into the content stream.
    const undecodable = randomBytes(256 * 1024);
    vi.mocked(readAssetBuffer).mockResolvedValue({ buffer: undecodable, contentType: 'image/jpeg', width: null, height: null });
    const rows = [makeRow('row-1', 'corrupt.jpg')];

    const buffer = await buildCollectionLayoutPdf(makeLayout(rows), mockPrisma, 'Tester', new Date(), 'Europe/Rome');

    expect(buffer.length).toBeGreaterThan(0);
    expect(buffer.length).toBeLessThan(undecodable.length);
  });

  it("writes the header's extraction time in the requester's zone, and names it", async () => {
    vi.mocked(readAssetBuffer).mockResolvedValue(null);
    const header = vi.spyOn(pdf, 'buildBrandPageHeader');

    // 23:30Z on June 30 is 16:30 the same day in Los Angeles.
    await buildCollectionLayoutPdf(makeLayout([makeRow('row-1', null)]), mockPrisma, 'Tester', new Date('2026-06-30T23:30:00Z'), 'America/Los_Angeles');

    expect(header.mock.calls.map(call => call[3]?.extractedInfo)).toContain('Tester — 30/06/2026, 16:30 (America/Los_Angeles)');
    header.mockRestore();
  });

  it("prints a catalog value as its item's label, and a value no item has as itself", async () => {
    vi.mocked(readAssetBuffer).mockResolvedValue(null);
    const create = vi.spyOn(pdf, 'createPdfBuffer');
    const row = { ...makeRow('row-1', null), productCategory: 'BOOT', status: 'NEW', strategy: 'CORE' };

    await buildCollectionLayoutPdf(makeLayout([row]), mockPrisma, 'Tester', new Date(), 'Europe/Rome');

    const doc = JSON.stringify(create.mock.calls[0][0]);
    for (const text of ['Stivale', 'Nuovo', 'CORE']) expect(doc).toContain(`"text":"${text}"`);
    expect(doc).not.toContain('"BOOT"');
    create.mockRestore();
  });

  it('produces a valid non-empty PDF buffer (smoke test)', async () => {
    vi.mocked(readAssetBuffer).mockResolvedValue(null);
    const rows = [makeRow('row-1', null), makeRow('row-2', 'key.jpg')];

    const buffer = await buildCollectionLayoutPdf(makeLayout(rows), mockPrisma, 'Tester', new Date(), 'Europe/Rome');

    expect(buffer.length).toBeGreaterThan(0);
    expect(buffer.subarray(0, 4).toString('ascii')).toBe('%PDF');
  });
});
