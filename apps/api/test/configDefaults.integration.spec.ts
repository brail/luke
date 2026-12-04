/**
 * One declaration of what a key falls back to when AppConfig has no row for it.
 *
 * The drift this closed — and why the defaults are not spelled at the call site — is recorded on
 * `APP_CONFIG_DEFAULTS` in `packages/core/src/schemas/config.ts`. What is pinned here is the
 * user-visible half: with no rows stored, the settings page reports exactly the declared defaults,
 * which is also exactly what the provider uses, because it reads the same declaration.
 */

import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { APP_CONFIG_DEFAULTS, parseConfigValue } from '@luke/core';
import { getNavDbConfig, NavConfigIncompleteError } from '@luke/nav';

import { getConfig, InvalidStoredConfigError } from '../src/lib/configManager';
import { getSmtpConfig } from '../src/lib/mailer';
import { resolveAlertThresholds } from '../src/services/phaseAlert.service';
import { getStorageProvider, loadS3Provider, resetStorageProvider } from '../src/storage';

import { setupTestDb, createCallerAs } from './helpers';
import { seedLocalStorageConfig } from './helpers/storageTestHelper';

describe('AppConfig defaults', () => {
  let testPrisma: Awaited<ReturnType<typeof setupTestDb>>;

  beforeEach(async () => {
    testPrisma = await setupTestDb();
    // The unconfigured install: this is the state in which the copies disagreed. With rows
    // present they all read the same stored value and the divergence stays invisible.
    await testPrisma.appConfig.deleteMany({ where: { key: { startsWith: 'storage.' } } });
  });

  it('reports the declared defaults when nothing is stored', async () => {
    const caller = await createCallerAs('admin');
    const config = await caller.storage.getConfig();

    expect(config.type).toBe('local');
    expect(config.local.maxFileSizeMB).toBe(50);
    expect(config.local.enableProxy).toBe(true);

    expect(config.s3.endpoint).toBe(APP_CONFIG_DEFAULTS['storage.s3.endpoint']);
    expect(config.s3.port).toBe(Number(APP_CONFIG_DEFAULTS['storage.s3.port']));
    expect(config.s3.useSSL).toBe(false);
    expect(config.s3.region).toBe(APP_CONFIG_DEFAULTS['storage.s3.region']);
    expect(config.s3.presignedPutTtl).toBe(3600);
    expect(config.s3.presignedGetTtl).toBe(3600);
  });

  it('offers no credential the database does not hold', async () => {
    // The provider has a dev fallback for these two; the settings form must not. Handing an admin
    // `s3admin`/`s3adminpwd` in a form field invites them to save it as though it were configured,
    // which is why the credentials are deliberately absent from `APP_CONFIG_DEFAULTS`.
    const caller = await createCallerAs('admin');
    const config = await caller.storage.getConfig();

    expect(config.s3.accessKey).toBe('');
    expect(config.s3.hasSecretKey).toBe(false);
  });

  it('prefers the stored value over the default', async () => {
    const caller = await createCallerAs('admin');
    await caller.config.set({
      key: 'storage.s3.endpoint',
      value: 'minio.internal',
      encrypt: false,
    });

    expect((await caller.storage.getConfig()).s3.endpoint).toBe('minio.internal');
  });

  it('falls back rather than throwing when a stored value no longer validates', async () => {
    // A malformed row is a bad edit, not a reason to take the storage layer down. The value is
    // written straight to the table because `saveConfig` would now refuse it.
    await testPrisma.appConfig.create({
      data: { key: 'storage.s3.port', value: 'not-a-port', isEncrypted: false },
    });

    const caller = await createCallerAs('admin');
    expect((await caller.storage.getConfig()).s3.port).toBe(
      Number(APP_CONFIG_DEFAULTS['storage.s3.port']),
    );
  });

  describe('missing S3 credentials', () => {
    it('refuses to build the provider instead of substituting a known one', async () => {
      // `loadS3Provider` used to fall back to `s3admin`/`s3adminpwd` unconditionally, production
      // included. Seeded installs have both rows, so the fallback only ever fired when S3 was
      // selected and its credentials were gone — connecting with a guessable credential rather
      // than saying so. `getSmtpConfig` refuses an incomplete SMTP config; this now matches.
      await testPrisma.appConfig.deleteMany({
        where: { key: { in: ['storage.s3.accessKey', 'storage.s3.secretKey'] } },
      });

      await expect(loadS3Provider(testPrisma)).rejects.toThrow(/Credenziali S3 non configurate/);
    });
  });

  describe('an invalid stored storage.type', () => {
    // 2.1.6 installs store `minio`, which v3 no longer knows. Falling back to the `local` default
    // put every upload and derivative on the API's own disk while the real store's files looked
    // missing (rc.1). Unlike the settings-page reads above, resolving the provider fails closed.
    let basePath: string;

    beforeEach(async () => {
      basePath = await mkdtemp(join(tmpdir(), 'luke-storage-type-'));
      await seedLocalStorageConfig(testPrisma, basePath);
      // Written straight to the table: `saveConfig` refuses a value outside the registry.
      await testPrisma.appConfig.update({ where: { key: 'storage.type' }, data: { value: 'minio' } });
      resetStorageProvider();
    });

    afterEach(async () => {
      resetStorageProvider();
      await rm(basePath, { recursive: true, force: true });
    });

    it('refuses to resolve a provider instead of falling back to local', async () => {
      // Names the key and what it accepts, never the stored value.
      await expect(getStorageProvider(testPrisma)).rejects.toThrow(/storage\.type.*local, s3/);
      await expect(getStorageProvider(testPrisma)).rejects.not.toThrow(/minio/);
    });

    it('resolves once the row is valid again, without a restart', async () => {
      await expect(getStorageProvider(testPrisma)).rejects.toThrow();

      await testPrisma.appConfig.update({ where: { key: 'storage.type' }, data: { value: 'local' } });

      await expect(getStorageProvider(testPrisma)).resolves.toBeDefined();
    });
  });

  describe('backup schedule', () => {
    it('reports the declared defaults when nothing is stored', async () => {
      const caller = await createCallerAs('admin');
      expect(await caller.maintenance.backup.getScheduleConfig()).toEqual({
        enabled: false, dailyTime: '03:00', scope: 'DB', retentionDays: 30, retentionMinCount: 3, notifyOnFailure: true,
      });
    });

    it('falls back to the default for a stored time the registry refuses, not for a stored scope', async () => {
      // Written straight to the table: `saveConfig` refuses a value outside the registry. A scope
      // falling back to `DB` would silently drop the files from every scheduled backup.
      await testPrisma.appConfig.createMany({ data: [
        { key: 'backup.schedule.dailyTime', value: '25:00', isEncrypted: false },
        { key: 'backup.schedule.scope', value: 'EVERYTHING', isEncrypted: false },
      ] });
      const caller = await createCallerAs('admin');
      expect(await caller.maintenance.backup.getScheduleConfig()).toMatchObject({
        dailyTime: '03:00', scope: null,
      });
    });
  });

  describe('ports', () => {
    // Only an unset port takes the default: a stored one that fails its schema is refused, as a
    // credential that is missing still is — never quietly replaced.
    const SMTP_ROWS = { 'smtp.host': 'smtp.test', 'smtp.user': 'u', 'smtp.pass': 'p', 'smtp.from': 'luke@test' };
    const NAV_ROWS = {
      'integrations.nav.host': 'nav.test',
      'integrations.nav.database': 'NAV',
      'integrations.nav.user': 'u',
      'integrations.nav.password': 'p',
      'integrations.nav.company': 'C',
    };
    const store = (rows: Record<string, string>) =>
      testPrisma.appConfig.createMany({
        data: Object.entries(rows).map(([key, value]) => ({ key, value, isEncrypted: false })),
      });

    beforeEach(async () => {
      await testPrisma.appConfig.deleteMany({
        where: { OR: [{ key: { startsWith: 'smtp.' } }, { key: { startsWith: 'integrations.nav.' } }] },
      });
    });

    it.each([
      ['unset', {}, Number(APP_CONFIG_DEFAULTS['smtp.port'])],
      ['stored', { 'smtp.port': '25' }, 25],
    ])('SMTP reads the %s port', async (_case, port, expected) => {
      await store({ ...SMTP_ROWS, ...port });
      expect((await getSmtpConfig(testPrisma)).port).toBe(expected);
    });

    it('SMTP refuses a stored port that fails its schema, and a missing credential', async () => {
      await store({ ...SMTP_ROWS, 'smtp.port': 'not-a-port' });
      // PRECONDITION_FAILED keeps the text in production and lets the digest skip a tick.
      await expect(getSmtpConfig(testPrisma)).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        cause: expect.any(InvalidStoredConfigError),
      });

      await testPrisma.appConfig.deleteMany({ where: { key: { in: ['smtp.port', 'smtp.user'] } } });
      await expect(getSmtpConfig(testPrisma)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    });

    it.each([
      ['unset', {}, Number(APP_CONFIG_DEFAULTS['integrations.nav.port'])],
      ['stored', { 'integrations.nav.port': '14330' }, 14330],
    ])('NAV reads the %s port', async (_case, port, expected) => {
      await store({ ...NAV_ROWS, ...port });
      expect((await getNavDbConfig(testPrisma, getConfig)).port).toBe(expected);
    });

    it.each([
      ['unset', {}, true],
      ['stored', { 'integrations.nav.readOnly': 'false' }, false],
    ])('NAV reads the %s readOnly', async (_case, readOnly, expected) => {
      await store({ ...NAV_ROWS, ...readOnly });
      expect((await getNavDbConfig(testPrisma, getConfig)).readOnly).toBe(expected);
    });

    it('NAV refuses a stored readOnly that fails its schema, naming the key, instead of reading it as true', async () => {
      await store({ ...NAV_ROWS, 'integrations.nav.readOnly': 'FALSE' });
      await expect(getNavDbConfig(testPrisma, getConfig)).rejects.toMatchObject({
        name: 'NavConfigIncompleteError',
        invalidKey: 'integrations.nav.readOnly',
      });
    });

    it('NAV refuses a stored port that fails its schema, naming the key, and a missing value', async () => {
      await store({ ...NAV_ROWS, 'integrations.nav.port': 'not-a-port' });
      const refusal = getNavDbConfig(testPrisma, getConfig);
      await expect(refusal).rejects.toMatchObject({ name: 'NavConfigIncompleteError', invalidKey: 'integrations.nav.port' });

      await testPrisma.appConfig.deleteMany({ where: { key: { in: ['integrations.nav.port', 'integrations.nav.company'] } } });
      await expect(getNavDbConfig(testPrisma, getConfig)).rejects.toBeInstanceOf(NavConfigIncompleteError);
    });
  });

  it('reads the built-in criticality bands while none are configured', async () => {
    await testPrisma.appConfig.deleteMany({ where: { key: 'collectionControl.alertThresholds' } });
    expect(await resolveAlertThresholds(testPrisma)).toEqual(
      parseConfigValue('collectionControl.alertThresholds', APP_CONFIG_DEFAULTS['collectionControl.alertThresholds']),
    );
  });
});
