import { chmod } from 'fs/promises';

import { describe, expect, it, vi } from 'vitest';

import type { PrismaClient } from '@luke/db';

import { getStorageProvider } from '../../../storage';
import { runBackupJob, type BackupLogger } from '../dumpPipeline';
import { tempRoot } from '../workDirs';

/**
 * A failed backup records why. Node's dual-stack connect failure (storage down) is an
 * `AggregateError` with an empty `message`: two backups were recorded `FAILED` with an empty
 * `errorMessage` and logged nothing more (#49).
 */

vi.mock('../pgConnection', () => ({
  parseDatabaseUrl: () => ({ host: 'db', port: '5432', user: 'luke', database: 'luke', password: 'unused' }),
  runPgBinary: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../storage', () => ({ getStorageProvider: vi.fn() }));

function errno(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/** A job's collaborators, as far as runBackupJob reaches before its storage step fails. */
function job(updateMany = vi.fn().mockResolvedValue({ count: 1 })) {
  const error = vi.fn();
  // Only the members runBackupJob touches before the storage step fails.
  const prisma = { backupRecord: { updateMany } } as unknown as PrismaClient;
  const logger = { info: vi.fn(), warn: vi.fn(), error } as unknown as BackupLogger;
  return { updateMany, error, params: { prisma, backupId: `test-${crypto.randomUUID()}`, scope: 'DB' as const, logger } };
}

describe('runBackupJob failure', () => {
  it('records and logs the reasons of an error whose own message is empty', async () => {
    const refused = new AggregateError(
      [errno('connect ECONNREFUSED ::1:8333', 'ECONNREFUSED'), errno('connect ECONNREFUSED 127.0.0.1:8333', 'ECONNREFUSED')],
      '',
    );
    vi.mocked(getStorageProvider).mockRejectedValue(refused);
    const { updateMany, error, params } = job();

    await runBackupJob(params);

    expect(updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: { status: 'FAILED', errorMessage: expect.stringContaining('connect ECONNREFUSED ::1:8333') },
    }));
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ err: refused }), 'Backup: failed');
  });

  // A cleanup that fails is logged, never swallowed (#311): a dump left on disk holds a copy of the data.
  // Root ignores directory permissions.
  it.skipIf(process.getuid?.() === 0)('logs the path of a work directory it cannot remove', async () => {
    // The job fails once its work directory exists; a read-only root then refuses its removal.
    vi.mocked(getStorageProvider).mockImplementation(async () => {
      await chmod(tempRoot('backup-tmp'), 0o500);
      throw new Error('storage down');
    });
    const { error, params } = job();

    try {
      await runBackupJob(params);
    } finally {
      await chmod(tempRoot('backup-tmp'), 0o700);
    }

    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ path: expect.stringContaining(params.backupId), err: expect.objectContaining({ code: 'EACCES' }) }),
      expect.any(String),
    );
  });

  it('logs a failure it cannot record on the backup row', async () => {
    vi.mocked(getStorageProvider).mockRejectedValue(new Error('storage down'));
    const rowError = new Error('the database is gone');
    const { error, params } = job(vi.fn().mockResolvedValueOnce({ count: 1 }).mockRejectedValueOnce(rowError));

    await runBackupJob(params);

    expect(error).toHaveBeenCalledWith(expect.objectContaining({ backupId: params.backupId, err: rowError }), expect.any(String));
  });
});
