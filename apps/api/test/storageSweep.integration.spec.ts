/**
 * The storage sweep (#306) lists the files no record names, older than the grace period, and deletes
 * them only when asked: an object, a `FileObject` row, or both; never a named key (each reference
 * column, a legacy revision's live key), a pending upload, or a kept master's derivatives.
 */

import { createHash, randomUUID } from 'crypto';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { COLLECTION_STATUS, type StorageBucket } from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { rootLogger } from '../src/lib/logger';
import { createRevision } from '../src/services/collectionLayoutRevision.service';
import { STORAGE_SWEEP_AUDIT_ACTION, sweepStorage, type BucketSweep } from '../src/services/storageSweep.service';
import { getStorageProvider, resetStorageProvider } from '../src/storage';

import { createCallerWithSession, createTestUser, setupTestDb } from './helpers';
import { createBrandAndSeason } from './helpers/calendarFixture';
import { createValidPngBuffer, seedLocalStorageConfig } from './helpers/storageTestHelper';

import type { UserSession } from '../src/lib/auth';

let prisma: PrismaClient;
let basePath: string;
let session: UserSession;
let userId: string;
let brandId: string;
let seasonId: string;

const logger = rootLogger.child({ module: 'storage-sweep-test' });
/** Two days on: every file written by the test is past the 24 h grace period. */
const later = () => new Date(Date.now() + 48 * 3_600_000);

beforeAll(async () => {
  prisma = await setupTestDb();
  basePath = await mkdtemp(join(tmpdir(), 'luke-storage-sweep-'));
  await seedLocalStorageConfig(prisma, basePath);
  await prisma.appConfig.update({ where: { key: 'storage.derivatives.enabled' }, data: { value: 'false' } });
  resetStorageProvider();

  const admin = await createTestUser('admin');
  session = admin.session;
  userId = admin.user.id;
  ({ brandId, seasonId } = await createBrandAndSeason(prisma, 'SW'));
});

