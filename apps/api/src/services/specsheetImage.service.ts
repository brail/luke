import { TRPCError } from '@trpc/server';

import { Prisma } from '@luke/db';

import { logAudit } from '../lib/auditLog';
import { FOREIGN_KEYS, isRecordNotFound, refuseOnForeignKey } from '../lib/error';
import { confirmPendingFile } from '../lib/pendingFile';
import { filesNoLongerNamed, type StoredFile } from '../storage/storedFileCleanup';

import { ingestImageAsset } from './asset.service';
import { resolveMerchImageBrandAccess, resolveMerchSpecsheetBrandAccess } from './brandScope.service';

import type { Context } from '../lib/trpc';

/**
 * Serializes every writer of one specsheet's images — upload, delete, set-default — so "exactly one
 * default while the gallery holds images" survives concurrent requests: each decides on what it
 * re-reads after taking the lock. Scoped to the transaction, released on commit or rollback.
 * Deleting a plan row takes it too, so the image keys it reads are all its cascade removes; a
 * catalog purge cascades over the images without it. A writer that then finds its specsheet or
 * image gone answers NOT_FOUND. Raw SQL because the Prisma ORM has no
 * advisory locks — the `acquireLastAdminLock` pattern.
 */
async function lockSpecsheetImages(tx: Prisma.TransactionClient, specsheetId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`merchandising-specsheet-images:${specsheetId}`}))`;
}

const imageNotFound = () => new TRPCError({ code: 'NOT_FOUND', message: 'Immagine non trovata' });
const specsheetNotFound = () => new TRPCError({ code: 'NOT_FOUND', message: 'Specsheet non trovata' });

/**
 * Validates and stores an image file for a merchandising specsheet.
 * Validates MIME type, file size, extension, and magic bytes before storage.
 * The first image of an empty gallery becomes the default; later ones are appended after the
 * highest order.
 *
 * The file is stored pending, outside the transaction (no lock held across storage I/O), and is
 * confirmed in the same locked transaction that creates the image row: if that transaction fails,
 * the file stays pending and the pending-file reaper removes it.
 *
 * @returns The new image record ID and its resolved public URL.
 * @throws {TRPCError} BAD_REQUEST if the file is corrupted or the type is invalid.
 * @throws {TRPCError} NOT_FOUND if the specsheet does not exist, or is deleted meanwhile.
 * @throws {TRPCError} FORBIDDEN if its plan's brand is outside the user's scope.
 */
export async function uploadSpecsheetImage(
  ctx: Context,
  params: {
    specsheetId: string;
    caption?: string;
    file: {
      filename: string;
      mimetype: string;
      stream: NodeJS.ReadableStream;
      size: number;
    };
  }
): Promise<{ id: string; publicUrl: string }> {
  // Existence and brand scope are checked before uploading, so a refused request stores nothing.
  await resolveMerchSpecsheetBrandAccess(ctx, params.specsheetId);
  const userId = ctx.session?.user.id;
  if (!userId) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Devi essere autenticato' });
  }

  const result = await ingestImageAsset(ctx, { kind: 'specsheet-image', file: params.file, pending: true });

  // A catalog purge cascades over the specsheet without taking the lock (a plan row delete takes
  // it), so the specsheet can still go between the re-read and the insert; the whole transaction,
  // the file's confirmation included, has rolled back.
  const image = await refuseOnForeignKey(FOREIGN_KEYS.specsheetImageSpecsheet, specsheetNotFound, () => ctx.prisma.$transaction(async tx => {
    await lockSpecsheetImages(tx, params.specsheetId);

    const specsheet = await tx.merchandisingSpecsheet.findUnique({
      where: { id: params.specsheetId },
      select: { id: true },
    });
    if (!specsheet) throw specsheetNotFound();

    const gallery = await tx.merchandisingImage.aggregate({
      where: { specsheetId: params.specsheetId },
      _count: { _all: true },
      _max: { order: true },
    });

    const key = await confirmPendingFile(tx, {
      fileObjectId: result.fileObjectId,
      bucket: result.bucket,
      userId,
    });
    if (!key) {
      // Just stored by this request as pending: only the reaper (after an hour) could have taken it.
      throw new Error(`Uploaded specsheet image ${result.fileObjectId} could not be confirmed`);
    }

    return tx.merchandisingImage.create({
      data: {
        specsheetId: params.specsheetId,
        key,
        isDefault: gallery._count._all === 0,
        order: (gallery._max.order ?? -1) + 1,
        caption: params.caption ?? null,
      },
    });
  }));

  await logAudit(ctx, {
    action: 'SPECSHEET_IMAGE_UPLOADED',
    targetType: 'MerchandisingSpecsheet',
    targetId: params.specsheetId,
    result: 'SUCCESS',
    metadata: { filename: result.originalName, size: params.file.size, imageId: image.id },
  });

  return { id: image.id, publicUrl: result.publicUrl };
}

/**
 * Deletes an image. If it was the default — as re-read under the lock, not as first seen — the
 * next image by order is promoted.
 *
 * @returns The specsheet the image belonged to, and its file unless another image still names it,
 *   for the caller to delete after the commit.
 * @throws {TRPCError} NOT_FOUND if the image does not exist, or is deleted meanwhile.
 * @throws {TRPCError} FORBIDDEN if its plan's brand is outside the user's scope.
 */
export async function deleteSpecsheetImage(
  ctx: Context,
  imageId: string
): Promise<{ specsheetId: string; files: StoredFile[] }> {
  const { specsheetId } = await resolveMerchImageBrandAccess(ctx, imageId);

  const files = await ctx.prisma.$transaction(async tx => {
    await lockSpecsheetImages(tx, specsheetId);

    // One statement re-reads and deletes: the row it returns is the image as it was under the lock.
    let deleted: { isDefault: boolean; key: string | null };
    try {
      deleted = await tx.merchandisingImage.delete({ where: { id: imageId }, select: { isDefault: true, key: true } });
    } catch (err) {
      if (isRecordNotFound(err)) throw imageNotFound();
      throw err;
    }

    if (deleted.isDefault) {
      const next = await tx.merchandisingImage.findFirst({ where: { specsheetId }, orderBy: { order: 'asc' } });
      if (next) {
        await tx.merchandisingImage.updateMany({ where: { id: next.id }, data: { isDefault: true } });
      }
    }
    return filesNoLongerNamed(tx, { imageKeys: [deleted.key] });
  });

  return { specsheetId, files };
}

/**
 * Deletes a merchandising plan row; its specsheet and the specsheet's images go with it (cascade).
 * The row is held first, so no specsheet is created for it meanwhile (the insert's foreign key check
 * waits); then the images' lock, from the read of their keys to the delete, so an upload either lands
 * before (and its key is read) or finds the specsheet gone.
 *
 * @returns The deleted row, and the images' files no other image still names, for the caller to
 *   delete after the commit.
 * @throws Prisma's record-not-found error if the row is deleted meanwhile, as the delete alone did.
 */
export async function deletePlanRow(
  ctx: Context,
  rowId: string
): Promise<{ deleted: { planId: string; articleCode: string }; files: StoredFile[] }> {
  return ctx.prisma.$transaction(async tx => {
    // Raw SQL exception: a row lock, which the ORM cannot express, inside an interactive transaction.
    // FOR UPDATE: it conflicts with the FOR KEY SHARE of a specsheet insert's foreign key check.
    await tx.$queryRaw(Prisma.sql`SELECT 1 FROM merchandising_plan_rows WHERE id = ${rowId} FOR UPDATE`);
    const specsheet = await tx.merchandisingSpecsheet.findUnique({ where: { rowId }, select: { id: true } });
    let imageKeys: (string | null)[] = [];
    if (specsheet) {
      await lockSpecsheetImages(tx, specsheet.id);
      const images = await tx.merchandisingImage.findMany({ where: { specsheetId: specsheet.id }, select: { key: true } });
      imageKeys = images.map(i => i.key);
    }
    const deleted = await tx.merchandisingPlanRow.delete({ where: { id: rowId }, select: { planId: true, articleCode: true } });
    return { deleted, files: await filesNoLongerNamed(tx, { imageKeys }) };
  });
}

/**
 * Makes an image the specsheet's default, clearing the flag on every other one.
 *
 * @returns The specsheet the image belongs to.
 * @throws {TRPCError} NOT_FOUND if the image does not exist, or is deleted meanwhile.
 * @throws {TRPCError} FORBIDDEN if its plan's brand is outside the user's scope.
 */
export async function setDefaultSpecsheetImage(ctx: Context, imageId: string): Promise<{ specsheetId: string }> {
  const { specsheetId } = await resolveMerchImageBrandAccess(ctx, imageId);

  await ctx.prisma.$transaction(async tx => {
    await lockSpecsheetImages(tx, specsheetId);

    await tx.merchandisingImage.updateMany({ where: { specsheetId }, data: { isDefault: false } });
    const { count } = await tx.merchandisingImage.updateMany({ where: { id: imageId }, data: { isDefault: true } });
    // The image is gone: throwing rolls the reset back too, so the previous default is kept.
    if (count === 0) throw imageNotFound();
  });

  return { specsheetId };
}
