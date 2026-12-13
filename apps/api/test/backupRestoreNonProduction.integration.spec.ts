/**
 * A restore on a non-production instance never writes production's outbound settings, the audit row
 * survives a restoring administrator the restored data lacks, and a restored sign-in configuration
 * that keeps the administrators out is reported (#200).
 *
 * The procedure is driven with spies, as `backupRestorePreflight` does (the real restore would
 * replace the worker database). The neutralization itself runs for real, with `pg_dump` and
 * `pg_restore`, on scratch databases created by this file.
 */

import { randomBytes } from 'crypto';
import { access, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppConfigRegistry, BACKUP_RESTORE_CONFIRM_PHRASE, type MaintenanceModeState } from '@luke/core';
import { createPrismaClient, type PrismaClient } from '@luke/db';

import * as dumpPipeline from '../src/lib/backup/dumpPipeline';
import { getLatestMigrationName } from '../src/lib/backup/dumpPipeline';
import * as nonProductionRestore from '../src/lib/backup/nonProductionRestore';
import {
  INSTANCE_CONFIG_KEYS,
  INSTANCE_CONFIG_PREFIXES,
  neutralizeStagedRestore,
  OUTBOUND_CONFIG_PREFIXES,
  RESTORE_STAGING_DATABASE,
} from '../src/lib/backup/nonProductionRestore';
import { runPgBinary, type PgConnectionParts } from '../src/lib/backup/pgConnection';
import * as restorePipeline from '../src/lib/backup/restorePipeline';
import { restoreDatabaseFromFile } from '../src/lib/backup/restorePipeline';
import { getConfig, saveConfig } from '../src/lib/configManager';
import { setInstanceRole } from '../src/lib/instanceRole';
import * as maintenanceMode from '../src/lib/maintenanceMode';
import * as notifications from '../src/lib/notifications';
import { appRouter } from '../src/routers';
import * as authConfigService from '../src/services/authConfig.service';

import { createSilentLogger, createTestContext, createTestUser, setupTestDb } from './helpers';
import { ensureTestSchema, getTestPrismaClient } from './helpers/database';
import { partsFrom, pgToolchainSkew, TEST_DATABASE_URL } from './helpers/pgTools';
import { RESTORE_TAIL } from './helpers/restoreTail';

const STAGED = { workDir: '/nonexistent', dumpPath: '/nonexistent/db.dump', stagedFiles: [] };
const REPORT = { removedKeys: ['smtp.host'], copiedKeys: ['storage.type'], clearedTables: [] };

