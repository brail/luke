import { Readable } from 'stream';

import { describe, expect, it, vi } from 'vitest';

import type { PrismaClient } from '@luke/db';

import { getStorageProvider } from '../../../storage';
import { BackupImportValidationError, runImportJob } from '../importPipeline';

import type { BackupLogger } from '../dumpPipeline';

/**
 * An import whose stored body fails its checksum removes the blob; a removal that fails is logged
 * with the object it left, and the import still answers with its own error (#311).
 */

vi.mock('../../../storage', () => ({ getStorageProvider: vi.fn() }));
vi.mock('../../configManager', () => ({ getBackupRetentionDays: vi.fn().mockResolvedValue(30) }));
vi.mock('../crypto', () => ({
  unwrapDekWithPassphrase: vi.fn().mockResolvedValue(Buffer.alloc(32)),
  wrapDek: vi.fn().mockReturnValue('wrapped'),
}));
vi.mock('../exportFormat', () => ({
  splitExportEnvelope: vi.fn().mockResolvedValue({
    header: { checksumSha256: 'expected', passphraseWrapped: {} },
    body: Readable.from([]),
  }),
}));

describe('runImportJob cleanup', () => {
  it('logs the bucket and key of a blob it cannot remove and throws its own error', async () => {
    const removal = new Error('storage down');
    const provider = {
      put: vi.fn().mockResolvedValue({ checksumSha256: 'different', size: 0 }),
      delete: vi.fn().mockRejectedValue(removal),
    };
    vi.mocked(getStorageProvider).mockResolvedValue(provider as never); // only the two members the import calls
    const error = vi.fn();
    // A logger stub: the import logs only through it.
    const logger = { info: vi.fn(), warn: vi.fn(), error } as unknown as BackupLogger;
    const prisma = {} as PrismaClient; // the import fails before it writes a row

    const run = runImportJob({ prisma, fileStream: Readable.from([]), passphrase: 'x', createdById: 'u', logger });

    await expect(run).rejects.toBeInstanceOf(BackupImportValidationError);
    const key = vi.mocked(provider.put).mock.calls[0]?.[0].key;
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ bucket: 'backups', key, err: removal }), expect.any(String));
  });
});