afterAll(async () => {
  resetStorageProvider();
  await rm(basePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

/** An object at `key` (provider-chosen when absent). */
async function object(bucket: StorageBucket, key?: string) {
  const bytes = createValidPngBuffer();
  return (await (await getStorageProvider(prisma)).put({
    bucket, key, originalName: 'f.png', contentType: 'image/png', size: bytes.byteLength, stream: Readable.from(bytes),
  })).key;
}

/** A `FileObject` row for `key`, confirmed unless `pending`. */
async function record(bucket: StorageBucket, key: string, opts: { pending?: boolean; parentId?: string } = {}) {
  return prisma.fileObject.create({
    data: {
      bucket, key, originalName: 'f.png', size: 1, contentType: 'image/png',
      checksumSha256: createHash('sha256').update(key).digest('hex'), createdBy: userId,
      confirmedAt: opts.pending ? null : new Date(), parentId: opts.parentId,
      variant: opts.parentId ? 'thumb' : undefined, pipelineVersion: opts.parentId ? 1 : undefined,
    },
  });
}

/** A stored file with its confirmed row, as an upload linked to a record leaves it. */
async function storedFile(bucket: StorageBucket) {
  const key = await object(bucket);
  return { key, row: await record(bucket, key) };
}

const orphanKeys = (buckets: BucketSweep[], bucket: StorageBucket) =>
  buckets.find(b => b.bucket === bucket)!.orphans.map(o => o.key);
const report = (now = later()) => sweepStorage(prisma, logger, { apply: false, graceHours: 24, runId: randomUUID(), now });
const objectExists = async (bucket: StorageBucket, key: string) =>
  (await getStorageProvider(prisma)).get({ bucket, key }).then(r => { (r.stream as Readable).destroy(); return true; }, () => false);

describe('storage sweep', () => {
  it('finds orphans and keeps every named, pending or derived file; apply deletes only the orphans', async () => {
    const caller = createCallerWithSession(session);

    // Orphans: an object with its row, an object alone, a row alone, and a master with a derivative.
    const orphanLogo = await storedFile('brand-logos');
    const orphanObject = await object('collection-row-pictures');
    const orphanRecordKey = `missing/${randomUUID()}.png`;
    await record('merchandising-specsheet-images', orphanRecordKey);
    const orphanMaster = await storedFile('collection-row-pictures');
    const orphanVariantKey = `${orphanMaster.key.replace(/\.[^./]+$/, '')}/v1/thumb.png`;
    await object('collection-row-pictures', orphanVariantKey);
    await record('collection-row-pictures', orphanVariantKey, { parentId: orphanMaster.row.id });

    // Kept: a brand logo, a row picture, a legacy revision's live key, an image, a pending upload,
    // and a named master's derivatives (with and without a row).
    const logo = await storedFile('brand-logos');
    await prisma.brand.update({ where: { id: brandId }, data: { logoKey: logo.key } });
    const layout = await caller.collectionLayout.getOrCreate({ brandId, seasonId, availableGenders: ['MAN'] });
    const group = await caller.collectionLayout.groups.create({ collectionLayoutId: layout.id, data: { name: 'G' } });
    const row = await caller.collectionLayout.rows.create({
      groupId: group.id, gender: 'MAN', line: 'Linea', status: COLLECTION_STATUS[0], productCategory: 'TEST',
      skuForecast: null, qtyForecast: null,
    });
    const revisionPicture = await storedFile('collection-row-pictures');
    await prisma.collectionLayoutRow.update({ where: { id: row.id }, data: { pictureKey: revisionPicture.key } });
    await createRevision(
      { collectionLayoutId: layout.id, revisionTypeValue: 'MILESTONE_DATA', cause: 'MILESTONE', milestoneId: randomUUID(), notes: 'legacy' },
      userId, async key => key, prisma,
    );
    const rowPicture = await storedFile('collection-row-pictures');
    await prisma.collectionLayoutRow.update({ where: { id: row.id }, data: { pictureKey: rowPicture.key } });
    const stem = rowPicture.key.replace(/\.[^./]+$/, '');
    await object('collection-row-pictures', `${stem}/v1/thumb.png`);
    await record('collection-row-pictures', `${stem}/v1/thumb.png`, { parentId: rowPicture.row.id });
    await object('collection-row-pictures', `${stem}/v1/card.png`);
    const plan = await caller.merchandisingPlan.getOrCreate({ brandId, seasonId });
    const planRow = await caller.merchandisingPlan.createRow({
      planId: plan.id, articleCode: 'ART-1', styleDescription: 'Style', colorCode: 'C1', colorDescription: 'Black',
      gender: 'MAN', productCategory: 'SNEAKER',
    });
    const specsheet = await caller.merchandisingPlan.upsertSpecsheet({ rowId: planRow.id, supplierName: 'S' });
    const image = await storedFile('merchandising-specsheet-images');
    await prisma.merchandisingImage.create({ data: { specsheetId: specsheet.id, key: image.key, isDefault: true, order: 0 } });
    const pendingKey = await object('brand-logos');
    await record('brand-logos', pendingKey, { pending: true });

    // Within the grace period nothing is an orphan.
    const now = await report(new Date());
    expect(orphanKeys(now, 'brand-logos')).not.toContain(orphanLogo.key);

    const found = await report();
    expect(orphanKeys(found, 'brand-logos')).toContain(orphanLogo.key);
    expect(orphanKeys(found, 'collection-row-pictures')).toEqual(expect.arrayContaining([orphanObject, orphanMaster.key]));
    expect(orphanKeys(found, 'merchandising-specsheet-images')).toContain(orphanRecordKey);
    // A derivative row goes with its master, not on its own.
    expect(orphanKeys(found, 'collection-row-pictures')).not.toContain(orphanVariantKey);
    const kept: [StorageBucket, string][] = [
      ['brand-logos', logo.key], ['brand-logos', pendingKey], ['merchandising-specsheet-images', image.key],
      ...[revisionPicture.key, rowPicture.key, `${stem}/v1/thumb.png`, `${stem}/v1/card.png`]
        .map((key): [StorageBucket, string] => ['collection-row-pictures', key]),
    ];
    for (const [bucket, key] of kept) expect(orphanKeys(found, bucket)).not.toContain(key);
    // A report writes nothing.
    expect(await objectExists('brand-logos', orphanLogo.key)).toBe(true);
    expect(await prisma.auditLog.count({ where: { action: STORAGE_SWEEP_AUDIT_ACTION } })).toBe(0);

    const runId = randomUUID();
    const applied = await sweepStorage(prisma, logger, { apply: true, graceHours: 24, runId, now: later() });
    expect(applied.every(b => b.failed === 0 && b.deleted === b.orphans.length)).toBe(true);

    expect(await objectExists('brand-logos', orphanLogo.key)).toBe(false);
    expect(await objectExists('collection-row-pictures', orphanObject)).toBe(false);
    expect(await objectExists('collection-row-pictures', orphanVariantKey)).toBe(false);
    expect(await prisma.fileObject.count({ where: { key: { in: [orphanLogo.key, orphanRecordKey, orphanMaster.key, orphanVariantKey] } } })).toBe(0);
    for (const [bucket, key] of kept) expect(await objectExists(bucket, key), key).toBe(true);
    const run = await prisma.auditLog.findFirstOrThrow({ where: { action: STORAGE_SWEEP_AUDIT_ACTION } });
    expect(run.metadata).toMatchObject({ runId });

    const again = await report();
    expect(again.flatMap(b => b.orphans)).toEqual([]);
  });

  it('counts a file whose object cannot be deleted as failed, and keeps its row for the next run', async () => {
    const orphan = await storedFile('company-assets');
    const provider = await getStorageProvider(prisma);
    const original = provider.delete.bind(provider);
    const spy = vi.spyOn(provider, 'delete').mockImplementation(async params =>
      params.key === orphan.key ? Promise.reject(new Error('EACCES')) : original(params));
    try {
      const applied = await sweepStorage(prisma, logger, { apply: true, graceHours: 24, runId: randomUUID(), now: later() });
      expect(applied.find(b => b.bucket === 'company-assets')).toMatchObject({ deleted: 0, failed: 1 });
    } finally {
      spy.mockRestore();
    }
    expect(await prisma.fileObject.count({ where: { key: orphan.key } })).toBe(1);
    expect(await objectExists('company-assets', orphan.key)).toBe(true);
  });
});