describe('backup.restore on each instance role (#200)', () => {
  let prisma: PrismaClient;
  let backupId: string;
  let admin: Awaited<ReturnType<typeof createTestUser>>;
  let apply: ReturnType<typeof vi.spyOn>;
  let neutralize: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    prisma = await setupTestDb();
    const record = await prisma.backupRecord.create({
      data: {
        filename: 'role-test.lukebak', scope: 'DB', trigger: 'MANUAL', status: 'COMPLETED',
        ivHex: '00', authTagHex: '00', wrappedDekHex: '00',
        schemaMigrationName: await getLatestMigrationName(prisma),
      },
    });
    backupId = record.id;
    admin = await createTestUser('admin');
    await prisma.appConfig.upsert({
      where: { key: 'auth.strategy' }, update: { value: 'local-first', isEncrypted: false },
      create: { key: 'auth.strategy', value: 'local-first' },
    });

    vi.spyOn(restorePipeline, 'assertPgToolchainCompatible').mockResolvedValue(undefined);
    vi.spyOn(restorePipeline, 'stageBackupArchive').mockResolvedValue(STAGED);
    vi.spyOn(restorePipeline, 'discardStagedRestore').mockResolvedValue(undefined);
    vi.spyOn(maintenanceMode, 'writeMaintenanceState').mockImplementation(async (_prisma, next) => next);
    vi.spyOn(maintenanceMode, 'forceLogoutNonAdmins').mockResolvedValue(undefined);
    vi.spyOn(dumpPipeline, 'runBackupJob').mockImplementation(async ({ backupId: id }) => {
      await prisma.backupRecord.update({ where: { id }, data: { status: 'COMPLETED' } });
    });
    apply = vi.spyOn(restorePipeline, 'applyStagedRestore').mockResolvedValue(RESTORE_TAIL);
    neutralize = vi.spyOn(nonProductionRestore, 'neutralizeStagedRestore')
      .mockImplementation(async ({ staged }) => ({ staged: { ...staged, dumpPath: '/nonexistent/neutralized.dump' }, neutralized: REPORT }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setInstanceRole('production');
  });

  const restore = () => appRouter.createCaller(createTestContext(admin.session)).maintenance.backup.restore({
    id: backupId, preserveAuditLog: true, restoreFiles: false, confirmPhrase: BACKUP_RESTORE_CONFIRM_PHRASE,
  });
  const restoreAuditRow = (result: 'SUCCESS' | 'FAILURE') =>
    prisma.auditLog.findFirstOrThrow({ where: { action: 'BACKUP_RESTORE', targetId: backupId, result } });

  it('production restores the backup as it is', async () => {
    const result = await restore();

    expect(neutralize).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ staged: STAGED }));
    expect(result).toMatchObject({ success: true, authWarnings: [] });
    expect(result.neutralized).toBeUndefined();
  });

  it('non-production restores the neutralized copy and reports it', async () => {
    setInstanceRole('non-production');

    const result = await restore();

    expect(neutralize).toHaveBeenCalledWith(expect.objectContaining({
      staged: STAGED, maintenance: expect.objectContaining({ status: 'ACTIVE' }),
    }));
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({
      staged: expect.objectContaining({ dumpPath: '/nonexistent/neutralized.dump' }),
    }));
    expect(result.neutralized).toEqual(REPORT);
  });

  it('a failed neutralization stops before the safety snapshot and the live restore', async () => {
    setInstanceRole('non-production');
    neutralize.mockRejectedValue(new Error('createdb: permission denied'));

    await expect(restore()).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Restore annullato prima di toccare il database (verifica il privilegio CREATEDB e lo spazio su disco): il dettaglio è nel log del server',
    });
    expect(await prisma.backupRecord.count({ where: { trigger: 'PRE_RESTORE_SAFETY' } })).toBe(0);
    expect(apply).not.toHaveBeenCalled();
    expect((await restoreAuditRow('FAILURE')).metadata).toMatchObject({ errorCode: 'INTERNAL_SERVER_ERROR' });
  });

  describe('a restoring administrator the restored data lacks', () => {
    const restoredWithoutActor = async () => {
      await prisma.user.delete({ where: { id: admin.session.user.id } });
      return RESTORE_TAIL;
    };

    it('is recorded by username on a completed restore', async () => {
      apply.mockImplementation(restoredWithoutActor);

      await expect(restore()).resolves.toMatchObject({ success: true });
      const row = await restoreAuditRow('SUCCESS');
      expect(row.actorId).toBeNull();
      expect(row.metadata).toMatchObject({ username: admin.session.user.username });
    });

    it('and on a failed one', async () => {
      apply.mockImplementation(async () => {
        await restoredWithoutActor();
        throw new Error('pg_restore failed');
      });

      await expect(restore()).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
      const row = await restoreAuditRow('FAILURE');
      expect(row.actorId).toBeNull();
      expect(row.metadata).toMatchObject({ username: admin.session.user.username });
    });

    it('a present one stays the actor, with no username', async () => {
      await restore();
      const row = await restoreAuditRow('SUCCESS');
      expect(row.actorId).toBe(admin.session.user.id);
      expect(row.metadata).not.toHaveProperty('username');
    });
  });

  it("a backup whose storage settings differ is reported, and the administrators told (#311)", async () => {
    apply.mockResolvedValue({ ...RESTORE_TAIL, storageKeysDiffering: ['storage.local.basePath'] });

    const result = await restore();

    expect(result.storageWarning).toContain('storage.local.basePath');
    const notices = await prisma.notification.findMany({ where: { title: 'Storage da verificare dopo il ripristino' } });
    expect(notices.map(n => n.userId)).toContain(admin.session.user.id);
  });

  it('a backup with the same storage settings reports nothing', async () => {
    expect((await restore()).storageWarning).toBeNull();
  });

  describe('the restored sign-in configuration', () => {
    const restoredAuth = (rows: Record<string, string | null>) => apply.mockImplementation(async () => {
      for (const [key, value] of Object.entries(rows)) {
        if (value === null) await prisma.appConfig.deleteMany({ where: { key } });
        else await prisma.appConfig.upsert({ where: { key }, update: { value, isEncrypted: false }, create: { key, value } });
      }
      return RESTORE_TAIL;
    });
    const restoreNotices = () => prisma.notification.findMany({ where: { title: 'Accesso da verificare dopo il ripristino' } });
    const LDAP_OFF = expect.stringContaining('LDAP è disattivato');
    const NO_LOCAL_ADMIN = expect.stringContaining('Nessun amministratore attivo e approvato');
    const UNREADABLE = expect.stringContaining('non è leggibile');

    it('ldap-only with LDAP off is reported and the administrators told', async () => {
      restoredAuth({ 'auth.strategy': 'ldap-only', 'auth.ldap.enabled': 'false' });

      const result = await restore();

      expect(result.authWarnings).toEqual([LDAP_OFF]);
      const notices = await restoreNotices();
      expect(notices.map(n => n.userId)).toContain(admin.session.user.id);
      expect(notices[0]!.message).toContain('LDAP è disattivato');
    });

    it('ldap-only with LDAP on and no break-glass administrator', async () => {
      restoredAuth({ 'auth.strategy': 'ldap-only', 'auth.ldap.enabled': 'true' });
      await prisma.localCredential.deleteMany({});

      expect((await restore()).authWarnings).toEqual([NO_LOCAL_ADMIN]);
      expect(await restoreNotices()).not.toEqual([]);
    });

    it('local-only with no administrator who has a local password', async () => {
      restoredAuth({ 'auth.strategy': 'local-only' });
      await prisma.localCredential.deleteMany({});

      expect((await restore()).authWarnings).toEqual([NO_LOCAL_ADMIN]);
    });

    it('ldap-first with LDAP off (as a non-production restore leaves it) and no local administrator', async () => {
      restoredAuth({ 'auth.strategy': 'ldap-first', 'auth.ldap.enabled': null });
      await prisma.localCredential.deleteMany({});

      expect((await restore()).authWarnings).toEqual([NO_LOCAL_ADMIN]);
    });

    it.each([
      ['absent', null],
      ['invalid', 'sometimes'],
    ])('a strategy %s is reported, never thrown', async (_case, value) => {
      restoredAuth({ 'auth.strategy': value });

      expect(await restore()).toMatchObject({ success: true, authWarnings: [UNREADABLE] });
    });

    it('a strategy encrypted under another master key is reported, never thrown', async () => {
      apply.mockImplementation(async () => {
        await prisma.appConfig.update({ where: { key: 'auth.strategy' }, data: { value: 'not-a-ciphertext', isEncrypted: true } });
        return RESTORE_TAIL;
      });

      expect(await restore()).toMatchObject({ success: true, authWarnings: [UNREADABLE] });
    });

    it('a check that cannot run says so, and the restore stands', async () => {
      vi.spyOn(authConfigService, 'signInProblemsAfterRestore').mockRejectedValue(new Error('connection reset'));

      expect(await restore()).toMatchObject({
        success: true, authWarnings: [expect.stringContaining('Non è stato possibile controllare')],
      });
    });

    it('a failed notice never fails a completed restore', async () => {
      restoredAuth({ 'auth.strategy': 'ldap-only', 'auth.ldap.enabled': 'false' });
      vi.spyOn(notifications, 'notifyAdmins').mockRejectedValue(new Error('insert failed'));

      await expect(restore()).resolves.toMatchObject({ success: true, authWarnings: [LDAP_OFF] });
    });

    it('a consistent one reports nothing', async () => {
      restoredAuth({ 'auth.strategy': 'ldap-only', 'auth.ldap.enabled': 'true' });

      expect((await restore()).authWarnings).toEqual([]);
      expect(await restoreNotices()).toEqual([]);
    });
  });
});

