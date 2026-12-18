/**
 * The backup statuses `@luke/core` defines for the API and the web page match the database enum, and
 * the unfinished set is the one the server refuses to delete and the page keeps polling (#352).
 */
import { describe, expect, expectTypeOf, it } from 'vitest';

import { BACKUP_STATUSES, isUnfinishedBackup, UNFINISHED_BACKUP_STATUSES, type BackupRecordStatus } from '@luke/core';
import { BackupStatus } from '@luke/db';

describe('backup statuses', () => {
  it('are the Prisma BackupStatus values', () => {
    // Checked by `typecheck:test` too: a value added on either side alone fails to compile.
    expectTypeOf<BackupRecordStatus>().toEqualTypeOf<BackupStatus>();
    expect([...BACKUP_STATUSES].sort()).toEqual(Object.values(BackupStatus).sort());
  });

  it('leave PENDING and RUNNING unfinished, and only those', () => {
    expect(UNFINISHED_BACKUP_STATUSES).toEqual(['PENDING', 'RUNNING']);
    expect(BACKUP_STATUSES.filter(isUnfinishedBackup)).toEqual(['PENDING', 'RUNNING']);
  });
});
