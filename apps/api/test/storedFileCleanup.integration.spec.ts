/**
 * Deleting a record that names a stored file deletes the file after the commit (#306): a collection
 * row, a group with its rows, a specsheet image, a merchandising plan row with its specsheet's
 * images. A key another record still names — another row, an automatic revision made before
 * 2026-09-26 that still holds a live key, another image — stays stored, for a delete and for a
 * picture replace alike.
 */

import { createHash, randomUUID } from 'crypto';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { COLLECTION_STATUS, type StorageBucket } from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { createRevision } from '../src/services/collectionLayoutRevision.service';
import { getStorageProvider, resetStorageProvider } from '../src/storage';
import { storedFileLockName } from '../src/storage/storedFileCleanup';

import { createCallerWithSession, createTestUser, setupTestDb } from './helpers';
import { createBrandAndSeason } from './helpers/calendarFixture';
import { whileHeld } from './helpers/heldTransaction';
import { createValidPngBuffer, seedLocalStorageConfig } from './helpers/storageTestHelper';

import type { UserSession } from '../src/lib/auth';

let prisma: PrismaClient;
let basePath: string;
let session: UserSession;
let userId: string;
let layoutId: string;
let brandId: string;
let seasonId: string;

const caller = () => createCallerWithSession(session);

beforeAll(async () => {
  prisma = await setupTestDb();
  basePath = await mkdtemp(join(tmpdir(), 'luke-stored-file-cleanup-'));
  await seedLocalStorageConfig(prisma, basePath);
  // No background derivative work outliving the test.
  await prisma.appConfig.update({ where: { key: 'storage.derivatives.enabled' }, data: { value: 'false' } });
  resetStorageProvider();

  const admin = await createTestUser('admin');
  session = admin.session;
  userId = admin.user.id;

  ({ brandId, seasonId } = await createBrandAndSeason(prisma, 'SF'));
  layoutId = (await caller().collectionLayout.getOrCreate({ brandId, seasonId, availableGenders: ['MAN'] })).id;
});

