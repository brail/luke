/**
 * Entrypoint guard (#311), run before `prisma migrate deploy`: a restore interrupted while `applying`
 * may have committed `pg_restore` and left its final steps pending, and only the image that wrote the
 * marker may complete them at boot. Another image refuses to start rather than migrate a half-restored
 * database and switch storage under it.
 *
 * Usage: `node dist/restoreMarkerGate.js`. Exits 1 on refusal. An unreadable marker does not refuse:
 * the boot closes the instance and holds storage itself.
 */

import { imageLatestMigration, readRestoreMarker, restoreMarkerPath } from './lib/backup/restoreMarker';

/** `null` when the image may start; otherwise the reason it may not. */
export async function restoreMarkerRefusal(migrationsDir?: string): Promise<string | null> {
  const read = await readRestoreMarker();
  // `replaying` and `finished` come after the tail committed: nothing is left to complete.
  if (read.kind !== 'valid' || read.marker.phase !== 'applying') return null;
  const { imageMigrationName } = read.marker;
  const latest = await imageLatestMigration(migrationsDir);
  if (latest === imageMigrationName) return null;
  return (
    `An interrupted restore (${restoreMarkerPath()}) may have final steps pending, written by the image ` +
    `whose latest migration is ${imageMigrationName ?? 'none'}; this image's is ${latest ?? 'none'}. ` +
    'Start the previous image to complete the interrupted restore, then upgrade.'
  );
}

if (require.main === module) {
  restoreMarkerRefusal().then(
    refusal => {
      if (!refusal) return;
      process.stderr.write(`✖ ${refusal}\n`);
      process.exit(1);
    },
    (error: unknown) => {
      process.stderr.write(`✖ Could not check the restore marker: ${String(error)}\n`);
      process.exit(1);
    },
  );
}
