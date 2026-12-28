/**
 * The restore marker (#311): written atomically with mode 0600, read as absent, valid or unreadable,
 * removed idempotently; and the entrypoint guard that refuses an image whose schema differs from the
 * one a possibly pending tail was written for.
 */

import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  discardRestoreMarker,
  imageLatestMigration,
  readRestoreMarker,
  removeRestoreMarker,
  restoreMarkerPath,
  writeRestoreMarker,
  type RestoreMarker,
} from '../src/lib/backup/restoreMarker';
import { setLukeDirForTests } from '../src/lib/backup/workDirs';
import { restoreMarkerRefusal } from '../src/restoreMarkerGate';

const MARKER: RestoreMarker = {
  version: 1,
  restoreId: 'trace-1',
  phase: 'applying',
  stashSchema: '_luke_restore_stage_1',
  safetySnapshotId: 'safety-1',
  backupId: 'backup-1',
  imageMigrationName: '20260101000000_b',
  preserveAuditLog: true,
  restoreFiles: false,
  maintenance: {
    status: 'ACTIVE', scheduledAt: null, activatedAt: '2026-01-01T00:00:00.000Z', message: 'x', forceLogout: true,
    warningLeadMinutes: [], warningsSent: [], activatedByUserId: null, notifyByEmail: false,
  },
  username: 'admin',
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'luke-marker-unit-'));
  setLukeDirForTests(join(dir, 'luke'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('restore marker', () => {
  it('is absent before any write, and removing it then is harmless', async () => {
    expect(await readRestoreMarker()).toEqual({ kind: 'absent' });
    await removeRestoreMarker();
  });

  it('writes atomically with mode 0600, reads back, and is removed', async () => {
    await writeRestoreMarker(MARKER);
    expect((await stat(restoreMarkerPath())).mode & 0o777).toBe(0o600);
    expect(await readdir(join(dir, 'luke'))).toEqual(['restore-in-progress.json']); // no temp left
    expect(await readRestoreMarker()).toEqual({ kind: 'valid', marker: MARKER });

    await writeRestoreMarker({ ...MARKER, phase: 'finished' });
    expect(await readRestoreMarker()).toMatchObject({ kind: 'valid', marker: { phase: 'finished' } });

    await removeRestoreMarker();
    expect(await readRestoreMarker()).toEqual({ kind: 'absent' });
  });

  it.each([
    ['corrupt JSON', '{ not json'],
    ['an unknown version', JSON.stringify({ ...MARKER, version: 2 })],
    ['an unknown phase', JSON.stringify({ ...MARKER, phase: 'halfway' })],
  ])('reads %s as unreadable', async (_case, content) => {
    await mkdir(join(dir, 'luke'), { recursive: true });
    await writeFile(restoreMarkerPath(), content);
    expect(await readRestoreMarker()).toMatchObject({ kind: 'unreadable' });
  });
});

describe('discarding a refused restore\'s marker (#368)', () => {
  it('removes its own, leaves another restore\'s, and is harmless without one', async () => {
    await discardRestoreMarker(MARKER.restoreId);
    await writeRestoreMarker(MARKER);
    await discardRestoreMarker('trace-2');
    expect(await readRestoreMarker()).toEqual({ kind: 'valid', marker: MARKER });
    await discardRestoreMarker(MARKER.restoreId);
    expect(await readRestoreMarker()).toEqual({ kind: 'absent' });
  });

  it('leaves an unreadable one and says so', async () => {
    await mkdir(join(dir, 'luke'), { recursive: true });
    await writeFile(restoreMarkerPath(), '{ not json');
    await expect(discardRestoreMarker(MARKER.restoreId)).rejects.toThrow();
    expect(await readRestoreMarker()).toMatchObject({ kind: 'unreadable' });
  });
});

describe('entrypoint guard', () => {
  let migrations: string;
  beforeEach(async () => {
    migrations = join(dir, 'migrations');
    for (const name of ['20260101000000_b', '20250101000000_a']) await mkdir(join(migrations, name), { recursive: true });
    await writeFile(join(migrations, 'migration_lock.toml'), '');
  });

  it('reads the image\'s latest migration folder', async () => {
    expect(await imageLatestMigration(migrations)).toBe('20260101000000_b');
  });

  it('lets the image start without a marker, as the image that wrote it, or outside the commit window', async () => {
    expect(await restoreMarkerRefusal(migrations)).toBeNull();
    await writeRestoreMarker(MARKER);
    expect(await restoreMarkerRefusal(migrations)).toBeNull();
    // `replaying` is written after the tail committed: nothing is left for this image to complete.
    for (const phase of ['closed', 'replaying', 'finished'] as const) {
      await writeRestoreMarker({ ...MARKER, phase, imageMigrationName: '20250101000000_a' });
      expect(await restoreMarkerRefusal(migrations)).toBeNull();
    }
  });

  it('refuses another image while applying', async () => {
    await writeRestoreMarker({ ...MARKER, imageMigrationName: '20250101000000_a' });
    expect(await restoreMarkerRefusal(migrations)).toMatch(/20250101000000_a.*20260101000000_b.*Start the previous image/s);
  });

  it('leaves an unreadable marker to the boot', async () => {
    await mkdir(join(dir, 'luke'), { recursive: true });
    await writeFile(restoreMarkerPath(), '{ not json');
    expect(await restoreMarkerRefusal(migrations)).toBeNull();
  });
});
