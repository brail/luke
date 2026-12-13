/**
 * The restore preflight tells a refusal the admin can act on from a server fault.
 *
 * A `RestorePreconditionError` (toolchain skew, an archive from a newer pg_dump, no dump in the
 * archive) carries text written for the admin and goes out as a 412. Anything else the preflight
 * catches — a driver error, a filesystem error with a local path, a pg_restore that could not
 * start — is a 500 with a fixed text in every environment, the caught error only in its cause
 * (#255). Before this split, every one of them went out as a 412 carrying the caught message
 * verbatim.
 */

import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { BACKUP_RESTORE_CONFIRM_PHRASE } from '@luke/core';

import * as dumpPipeline from '../src/lib/backup/dumpPipeline';
import { getLatestMigrationName } from '../src/lib/backup/dumpPipeline';
import * as migrationBridge from '../src/lib/backup/migrationBridge';
import * as restorePipeline from '../src/lib/backup/restorePipeline';
import { assertDumpReadable, RestorePreconditionError } from '../src/lib/backup/restorePipeline';
import * as maintenanceMode from '../src/lib/maintenanceMode';

import { createCallerAs, createSilentLogger, setupTestDb } from './helpers';
import { RESTORE_TAIL } from './helpers/restoreTail';

// Spies, not `vi.mock`: `test/setup.procedureUsage.ts` loads `appRouter` before a hoisted mock in
// this file could apply, so the router would keep the real module. A spy replaces the export on
// the module the router already holds.
describe('backup.restore preflight', () => {
  let prisma: Awaited<ReturnType<typeof setupTestDb>>;
  let backupId: string;
  let toolchainCheck: ReturnType<typeof vi.spyOn>;
  let staging: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    prisma = await setupTestDb();
    // Same schema as the running database, so the compatibility gate lets the call reach the
    // preflight. The crypto metadata only has to be present: nothing is decrypted.
    const record = await prisma.backupRecord.create({
      data: {
        filename: 'preflight-test.lukebak',
        scope: 'DB',
        trigger: 'MANUAL',
        status: 'COMPLETED',
        ivHex: '00',
        authTagHex: '00',
        wrappedDekHex: '00',
        schemaMigrationName: await getLatestMigrationName(prisma),
      },
    });
    backupId = record.id;
    toolchainCheck = vi.spyOn(restorePipeline, 'assertPgToolchainCompatible').mockResolvedValue(undefined);
    staging = vi.spyOn(restorePipeline, 'stageBackupArchive');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The audit row carries a stable code, never the caught message. */
  async function failedRestoreAuditMetadata() {
    const row = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'BACKUP_RESTORE', targetId: backupId, result: 'FAILURE' },
    });
    return row.metadata;
  }

  async function restore() {
    const caller = await createCallerAs('admin');
    return caller.maintenance.backup.restore({
      id: backupId,
      preserveAuditLog: true,
      restoreFiles: false,
      confirmPhrase: BACKUP_RESTORE_CONFIRM_PHRASE,
    });
  }

  it('keeps a toolchain refusal as a 412 with its own text', async () => {
    toolchainCheck.mockRejectedValue(
      new RestorePreconditionError('pg_restore è alla major 18, il server PostgreSQL alla 16')
    );

    await expect(restore()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'pg_restore è alla major 18, il server PostgreSQL alla 16',
    });
  });

  it('reports any other toolchain-check failure as a server fault, with a fixed text', async () => {
    toolchainCheck.mockRejectedValue(
      new Error('connect ECONNREFUSED /var/run/postgresql/.s.PGSQL.5432')
    );

    await expect(restore()).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Controllo di compatibilità di pg_dump e pg_restore non riuscito: il dettaglio è nel log del server',
    });
  });

  it('keeps a staging refusal as a 412', async () => {
    staging.mockRejectedValue(
      new RestorePreconditionError('L\'archivio del backup non contiene il dump del database')
    );

    await expect(restore()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Backup non ripristinabile: L\'archivio del backup non contiene il dump del database',
    });
    expect(await failedRestoreAuditMetadata()).toMatchObject({ errorCode: 'PRECONDITION_FAILED' });
  });

  it('reports a staging failure it does not recognise as a server fault', async () => {
    staging.mockRejectedValue(
      new Error("EACCES: permission denied, mkdir '/home/node/.luke/restore-tmp/x'")
    );

    await expect(restore()).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Backup non ripristinabile: il dettaglio è nel log del server',
    });
    const metadata = await failedRestoreAuditMetadata();
    expect(metadata).toMatchObject({ errorCode: 'INTERNAL_SERVER_ERROR' });
    expect(JSON.stringify(metadata)).not.toContain('/home/node');
  });

  describe('past the preflight', () => {
    /** Text only the dump or restore tool's output carries: it must appear in no answer (#255). */
    const TOOL_TEXT = 'pg-tool-detail-5c1e';

    beforeEach(() => {
      // A staged archive the rest of the call only passes along: nothing reads it here.
      staging.mockResolvedValue({ workDir: '/nonexistent', dumpPath: '/nonexistent/db.dump', stagedFiles: [] });
      vi.spyOn(restorePipeline, 'discardStagedRestore').mockResolvedValue(undefined);
      // The lockdown a restore takes would set the process's maintenance cache for later tests.
      vi.spyOn(maintenanceMode, 'writeMaintenanceState').mockImplementation(async (_prisma, next) => next);
      vi.spyOn(maintenanceMode, 'forceLogoutNonAdmins').mockResolvedValue(undefined);
    });

    /** The safety snapshot's job, ending its row as `status` with `errorMessage`. */
    function snapshotEndsAs(status: 'COMPLETED' | 'FAILED', errorMessage: string | null = null) {
      vi.spyOn(dumpPipeline, 'runBackupJob').mockImplementation(async ({ backupId: id }) => {
        await prisma.backupRecord.update({ where: { id }, data: { status, errorMessage } });
      });
    }

    it('answers a failed safety snapshot with a fixed text; its error stays on its row', async () => {
      snapshotEndsAs('FAILED', TOOL_TEXT);

      await expect(restore()).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Snapshot di sicurezza pre-restore fallito, restore annullato: il dettaglio è nella sua riga in elenco',
      });
      expect(await prisma.backupRecord.findFirst({ where: { trigger: 'PRE_RESTORE_SAFETY' } }))
        .toMatchObject({ status: 'FAILED', errorMessage: TOOL_TEXT });
      expect(await failedRestoreAuditMetadata()).toMatchObject({ errorCode: 'INTERNAL_SERVER_ERROR' });
    });

    describe('one at a time (#248)', () => {
      const STAGED = { workDir: '/nonexistent', dumpPath: '/nonexistent/db.dump', stagedFiles: [] };

      function gate() {
        let open!: () => void;
        const opened = new Promise<void>(resolve => (open = resolve));
        return { opened, open };
      }

      it('a second restore while one runs is refused; the first takes one snapshot and applies once', async () => {
        snapshotEndsAs('COMPLETED');
        const apply = vi.spyOn(restorePipeline, 'applyStagedRestore').mockResolvedValue(RESTORE_TAIL);
        const held = gate();
        staging.mockImplementationOnce(() => held.opened.then(() => STAGED));

        const first = restore();
        await vi.waitFor(() => expect(staging).toHaveBeenCalledOnce());
        await expect(restore()).rejects.toMatchObject({ code: 'CONFLICT', message: 'Un ripristino è già in corso' });
        held.open();

        await expect(first).resolves.toMatchObject({ success: true });
        expect(await prisma.backupRecord.count({ where: { trigger: 'PRE_RESTORE_SAFETY' } })).toBe(1);
        expect(apply).toHaveBeenCalledOnce();
        expect(staging).toHaveBeenCalledOnce();
      });

      it.each([
        ['staging', () => staging.mockRejectedValueOnce(new Error('unreadable'))],
        ['the safety snapshot', () => snapshotEndsAs('FAILED')],
        ['the apply', () => {
          snapshotEndsAs('COMPLETED');
          vi.spyOn(restorePipeline, 'applyStagedRestore').mockRejectedValueOnce(new Error('pg_restore failed'));
        }],
      ])('a failure at %s releases the guard for the next restore', async (_step, failAt) => {
        failAt();
        await expect(restore()).rejects.toThrow();

        // The next restore is not refused as already running: it reaches staging again.
        staging.mockRejectedValueOnce(new Error('stop here'));
        await expect(restore()).rejects.not.toMatchObject({ code: 'CONFLICT' });
        expect(staging).toHaveBeenCalledTimes(2);
      });
    });

    it('answers a failed restore with a fixed text, the tool output only in its cause', async () => {
      snapshotEndsAs('COMPLETED');
      vi.spyOn(restorePipeline, 'applyStagedRestore').mockRejectedValue(new Error(TOOL_TEXT));

      await expect(restore()).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Restore fallito: il dettaglio è nel log del server',
        cause: { message: TOOL_TEXT },
      });
    });
  });
});