const skew = pgToolchainSkew('backupRestoreNonProduction');

const OWNER_TAG_KEY = 'integrations.google.ownerTag';
const PROD_OWNER_TAG = '11111111-1111-4111-8111-111111111111';
const RC_OWNER_TAG = '22222222-2222-4222-8222-222222222222';

describe.skipIf(!TEST_DATABASE_URL || skew !== null)('neutralizeStagedRestore, with real pg tools', () => {
  const suffix = randomBytes(6).toString('hex');
  const sourceName = `luke_test_np_source_${suffix}`;
  const targetName = `luke_test_np_target_${suffix}`;
  const MAINTENANCE: MaintenanceModeState = {
    status: 'ACTIVE', scheduledAt: null, activatedAt: new Date().toISOString(), message: 'Ripristino database in corso',
    forceLogout: true, warningLeadMinutes: [], warningsSent: [], activatedByUserId: null, notifyByEmail: false,
  };
  let server: PgConnectionParts;
  let live: PrismaClient;
  let source: PrismaClient;
  let workDir: string;
  let dumpPath: string;

  const urlOf = (database: string) =>
    `postgresql://${encodeURIComponent(server.user)}:${encodeURIComponent(server.password)}@${server.host}:${server.port}/${database}`;
  const createdb = (name: string) =>
    runPgBinary('createdb', ['--host', server.host, '--port', server.port, '--username', server.user, name], server.password);
  const dropdb = (name: string) =>
    runPgBinary('dropdb', ['--if-exists', '--host', server.host, '--port', server.port, '--username', server.user, name], server.password)
      .catch(() => { /* best-effort */ });
  async function databaseExists(name: string): Promise<boolean> {
    const client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    try {
      return (await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount === 1;
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    live = getTestPrismaClient();
    await ensureTestSchema(live);
    server = partsFrom(TEST_DATABASE_URL!);
    workDir = await mkdtemp(join(tmpdir(), 'luke-np-restore-'));
    dumpPath = join(workDir, 'db.dump');

    // A "production" database: the real schema, production's settings and a Google binding.
    const schemaPath = join(workDir, 'schema.dump');
    await runPgBinary('pg_dump', [
      '--schema-only', '--format=custom', '--no-owner', '--no-privileges',
      '--host', server.host, '--port', server.port, '--username', server.user,
      '--dbname', server.database, '--file', schemaPath,
    ], server.password);
    await createdb(sourceName);
    await restoreDatabaseFromFile(schemaPath, { db: { ...server, database: sourceName }, clean: false });
    source = createPrismaClient({ connectionString: urlOf(sourceName) });
    await source.appConfig.createMany({
      data: [
        { key: 'smtp.host', value: 'mail.prod.invalid' },
        { key: 'integrations.nav.host', value: 'nav.prod.invalid' },
        { key: 'integrations.google.domain', value: 'prod.invalid' },
        { key: 'integrations.google.ownerTag', value: PROD_OWNER_TAG },
        { key: 'integrations.github.repo', value: 'prod/feedback' },
        { key: 'auth.ldap.enabled', value: 'true' },
        { key: 'auth.ldap.url', value: 'ldap://ldap.prod.invalid' },
        { key: 'auth.strategy', value: 'ldap-only' },
        { key: 'auth.nextAuthSecret', value: 'production-ciphertext', isEncrypted: true },
        { key: 'storage.type', value: 's3' },
        { key: 'storage.s3.endpoint', value: 'https://s3.prod.invalid' },
        { key: 'app.baseUrl', value: 'https://luke.prod.invalid' },
        { key: 'backup.retentionDays', value: '45' },
      ],
    });
    const brand = await source.brand.create({ data: { code: 'NP', name: 'Brand', isActive: true } });
    const season = await source.season.create({ data: { code: 'NP', name: 'Season', year: 2036, isActive: true } });
    const calendar = await source.seasonCalendar.create({ data: { brandId: brand.id, seasonId: season.id } });
    const fn = await source.companyFunction.create({ data: { slug: 'np', name: 'Function' } });
    await source.googleCalendarBinding.create({
      data: { seasonCalendarId: calendar.id, companyFunctionId: fn.id, googleCalendarId: 'prod@group.calendar.google.com' },
    });
    const group = await source.planningGroup.create({ data: { calendarId: calendar.id, name: 'Group' } });
    const event = await source.calendarEvent.create({
      data: { calendarId: calendar.id, planningGroupId: group.id, title: 'Event', startAt: new Date('2036-01-15T00:00:00Z') },
    });
    await source.googleEventMapping.create({
      data: {
        eventId: event.id, companyFunctionId: fn.id, googleEventId: 'prod-event', googleCalendarId: 'prod@group.calendar.google.com',
        contentHash: 'hash', lastSyncedAt: new Date(),
      },
    });
    await runPgBinary('pg_dump', [
      '--format=custom', '--no-owner', '--no-privileges',
      '--host', server.host, '--port', server.port, '--username', server.user,
      '--dbname', sourceName, '--file', dumpPath,
    ], server.password);
  }, 180_000);

  beforeEach(async () => {
    // This instance's own settings: storage, base URL and Google owner tag, no NextAuth secret.
    await live.appConfig.deleteMany({
      where: { OR: [{ key: { startsWith: 'storage.' } }, { key: { in: ['app.baseUrl', 'auth.nextAuthSecret', OWNER_TAG_KEY] } }] },
    });
    await saveConfig(live, 'storage.type', 'local', false);
    await saveConfig(live, 'storage.s3.secretKey', 'rc-own-secret', true);
    await saveConfig(live, 'app.baseUrl', 'https://rc.invalid', false);
    // Its only writer mints a random one (`ensureGoogleOwnerTag`); the spec needs a known value.
    await live.appConfig.create({ data: { key: OWNER_TAG_KEY, value: RC_OWNER_TAG } });
  });

  afterAll(async () => {
    await source?.$disconnect();
    await Promise.all([dropdb(sourceName), dropdb(targetName), dropdb(RESTORE_STAGING_DATABASE)]);
    await rm(workDir, { recursive: true, force: true }).catch(() => { /* best-effort */ });
  });

  const neutralizeNow = (path = dumpPath) => neutralizeStagedRestore({
    prisma: live, staged: { workDir, dumpPath: path, stagedFiles: [] }, maintenance: MAINTENANCE, logger: createSilentLogger(),
  });

  /** Restores `dump` into a fresh target database, as the live restore would, and opens it. */
  async function restoredFrom(dump: string): Promise<PrismaClient> {
    await dropdb(targetName);
    await createdb(targetName);
    await restoreDatabaseFromFile(dump, { db: { ...server, database: targetName }, clean: false });
    return createPrismaClient({ connectionString: urlOf(targetName) });
  }

  it('removes production outbound settings and Google ids, keeps the instance\'s own, and drops staging', async () => {
    const { staged, neutralized } = await neutralizeNow();
    const target = await restoredFrom(staged.dumpPath);
    try {
      const rows = new Map((await target.appConfig.findMany()).map(r => [r.key, r]));

      for (const key of ['smtp.host', 'integrations.nav.host', 'integrations.google.domain', 'integrations.github.repo', 'auth.ldap.enabled', 'auth.ldap.url']) {
        expect(rows.has(key), key).toBe(false);
      }
      expect(rows.get('storage.type')?.value).toBe('local');
      expect(rows.has('storage.s3.endpoint')).toBe(false);
      expect(await getConfig(target, 'storage.s3.secretKey')).toBe('rc-own-secret');
      expect(rows.get('app.baseUrl')?.value).toBe('https://rc.invalid');
      // G14: the RC writes to Google under its own tag, never production's.
      expect(rows.get(OWNER_TAG_KEY)?.value).toBe(RC_OWNER_TAG);
      expect(rows.has('auth.nextAuthSecret')).toBe(false);
      expect(rows.get('auth.strategy')).toMatchObject({ value: 'local-only', isEncrypted: false });
      expect(JSON.parse(rows.get('maintenance.mode.state')!.value)).toMatchObject({ status: 'ACTIVE' });
      expect(rows.get('backup.retentionDays')?.value).toBe('45');
      expect(await target.googleCalendarBinding.count()).toBe(0);
      expect(await target.googleEventMapping.count()).toBe(0);
      expect(await target.calendarEvent.count()).toBe(1);
      expect(await target.brand.count()).toBe(1);

      expect(neutralized.removedKeys).toEqual(expect.arrayContaining(['smtp.host', 'auth.ldap.url']));
      expect(neutralized.copiedKeys).toEqual(['app.baseUrl', OWNER_TAG_KEY, 'storage.s3.secretKey', 'storage.type']);
      expect(neutralized.clearedTables).toEqual(['google_event_mappings', 'google_calendar_bindings']);
      expect(await databaseExists(RESTORE_STAGING_DATABASE)).toBe(false);
    } finally {
      await target.$disconnect();
    }
  }, 120_000);

  it('an instance without an owner tag of its own gets none, not production\'s', async () => {
    await live.appConfig.deleteMany({ where: { key: OWNER_TAG_KEY } });
    const { staged } = await neutralizeNow();
    const target = await restoredFrom(staged.dumpPath);
    try {
      expect(await target.appConfig.findUnique({ where: { key: OWNER_TAG_KEY } })).toBeNull();
    } finally {
      await target.$disconnect();
    }
  }, 120_000);

  it('a dump it cannot restore throws, leaving no staging database and no neutralized dump', async () => {
    const garbage = join(workDir, 'garbage.dump');
    await writeFile(garbage, 'not a dump');
    await rm(join(workDir, 'neutralized.dump'), { force: true });

    await expect(neutralizeNow(garbage)).rejects.toThrow();
    expect(await databaseExists(RESTORE_STAGING_DATABASE)).toBe(false);
    await expect(access(join(workDir, 'neutralized.dump'))).rejects.toThrow();
  }, 60_000);

  it('drops a staging database a crashed run left behind', async () => {
    await createdb(RESTORE_STAGING_DATABASE);

    await expect(neutralizeNow()).resolves.toMatchObject({ neutralized: expect.any(Object) });
    expect(await databaseExists(RESTORE_STAGING_DATABASE)).toBe(false);
  }, 120_000);
});

/**
 * Restored as the backup holds them on a non-production instance: none reaches outside systems. A key
 * missing from every list fails the test below until someone decides where it belongs.
 */
const RESTORED_AS_IS = [
  'app.name', 'app.environment', 'app.locale', 'app.defaultTimezone', 'app.sections.disabled', 'app.context.defaults',
  'auth.strategy', 'auth.requireEmailVerification', 'rbac.sectionAccessDefaults',
  'security.password.minLength', 'security.password.requireUppercase', 'security.password.requireLowercase',
  'security.password.requireDigit', 'security.password.requireSpecialChar', 'security.tokenVersionCacheTTL',
  'security.session.maxAge', 'security.session.updateAge', 'rateLimit', 'rateLimit.global',
  'collectionControl.alertThresholds', 'editLock.ttlMs',
  'backup.schedule.enabled', 'backup.schedule.dailyTime', 'backup.schedule.scope', 'backup.retentionDays',
  'backup.retentionMinCount', 'backup.target.bucket', 'backup.notifyOnFailure',
  'auditLog.retentionDays', 'auditLog.criticalRetentionDays', 'notification.retentionDays',
  'notification.dedupRetentionDays', 'maintenance.mode.state',
];

describe('the neutralized key lists', () => {
  it('classify every registry key: removed, kept from the instance, or restored as is', () => {
    const classified = (key: string) =>
      [...OUTBOUND_CONFIG_PREFIXES, ...INSTANCE_CONFIG_PREFIXES].some(prefix => key.startsWith(prefix))
      || (INSTANCE_CONFIG_KEYS as readonly string[]).includes(key)
      || RESTORED_AS_IS.includes(key);
    expect(Object.keys(AppConfigRegistry).filter(key => !classified(key))).toEqual([]);
  });
});