afterAll(async () => {
  resetStorageProvider();
  await rm(basePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

/** A stored file with its confirmed `FileObject`, as a saved picture or image leaves it. */
async function storedFile(bucket: StorageBucket) {
  const payload = createValidPngBuffer();
  const { key } = await (await getStorageProvider(prisma)).put({
    bucket, originalName: 'file.png', contentType: 'image/png', size: payload.byteLength, stream: Readable.from(payload),
  });
  await prisma.fileObject.create({
    data: {
      bucket, key, originalName: 'file.png', size: payload.byteLength, contentType: 'image/png',
      checksumSha256: createHash('sha256').update(payload).digest('hex'), createdBy: userId, confirmedAt: new Date(),
    },
  });
  return key;
}

/** Whether the file is still stored: its `FileObject` row and its bytes. */
async function isStored(bucket: StorageBucket, key: string) {
  const row = (await prisma.fileObject.count({ where: { bucket, key } })) > 0;
  const bytes = await (await getStorageProvider(prisma)).get({ bucket, key }).then(
    result => {
      (result.stream as Readable).destroy();
      return true;
    },
    () => false
  );
  expect(bytes).toBe(row);
  return row;
}

const picture = () => storedFile('collection-row-pictures');
const pictureStored = (key: string) => isStored('collection-row-pictures', key);
const image = () => storedFile('merchandising-specsheet-images');
const imageStored = (key: string) => isStored('merchandising-specsheet-images', key);

async function group() {
  return (await caller().collectionLayout.groups.create({ collectionLayoutId: layoutId, data: { name: `G ${randomUUID().substring(0, 4)}` } })).id;
}

/** A row in the group, holding `pictureKey` (written directly: only the server links a picture). */
async function row(groupId: string, pictureKey: string | null) {
  const created = await caller().collectionLayout.rows.create({
    groupId, gender: 'MAN', line: `Linea ${randomUUID().substring(0, 6)}`, status: COLLECTION_STATUS[0],
    productCategory: 'TEST', skuForecast: null, qtyForecast: null,
  });
  await prisma.collectionLayoutRow.update({ where: { id: created.id }, data: { pictureKey } });
  return created.id;
}

/** An automatic revision snapshotted the pre-2026-09-26 way: it names the rows' live keys. */
async function legacyRevision() {
  await createRevision(
    { collectionLayoutId: layoutId, revisionTypeValue: 'MILESTONE_DATA', cause: 'MILESTONE', milestoneId: randomUUID(), notes: 'legacy' },
    userId,
    async key => key,
    prisma,
  );
}

describe('deleting a collection row', () => {
  it('deletes its picture', async () => {
    const key = await picture();
    const rowId = await row(await group(), key);

    await caller().collectionLayout.rows.delete({ rowId });

    expect(await pictureStored(key)).toBe(false);
  });

  it('keeps a picture another row names', async () => {
    const key = await picture();
    const groupId = await group();
    const [rowId] = await Promise.all([row(groupId, key), row(groupId, key)]);

    await caller().collectionLayout.rows.delete({ rowId });

    expect(await pictureStored(key)).toBe(true);
  });

  it('keeps a picture a legacy revision names', async () => {
    const key = await picture();
    const rowId = await row(await group(), key);
    await legacyRevision();

    await caller().collectionLayout.rows.delete({ rowId });

    expect(await pictureStored(key)).toBe(true);
  });
});

describe('two writers removing the last two references to one picture', () => {
  it('the second waits for the first, then deletes the file', async () => {
    const key = await picture();
    const groupId = await group();
    const [first, second] = await Promise.all([row(groupId, key), row(groupId, key)]);

    // The held transaction is the first writer, between its delete and its commit: it holds the
    // key's lock, as `filesNoLongerNamed` takes it, and still sees the second row naming the key.
    const outcome = await whileHeld(
      async holder => {
        await holder.query('DELETE FROM collection_layout_rows WHERE id = $1', [first]);
        await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [storedFileLockName({ bucket: 'collection-row-pictures', key })]);
      },
      () => caller().collectionLayout.rows.delete({ rowId: second }),
    );

    expect(outcome.status).toBe('fulfilled');
    expect(await pictureStored(key)).toBe(false);
  });
});

describe('deleting a group', () => {
  it('deletes its rows\' pictures, and keeps one a row of another group names', async () => {
    const [own, shared] = await Promise.all([picture(), picture()]);
    const groupId = await group();
    await row(groupId, own);
    await row(groupId, shared);
    await row(groupId, null);
    await row(await group(), shared);

    await caller().collectionLayout.groups.delete({ groupId });

    expect(await pictureStored(own)).toBe(false);
    expect(await pictureStored(shared)).toBe(true);
  });
});

describe('replacing a row picture', () => {
  it('keeps the previous picture a legacy revision names', async () => {
    const key = await picture();
    const rowId = await row(await group(), key);
    await legacyRevision();

    await caller().collectionLayout.rows.update({ rowId, data: { removePicture: true } });

    expect(await pictureStored(key)).toBe(true);
  });
});

describe('merchandising images', () => {
  async function planRow() {
    const plan = await caller().merchandisingPlan.getOrCreate({ brandId, seasonId });
    return caller().merchandisingPlan.createRow({
      planId: plan.id, articleCode: `ART-${randomUUID().substring(0, 6)}`, styleDescription: 'Style', colorCode: 'C1',
      colorDescription: 'Black', gender: 'MAN', productCategory: 'SNEAKER',
    });
  }

  /** A plan row with a specsheet holding one image per key. */
  async function planRowWithImages(keys: string[]) {
    const { id: planRowId } = await planRow();
    const specsheetId = (await caller().merchandisingPlan.upsertSpecsheet({ rowId: planRowId, supplierName: 'S' })).id;
    const images = await Promise.all(keys.map((key, order) =>
      prisma.merchandisingImage.create({ data: { specsheetId, key, isDefault: order === 0, order } })));
    return { planRowId, imageIds: images.map(i => i.id) };
  }

  it('deleting an image deletes its file, and keeps one another image names', async () => {
    const [own, shared] = await Promise.all([image(), image()]);
    const { imageIds } = await planRowWithImages([own, shared, shared]);

    await caller().merchandisingPlan.deleteImage({ id: imageIds[0] });
    await caller().merchandisingPlan.deleteImage({ id: imageIds[1] });

    expect(await imageStored(own)).toBe(false);
    expect(await imageStored(shared)).toBe(true);
  });

  it('deleting a plan row waits for a specsheet created meanwhile, and deletes its image files', async () => {
    const key = await image();
    const { id: planRowId } = await planRow();

    // The held transaction creates the row's specsheet and an image in it, not yet committed: the
    // delete must wait for it and then read the image's key, not cascade over a key it never read.
    const outcome = await whileHeld(
      async holder => {
        const specsheetId = randomUUID();
        await holder.query(
          'INSERT INTO merchandising_specsheets (id, "rowId", "createdAt", "updatedAt") VALUES ($1, $2, now(), now())',
          [specsheetId, planRowId]
        );
        await holder.query(
          `INSERT INTO merchandising_images (id, "specsheetId", key, "isDefault", "order", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, true, 0, now(), now())`,
          [randomUUID(), specsheetId, key]
        );
      },
      () => caller().merchandisingPlan.deleteRow({ id: planRowId }),
    );

    expect(outcome.status).toBe('fulfilled');
    expect(await imageStored(key)).toBe(false);
  });

  it('deleting a plan row deletes its specsheet\'s image files', async () => {
    const keys = await Promise.all([image(), image()]);
    const { planRowId } = await planRowWithImages(keys);

    await caller().merchandisingPlan.deleteRow({ id: planRowId });

    expect(await imageStored(keys[0])).toBe(false);
    expect(await imageStored(keys[1])).toBe(false);
  });
});