// Goes through the real `catch` of `assertDumpReadable`, with the real `pg_restore`.
describe('assertDumpReadable', () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'luke-dump-probe-'));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('recognises an archive written by a newer pg_dump', async () => {
    // A custom-format header is the "PGDMP" magic followed by the format version; 1.99 is newer
    // than any pg_restore reads. The probe must match it even where pg_restore is localised.
    const dumpPath = join(dir, 'newer.dump');
    await writeFile(dumpPath, Buffer.concat([Buffer.from('PGDMP'), Buffer.from([1, 99, 0])]));

    const error = await assertDumpReadable(dumpPath, createSilentLogger()).catch(e => e);

    expect(error).toBeInstanceOf(RestorePreconditionError);
    expect(error.message).toContain('1.99');
    expect(error.message).not.toContain(dumpPath);
  });

  it('does not treat a file pg_restore cannot open as a refusal', async () => {
    const error = await assertDumpReadable(join(dir, 'missing.dump'), createSilentLogger()).catch(e => e);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(RestorePreconditionError);
  });

  it('does not treat a pg_restore that cannot start as a refusal', async () => {
    vi.stubEnv('PATH', '');

    const error = await assertDumpReadable(join(dir, 'any.dump'), createSilentLogger()).catch(e => e);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(RestorePreconditionError);
  });
});

