/**
 * Where backup work keeps its files on disk: `~/.luke` on the API's volume, beside the master key and
 * the restore marker. Each kind of work unpacks into its own root; a crashed run leaves its directory
 * there, holding a copy of the data, until the next start sweeps the roots (#311).
 */

import { rm } from 'fs/promises';
import { join } from 'path';

import { LUKE_DATA_DIR } from '@luke/core/server';

import type { FastifyBaseLogger } from 'fastify';

/** The roots backup work unpacks into: backups, restores, migration bridges. Nothing else lives under them. */
export const TEMP_ROOTS = ['backup-tmp', 'restore-tmp', 'bridge-tmp'] as const;
export type TempRoot = (typeof TEMP_ROOTS)[number];

let lukeDir = LUKE_DATA_DIR;

/** The API's data directory, as backup work and the restore marker use it: `LUKE_DATA_DIR`, unless a test moved it. */
export function lukeDataDir(): string {
  return lukeDir;
}

/** The directory one kind of backup work unpacks into. */
export function tempRoot(root: TempRoot): string {
  return join(lukeDir, root);
}

/**
 * Test seam: points the data directory at another one, so that no test writes into the real
 * `~/.luke`. Its only guard is its name.
 */
export function setLukeDirForTests(dir: string): void {
  lukeDir = dir;
}

/** Removes a work directory; a failure is logged with its path, never thrown: the work's own outcome stands. */
export async function removeWorkDir(path: string, log: Pick<FastifyBaseLogger, 'error'>): Promise<void> {
  await rm(path, { recursive: true, force: true }).catch((err: unknown) => {
    log.error({ err, path }, 'Removing a backup work directory failed: it holds a copy of the data, remove it by hand');
  });
}
