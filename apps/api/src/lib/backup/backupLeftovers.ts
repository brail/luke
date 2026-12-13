/**
 * What interrupted backup work leaves behind (#311): work directories under the temporary roots, each a
 * copy of the data, and the temporary databases created beside them.
 */

import { readdir } from 'fs/promises';

import { bridgeDatabaseName } from './migrationBridge';
import { RESTORE_STAGING_DATABASE } from './nonProductionRestore';
import { dropDatabase, parseDatabaseUrl, type PgConnectionParts } from './pgConnection';
import { removeWorkDir, TEMP_ROOTS, tempRoot, type TempRoot } from './workDirs';

import type { FastifyBaseLogger } from 'fastify';

/**
 * Removes what interrupted backup work left, at every start after the recovery (#311): the work
 * directories under the three temporary roots, each a copy of the data, and the temporary databases a
 * crash left beside them. A bridge's database and a non-production restore's staging database live only
 * while their work directory exists, so the directories left say which databases to drop; databases
 * first, so that a crash here leaves the directories to say it again. Nothing runs yet (one instance,
 * ADR-011). Never throws: a failure is logged with what to remove by hand.
 */
export async function sweepBackupLeftovers(log: FastifyBaseLogger): Promise<void> {
  // An absent root left nothing; one that cannot be read is logged by its removal below.
  const left = (root: TempRoot) => readdir(tempRoot(root)).catch(() => []);
  const [bridges, restores] = await Promise.all([left('bridge-tmp'), left('restore-tmp')]);
  const databases = bridges.map(bridgeDatabaseName);
  if (restores.length > 0) databases.push(RESTORE_STAGING_DATABASE);
  if (databases.length > 0) {
    let mainDb: PgConnectionParts;
    try {
      mainDb = parseDatabaseUrl();
    } catch (err) {
      log.error({ err, databases }, 'Backup leftovers: the temporary databases could not be dropped: drop them by hand');
      return; // the work directories stay, to name them again at the next start
    }
    // dropDatabase never throws: it logs its own failure with the command to run by hand.
    await Promise.all(databases.map(name => dropDatabase(mainDb, name, log)));
  }
  await Promise.all(TEMP_ROOTS.map(root => removeWorkDir(tempRoot(root), log)));
}
