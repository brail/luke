/**
 * The restore marker (#311): a small file on the API's volume, next to the master key, that records a
 * restore from the moment it closes the instance until an administrator ends maintenance. A restart
 * that finds it comes back closed and tells what the interrupted restore left (`restoreRecovery.ts`);
 * the entrypoint reads it before migrating (`restoreMarkerGate.ts`). It holds no secret.
 *
 * Also the process's storage hold: while a boot finds that the database may hold the backup's storage
 * settings, no storage provider is served and maintenance cannot end.
 */

import { mkdir, open, readdir, readFile, rename, rm, writeFile } from 'fs/promises';
import { join } from 'path';

import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { MaintenanceModeStateSchema } from '@luke/core';
import { PRISMA_MIGRATIONS_DIR } from '@luke/db';

import { lukeDataDir } from './workDirs';

import type { RestoreState } from './restorePipeline';

const MARKER_FILE = 'restore-in-progress.json';

/**
 * How far the restore got: `closed` before its first persisted change, `applying` once its stash exists
 * (written before `pg_restore` starts), `replaying` before the file replay, `finished` once it completed.
 * Once a failure's or a restart's outcome is recorded, the marker settles on what the database holds:
 * `closed` when unchanged, `finished` when restored.
 */
const RESTORE_MARKER_PHASES = ['closed', 'applying', 'replaying', 'finished'] as const;
export type RestoreMarkerPhase = (typeof RESTORE_MARKER_PHASES)[number];

const RestoreMarkerSchema = z.object({
  version: z.literal(1),
  /** The restore request's trace id: the dedupe key of its outcome audit row. */
  restoreId: z.string().min(1),
  phase: z.enum(RESTORE_MARKER_PHASES),
  stashSchema: z.string().min(1),
  /** Null until the safety snapshot's row exists. */
  safetySnapshotId: z.string().nullable(),
  backupId: z.string().min(1),
  /** The image's latest migration when the restore started (`imageLatestMigration`): the tail's code and
   *  schema are that image's. Null: the image bundles none. */
  imageMigrationName: z.string().min(1).nullable(),
  preserveAuditLog: z.boolean(),
  restoreFiles: z.boolean(),
  /** The state the restore closed the instance with; a boot closes it again with it. */
  maintenance: MaintenanceModeStateSchema,
  username: z.string(),
});
export type RestoreMarker = z.infer<typeof RestoreMarkerSchema>;

export type RestoreMarkerRead =
  | { kind: 'absent' }
  | { kind: 'valid'; marker: RestoreMarker }
  | { kind: 'unreadable'; cause: unknown };

/** Where the marker lives. */
export function restoreMarkerPath(): string {
  return join(lukeDataDir(), MARKER_FILE);
}

/** Makes a directory entry change durable: the rename or the removal survives a power loss. */
async function syncDir(): Promise<void> {
  const dir = await open(lukeDataDir(), 'r');
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

/** The migration folders bundled with the image, oldest first (timestamp-prefixed names sort by date). */
export async function bundledMigrationNames(migrationsDir = PRISMA_MIGRATIONS_DIR): Promise<string[]> {
  const entries = await readdir(migrationsDir, { withFileTypes: true });
  return entries.filter(e => e.isDirectory()).map(e => e.name).sort();
}

/** The image's latest migration: the same reading at the restore, at boot and in the entrypoint guard. */
export async function imageLatestMigration(migrationsDir?: string): Promise<string | null> {
  return (await bundledMigrationNames(migrationsDir)).at(-1) ?? null;
}

/** Writes the marker atomically and durably: a temp file (mode 0600), fsync, rename, directory fsync. */
export async function writeRestoreMarker(marker: RestoreMarker): Promise<void> {
  const path = restoreMarkerPath();
  const temp = `${path}.tmp`;
  await mkdir(lukeDataDir(), { recursive: true, mode: 0o700 });
  await rm(temp, { force: true }); // a leftover keeps its mode: the new file is created 0600
  await writeFile(temp, JSON.stringify(RestoreMarkerSchema.parse(marker)), { mode: 0o600, flush: true });
  await rename(temp, path);
  await syncDir();
}

/** Reads the marker: absent, valid, or present but unreadable (corrupt, unknown version, no access). */
export async function readRestoreMarker(): Promise<RestoreMarkerRead> {
  let raw: string;
  try {
    raw = await readFile(restoreMarkerPath(), 'utf8');
  } catch (error) {
    // A file-system call rejects with a Node `ErrnoException`.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
    return { kind: 'unreadable', cause: error };
  }
  try {
    return { kind: 'valid', marker: RestoreMarkerSchema.parse(JSON.parse(raw)) };
  } catch (error) {
    return { kind: 'unreadable', cause: error };
  }
}

/** Removes the marker, durably; an absent one is already removed. */
export async function removeRestoreMarker(): Promise<void> {
  await rm(restoreMarkerPath(), { force: true });
  await syncDir().catch((error: unknown) => {
    // No directory: nothing was ever written there. A file-system call rejects with a Node `ErrnoException`.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  });
}

/**
 * Removes the marker of a restore refused before its close: a write that fails after its rename leaves
 * one behind. Another restore's marker stays; so does an unreadable one, which may be another's, and
 * its cause is thrown.
 */
export async function discardRestoreMarker(restoreId: string): Promise<void> {
  const read = await readRestoreMarker();
  if (read.kind === 'unreadable') throw read.cause;
  if (read.kind === 'valid' && read.marker.restoreId === restoreId) await removeRestoreMarker();
}

/**
 * Why storage is held (#311): the interrupted restore's tail is pending, its state could not be
 * determined, or the marker could not be read. In each the database may hold the backup's storage
 * settings, and serving a provider built from them would read and write another store.
 */
export type StorageHoldReason = 'tail-pending' | 'unknown' | 'unreadable';

let storageHold: StorageHoldReason | null = null;

/** Holds storage for the rest of this process: only a restart, after the cause is dealt with, lifts it. */
export function holdStorageForRecovery(reason: StorageHoldReason): void {
  storageHold = reason;
}

/** Holds storage when `state` says the database may hold the backup's storage settings. */
export function holdStorageForState(state: RestoreState): void {
  if (state === 'restored-tail-pending') holdStorageForRecovery('tail-pending');
  if (state === 'unknown') holdStorageForRecovery('unknown');
}

/** Why storage is held, or `null`. */
export function storageHoldReason(): StorageHoldReason | null {
  return storageHold;
}

/** What a refused restore or end of maintenance tells the administrator while storage is held. */
export function storageHoldMessage(reason: StorageHoldReason): string {
  if (reason === 'tail-pending') {
    return "Un ripristino interrotto ha i passi finali in sospeso e lo storage è sospeso: riavvia l'API con la stessa versione per completarli, poi termina la manutenzione.";
  }
  return 'Lo stato di un ripristino interrotto non è determinabile e lo storage è sospeso: segui la procedura "Interrupted restore" in OPERATIONS.md ' +
    `(controlla le impostazioni di storage, rimuovi ${restoreMarkerPath()} nel container dell'API, riavvia).`;
}

/** Refuses a restore or the end of maintenance while storage is held: they would act on a database that may hold the backup's settings. */
export function assertStorageNotHeld(): void {
  if (storageHold) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: storageHoldMessage(storageHold) });
}

/** Test seam: lifts the hold, as a restart does. Its only guard is its name. */
export function releaseStorageHoldForTests(): void {
  storageHold = null;
}