describe('migration bridge, one at a time per source backup (#248)', () => {
  let prisma: Awaited<ReturnType<typeof setupTestDb>>;

  beforeEach(async () => {
    prisma = await setupTestDb();
    vi.spyOn(restorePipeline, 'assertPgToolchainCompatible').mockResolvedValue(undefined);
    vi.spyOn(migrationBridge, 'classifySchemaCompatibility').mockResolvedValue({
      classification: 'OLDER',
      currentSchemaMigrationName: 'current',
      pendingMigrations: ['next'],
    } as Awaited<ReturnType<typeof migrationBridge.classifySchemaCompatibility>>); // only the fields the route reads
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function source() {
    return prisma.backupRecord.create({
      data: {
        filename: `bridge-${Math.random()}.lukebak`,
        scope: 'DB',
        trigger: 'MANUAL',
        status: 'COMPLETED',
        ivHex: '00',
        authTagHex: '00',
        wrappedDekHex: '00',
        schemaMigrationName: 'older',
      },
    });
  }

  async function bridge(id: string) {
    const caller = await createCallerAs('admin');
    return caller.maintenance.backup.runMigrationBridge({ id, acknowledgeMigrationBridge: true });
  }

  it('refuses a second bridge of the same backup until the first job ends, its failure included', async () => {
    let end!: () => void;
    const job = vi.spyOn(migrationBridge, 'runMigrationBridgeJob').mockImplementationOnce(
      () => new Promise<void>(resolve => (end = resolve))
    );
    const backup = await source();
    const other = await source();

    await bridge(backup.id);
    await expect(bridge(backup.id)).rejects.toMatchObject({ code: 'CONFLICT' });
    // Another backup's bridge has its own temporary database: it runs.
    job.mockResolvedValueOnce(undefined);
    await expect(bridge(other.id)).resolves.toMatchObject({ id: expect.any(String) });

    end();
    await vi.waitFor(async () => {
      job.mockResolvedValueOnce(undefined);
      await expect(bridge(backup.id)).resolves.toMatchObject({ id: expect.any(String) });
    });
  });
});
