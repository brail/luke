/**
 * Removing a record that names a stored file (#306): which of the removed keys no other record
 * still names, and the deletion of those files once the writer's transaction has committed.
 */

import type { StorageBucket } from '@luke/core';
import type { Prisma } from '@luke/db';

import { deleteObjectByKey } from './index';

import type { Context } from '../lib/context';

/** A stored file a writer removed the last reference to. */
export type StoredFile = { bucket: StorageBucket; key: string };

/** The advisory lock `filesNoLongerNamed` holds on a key until the writer's commit. */
export const storedFileLockName = (file: StoredFile) => `stored-file:${file.bucket}:${file.key}`;

const keysOf = (keys: (string | null)[]) => [...new Set(keys.filter((key): key is string => key !== null))];

/**
 * The files a writer deletes after its commit: the keys it removed that no other record still
 * names. Rows can share a picture key (a legacy duplicate), and an automatic revision made before
 * 2026-09-26 can still name a live key until `repairAutoRevisionPhotos` repoints it; two images can
 * share a key too. Call it inside the writer's transaction, after its own writes and as its last
 * locking step. A writer whose delete cascades reads the keys first, under the lock the cascade
 * would take, so none is added meanwhile.
 *
 * Each key is locked first, until the commit: of two writers removing the last two references to one
 * key, the second waits for the first, then reads (a new snapshot, under READ COMMITTED) that the
 * other reference is gone. Without it each would still see the other's and the file would stay.
 * Locks are taken in one order, so two writers cannot wait on each other.
 */
export async function filesNoLongerNamed(
  tx: Prisma.TransactionClient,
  { pictureKeys = [], imageKeys = [] }: { pictureKeys?: (string | null)[]; imageKeys?: (string | null)[] }
): Promise<StoredFile[]> {
  const pictures = keysOf(pictureKeys).map(key => ({ bucket: 'collection-row-pictures' as const, key }));
  const images = keysOf(imageKeys).map(key => ({ bucket: 'merchandising-specsheet-images' as const, key }));
  if (pictures.length + images.length === 0) return [];

  const lockNames = [...pictures, ...images].map(storedFileLockName);
  // Raw SQL exception: transaction-scoped advisory locks, which the ORM cannot express. One statement,
  // in hash order (the lock's own identity, so two names sharing a hash keep one order too).
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(h) FROM (SELECT DISTINCT hashtext(n) AS h FROM unnest(${lockNames}::text[]) AS n ORDER BY h) AS locks`;

  // Each table only for the keys it can name: a delete with no picture or no image skips it.
  const pictureIn = { in: pictures.map(p => p.key) };
  const [namingRows, namingRevisions, namingImages] = await Promise.all([
    pictures.length > 0 ? tx.collectionLayoutRow.findMany({ where: { pictureKey: pictureIn }, select: { pictureKey: true } }) : [],
    pictures.length > 0 ? tx.collectionLayoutRowRevision.findMany({ where: { pictureKey: pictureIn }, select: { pictureKey: true } }) : [],
    images.length > 0 ? tx.merchandisingImage.findMany({ where: { key: { in: images.map(i => i.key) } }, select: { key: true } }) : [],
  ]);
  const namedPictures = new Set([...namingRows, ...namingRevisions].map(r => r.pictureKey));
  const namedImages = new Set(namingImages.map(i => i.key));
  return [...pictures.filter(p => !namedPictures.has(p.key)), ...images.filter(i => !namedImages.has(i.key))];
}

/**
 * Deletes each file, with its `FileObject` row and derivatives, after the writer's commit. Best
 * effort: a failure leaves an orphan and a warning, never fails the request, and never stops the
 * next file.
 */
export async function deleteStoredFilesAfterCommit(ctx: Context, files: StoredFile[]): Promise<void> {
  for (const file of files) {
    try {
      await deleteObjectByKey(ctx, file);
    } catch (err) {
      ctx.logger.warn({ err, ...file }, 'Stored file left behind after its record was removed');
    }
  }
}
