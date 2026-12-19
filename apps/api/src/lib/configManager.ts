/**
 * AppConfig manager for Luke API.
 * Handles encryption and decryption of sensitive values stored in the AppConfig
 * table using AES-256-GCM with a master key loaded from ~/.luke/secret.key.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

import { TRPCError } from '@trpc/server';

import {
  AppConfigRegistry,
  DEFAULT_PASSWORD_POLICY,
  type AppConfigKey,
  type AppConfigValue,
  type PasswordPolicy,
  parseConfigValue,
  validateConfigValue,
  APP_CONFIG_DEFAULTS,
  type AppConfigKeyWithDefault,
  type BackupScheduleSettings,
  type BackupScopeField,
  CRITICAL_CONFIG_KEYS,
  LDAP_STORED_FIELDS,
  LdapResilienceSchema,
  type LdapResilienceConfig,
  type LdapStoredField,
  type LdapStrategy,
  type RoleMapping,
  storesEncrypted,
} from '@luke/core';
import { getMasterKey, getRbacConfig, invalidateRbacCache } from '@luke/core/server';
import type { Prisma, PrismaClient } from '@luke/db';

import {
  countRecoveryCapable,
  loadAdminRecoveryOverrides,
} from '../services/sectionAccess.service';

import { logAudit, type AuditContext } from './auditLog';
import { toErrorMessage } from './error';
import { acquireLastAdminLock } from './lastAdminGuard';
import { assertTrustedCertificates } from './ldapTls';
import { rootLogger } from './logger';

const logger = rootLogger.child({ module: 'config' });

/**
 * Full LDAP configuration assembled from AppConfig keys.
 */
export interface LdapConfig {
  enabled: boolean;
  url: string;
  bindDN: string;
  bindPassword: string;
  searchBase: string;
  searchFilter: string;
  groupSearchBase: string;
  groupSearchFilter: string;
  roleMapping: RoleMapping;
  /** PEM certificates trusted over `ldaps://` besides the public CAs (#281); `''` for none. */
  trustedCertificates: string;
  /** `null` when no valid strategy is stored (`getAuthStrategy`). */
  strategy: LdapStrategy | null;
}

// Exported for reuse by other AES-256-GCM modules (e.g. apps/api/src/lib/backup/crypto.ts)
// that must stay on the same master-key crypto parameters.
export const ALGORITHM = 'aes-256-gcm';
export const IV_LENGTH = 16; // 128 bits
export const AUTH_TAG_LENGTH = 16; // 128 bits — explicit for the semgrep gcm-no-tag-length rule

/**
 * Encrypts a plaintext value using AES-256-GCM and the current master key.
 *
 * @param plaintext - Value to encrypt.
 * @returns Hex-encoded string in the format `iv:authTag:ciphertext`.
 */
export function encryptValue(plaintext: string): string {
  const masterKey = getMasterKey();
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, masterKey, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });

  let ciphertext = cipher.update(plaintext, 'utf8', 'hex');
  ciphertext += cipher.final('hex');

  const authTag = cipher.getAuthTag();

  // Format: iv:authTag:ciphertext (all in hex)
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${ciphertext}`;
}

/**
 * Decrypts a value that was encrypted by `encryptValue`.
 *
 * @param encrypted - Hex-encoded string in the format `iv:authTag:ciphertext`.
 * @returns Decrypted plaintext.
 * @throws {Error} If the format is invalid or decryption fails (e.g. wrong key or tampered data).
 */
export function decryptValue(encrypted: string): string {
  const masterKey = getMasterKey();
  const parts = encrypted.split(':');

  if (parts.length !== 3) {
    throw new Error(
      'Invalid encrypted format. Expected: iv:authTag:ciphertext'
    );
  }

  const [ivHex, authTagHex, ciphertext] = parts;

  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');

  const decipher = createDecipheriv(ALGORITHM, masterKey, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });
  decipher.setAuthTag(authTag);

  let plaintext = decipher.update(ciphertext, 'hex', 'utf8');
  plaintext += decipher.final('utf8');

  return plaintext;
}

/**
 * Keys read by `getRbacConfig`'s cache — any write here must invalidate it,
 * or the RBAC-aware last-admin guards (`lastAdminGuard.ts`,
 * `sectionAccess.ts`) can evaluate against a stale kill-switch/defaults value
 * for up to the cache TTL.
 */
const RBAC_CACHE_KEYS = /^(rbac\.|app\.sections\.disabled$)/;

/**
 * `app.sections.disabled` is the RBAC kill switch: it beats every other
 * access layer, including the admin `*:*` fallback (see
 * `effectiveSectionAccess`). A list that leaves no admin able to reach user
 * administration would lock everyone — admins included — out of the only
 * in-app place to undo it. Guarded here, the single chokepoint every write to
 * this key goes through (generic `config.set`/`config.update`, gated only by
 * `config:update` — no `*:*` check upstream).
 *
 * The guard asks that question directly, through the same recovery count the
 * other last-admin guards use, rather than looking for `'settings'` in the
 * list: disabling `settings.users` alone locks administration out too, and so
 * does disabling every `settings.*` child, since a parent is derived from its
 * children (ADR-025 (superseded by ADR-027)). A list that does not make things worse is accepted, so
 * a system with no recovery-capable admin (a fresh install) stays writable.
 *
 * The value is validated like any other key's; its critical `CONFIG_UPSERT` row, with the whole
 * list, is written in the same transaction; the RBAC cache is invalidated after the commit.
 *
 * @throws {TRPCError} `BAD_REQUEST` when the value fails its schema or would lock administration out.
 */
export async function saveSectionsDisabled(
  ctx: AuditContext & { prisma: PrismaClient },
  value: string,
  options: { source?: string; mustExist?: boolean } = {}
): Promise<boolean> {
  // A plaintext key (`PLAINTEXT_CONFIG_KEYS`): stored as it is, whatever a caller asks.
  const row = prepareConfigWrite({ key: 'app.sections.disabled', value });
  // Validated above; parsed again for the typed `Section[]`, without a cast.
  const disabled = parseConfigValue('app.sections.disabled', value);
  await ctx.prisma.$transaction(async tx => {
    // Lock before reading, like every other writer of the last-admin invariant; the AppConfig write
    // lock too, so `mustExist` still holds against a concurrent `deleteConfig` when this commits.
    await acquireLastAdminLock(tx);
    await acquireAppConfigWriteLock(tx);
    if (options.mustExist && !(await tx.appConfig.findUnique({ where: { key: 'app.sections.disabled' }, select: { key: true } }))) {
      throw configNotFoundError('app.sections.disabled');
    }
    const { sectionAccessDefaults, disabledSections: current } = await getRbacConfig(tx, {
      bypassCache: true,
    });
    // One read under the lock, both counts from it: the list before and after differ, the
    // administrators do not.
    const admins = await loadAdminRecoveryOverrides(tx);
    const before = countRecoveryCapable(admins, sectionAccessDefaults, current);
    const after = countRecoveryCapable(admins, sectionAccessDefaults, disabled);
    if (before > 0 && after === 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message:
          "Questa configurazione toglierebbe a tutti gli amministratori l'accesso alla gestione utenti — nessun modo di annullarla dall'app.",
      });
    }

    await tx.appConfig.upsert({
      where: { key: 'app.sections.disabled' },
      update: { value: row.value, isEncrypted: row.encrypt, updatedAt: new Date() },
      create: { key: 'app.sections.disabled', value: row.value, isEncrypted: row.encrypt },
    });
    // The whole list, in the transaction: the access history (#222) folds it.
    await logAudit(ctx, {
      action: 'CONFIG_UPSERT', targetType: 'Config', targetId: 'app.sections.disabled', result: 'SUCCESS',
      metadata: { key: 'app.sections.disabled', isEncrypted: row.encrypt, sectionsDisabled: disabled, source: options.source },
    }, { tx });
  });
  invalidateRbacCache();
  return row.encrypt;
}

/**
 * Upserts a configuration entry in the database.
 *
 * The key is a `BatchConfigKey` (a registry key without a dedicated writer, `DEDICATED_WRITERS`),
 * and the value is parsed by that key's registry schema before it is written: reads had a typed
 * variant (`getTypedConfig`) and writes had none, so the registry described what the application
 * expected to find rather than what it was allowed to store. A
 * caller outside the registry now fails `tsc`, and a value the schema rejects fails here instead
 * of at the first read in production.
 *
 * Validation runs on the plaintext, before `encryptValue`: no registry schema describes a
 * ciphertext, so validating after would test the hex blob against a rule written for the secret.
 *
 * @param prisma - Prisma client.
 * @param key - Configuration key declared in `AppConfigRegistry` and outside `DEDICATED_WRITERS`.
 * @param value - Value to store, as the string form the registry schema parses.
 * @param encrypt - When `true`, the value is encrypted with AES-256-GCM before storage; when
 *   omitted, the stored choice is kept (a new key is plaintext). A key in `SECRET_CONFIG_KEYS` is
 *   encrypted, and one in `PLAINTEXT_CONFIG_KEYS` stored in plaintext, whatever this says
 *   (`storesEncrypted`).
 * @param options.mustExist - Refuse with `NOT_FOUND`, under the write lock, when the key is not stored.
 * @returns Whether the value was stored encrypted.
 * @throws {TRPCError} `BAD_REQUEST` when the value fails its registry schema; `NOT_FOUND` as above.
 *
 * @example
 * // Store plaintext value
 * await saveConfig(prisma, "app.name", "Luke", false);
 *
 * @example
 * // Store encrypted value
 * await saveConfig(prisma, "auth.ldap.bindPassword", "secret123", true);
 */

export async function saveConfig(
  prisma: PrismaClient,
  key: BatchConfigKey,
  value: string,
  encrypt?: boolean,
  options: { mustExist?: boolean } = {}
): Promise<boolean> {
  const [isEncrypted] = await saveConfigs(prisma, [{ key, value, encrypt, mustExist: options.mustExist }]);
  // One value write in, one decision out.
  return isEncrypted!;
}

/**
 * Keys with a dedicated writer that runs a guard of its own, mapped to it: the kill switch (its
 * last-admin guard and audit row, in one transaction), the role section defaults (ADR-043 and the
 * recovery guard of `sectionAccess.setRoleDefaults`), the sign-in strategy and LDAP switch (the
 * `ldap-only` break-glass guard, #246), the Google owner tag (minted once, never replaced,
 * ADR-054), and the instant a restore ended every session at (written by its tail only).
 * `saveConfig` and `saveConfigs` never write them; `deleteConfig` still removes them where the
 * generic router lets it.
 */
const DEDICATED_WRITERS = {
  'app.sections.disabled': 'saveSectionsDisabled',
  'rbac.sectionAccessDefaults': 'setRbacSectionDefaultsTx',
  'auth.strategy': 'saveAuthConfig',
  'auth.ldap.enabled': 'saveAuthConfig',
  'integrations.google.ownerTag': 'ensureGoogleOwnerTag',
  'auth.sessionsNotBefore': 'writeSessionsNotBeforeTx',
} as const satisfies Partial<Record<AppConfigKey, string>>;

/** A key whose writes go through its dedicated writer only (`DEDICATED_WRITERS`). */
export type DedicatedConfigKey = keyof typeof DEDICATED_WRITERS;

/** Whether `key` has a dedicated writer, so `saveConfig` and `saveConfigs` refuse it. */
export function hasDedicatedWriter(key: string): key is DedicatedConfigKey {
  return Object.hasOwn(DEDICATED_WRITERS, key);
}

/** A key `saveConfig` and `saveConfigs` may write: every registry key without a dedicated writer. */
export type BatchConfigKey = Exclude<AppConfigKey, DedicatedConfigKey>;

/**
 * One entry of a `saveConfigs` batch: a value to store, or `null` to remove the key. An omitted
 * `encrypt` keeps the stored choice; a key not stored yet is plaintext. `mustExist` refuses a key
 * not stored at that point of the batch.
 */
export type ConfigWrite = ConfigWriteOf<BatchConfigKey>;

/** A write of `key`, whatever writer stores it. */
export type ConfigWriteOf<K extends AppConfigKey> =
  | { key: K; value: string; encrypt?: boolean; mustExist?: boolean }
  | { key: K; value: null };

/** The refusal of an update to a key that is not stored. */
function configNotFoundError(key: string): TRPCError {
  return new TRPCError({
    code: 'NOT_FOUND',
    message: `Configurazione '${key}' non trovata. Usa 'set' per creare una nuova configurazione.`,
  });
}

/**
 * Throws `BAD_REQUEST` when `value` fails `key`'s registry schema, or, for the trusted LDAP
 * certificates, when a block is not a certificate (a check the browser-safe registry cannot make).
 */
function assertValidConfigValue(key: AppConfigKey, value: string): void {
  const validation = validateConfigValue(key, value);
  if (!validation.success) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Valore non valido per '${key}': ${validation.message}`,
    });
  }
  if (key === 'auth.ldap.trustedCertificates') assertTrustedCertificates(value);
}

/**
 * Validates a value against its registry schema, then encrypts it if `storesEncrypted`: the stored
 * form. `saveConfigs` passes the flag it resolved from the stored row, under its lock.
 */
export function prepareConfigWrite<K extends AppConfigKey>(write: { key: K; value: string; encrypt?: boolean }) {
  assertValidConfigValue(write.key, write.value);
  const encrypt = storesEncrypted(write.key, write.encrypt);
  return { key: write.key, value: encrypt ? encryptValue(write.value) : write.value, encrypt };
}

/** The AppConfig write lock's key, exported for the tests that hold it. */
export const APP_CONFIG_WRITE_LOCK_KEY = 'app-config-write';

/**
 * Keeps what a writer read from `app_configs` (the stored `encrypt` choice, whether a key exists) true
 * until it commits. Advisory, because a row lock holds nothing for a key not stored yet; one for
 * every key, because these writes are rare and short. Inside a `$transaction` only. A writer that also
 * takes the last-admin lock takes that one first (`saveSectionsDisabled`, `saveAuthConfig`).
 */
export async function acquireAppConfigWriteLock(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${APP_CONFIG_WRITE_LOCK_KEY}))`;
}

/**
 * Stores the instant a restore ended every session at (Unix seconds), in the restore's tail
 * transaction; the caller holds `acquireAppConfigWriteLock`. Publishing it is `endEverySession`'s,
 * after the commit.
 */
export async function writeSessionsNotBeforeTx(tx: Prisma.TransactionClient, seconds: number): Promise<void> {
  await writeConfigsTx(tx, [{ key: 'auth.sessionsNotBefore', value: String(seconds), encrypt: false }]);
}

/**
 * Saves several keys as one change — a settings form, which must not be left half-written.
 *
 * Every value is validated against its registry schema before anything is written; then all the
 * writes run in one transaction, under the AppConfig write lock, in order: an upsert for a value, a
 * `deleteMany` for `null` (removing an absent key is not an error). A value is encrypted as
 * `storesEncrypted` decides — when asked, always for `SECRET_CONFIG_KEYS`, never for
 * `PLAINTEXT_CONFIG_KEYS`, and, when `encrypt` is omitted, as the key is stored at that point of the
 * batch (plaintext for a key not stored). Either every key changes or none does. What it guarantees
 * is one atomic write, not a consistent snapshot for a reader that issues several reads across the
 * commit. A key the RBAC cache reads would be invalidated only after the commit; today each such key
 * has a dedicated writer and is refused here.
 *
 * @returns For each value write, in order, whether it was stored encrypted.
 * @throws {TRPCError} `BAD_REQUEST` when a value fails its registry schema, `NOT_FOUND` for a
 *   `mustExist` write to a key not stored; either way nothing is written.
 */
export async function saveConfigs(
  prisma: PrismaClient,
  writes: readonly ConfigWrite[]
): Promise<boolean[]> {
  // Excluded by the key type too; refused here as well, removal included, for a caller that reaches
  // one through a cast.
  for (const { key } of writes) {
    if (hasDedicatedWriter(key)) {
      throw new Error(`saveConfigs cannot write ${key}: use ${DEDICATED_WRITERS[key]}, which runs its guard`);
    }
  }
  assertValidConfigValues(writes);

  const results = await prisma.$transaction(async tx => {
    await acquireAppConfigWriteLock(tx);
    return writeConfigsTx(tx, writes);
  });

  if (writes.some(write => RBAC_CACHE_KEYS.test(write.key))) {
    invalidateRbacCache();
  }
  return results;
}

/** Every value of a batch against its registry schema: a bad one opens no transaction and takes no lock. */
export function assertValidConfigValues(writes: readonly ConfigWriteOf<AppConfigKey>[]): void {
  for (const write of writes) {
    if (write.value !== null) assertValidConfigValue(write.key, write.value);
  }
}

/**
 * The writes of `saveConfigs`, inside a transaction that already holds the AppConfig write lock:
 * for a dedicated writer that checks its guard under the same locks before writing (`saveAuthConfig`).
 * Values already validated (`assertValidConfigValues`). It runs no guard and does not invalidate the
 * RBAC cache: never pass it a key another dedicated writer owns, nor an `rbac.*` key.
 */
export async function writeConfigsTx(
  tx: Prisma.TransactionClient,
  writes: readonly ConfigWriteOf<AppConfigKey>[]
): Promise<boolean[]> {
  const stored = await tx.appConfig.findMany({
    where: { key: { in: writes.map(write => write.key) } },
    select: { key: true, isEncrypted: true },
  });
  // How each key is stored at this point of the batch: a key may appear more than once.
  const storedEncrypted = new Map(stored.map(row => [row.key, row.isEncrypted]));
  const saved: boolean[] = [];
  for (const write of writes) {
    if (write.value === null) {
      await tx.appConfig.deleteMany({ where: { key: write.key } });
      storedEncrypted.delete(write.key);
      continue;
    }
    if (write.mustExist && !storedEncrypted.has(write.key)) throw configNotFoundError(write.key);
    const row = prepareConfigWrite({ ...write, encrypt: write.encrypt ?? storedEncrypted.get(write.key) });
    await tx.appConfig.upsert({
      where: { key: row.key },
      update: { value: row.value, isEncrypted: row.encrypt, updatedAt: new Date() },
      create: { key: row.key, value: row.value, isEncrypted: row.encrypt },
    });
    storedEncrypted.set(row.key, row.encrypt);
    saved.push(row.encrypt);
  }
  return saved;
}

/**
 * Reads a single configuration value from the database, decrypting a row stored encrypted: no
 * reader ever sees ciphertext. A value that does not decrypt throws — never read as absent.
 *
 * **Security note**: an internal read. What leaves the process goes through a masked read
 * (`getConfigsMasked`, `listConfigsPaged`).
 *
 * @param prisma - Prisma client.
 * @param key - Configuration key to look up.
 * @returns The plaintext value, or `null` if the key does not exist.
 */
export async function getConfig(prisma: Prisma.TransactionClient, key: string): Promise<string | null> {
  const config = await prisma.appConfig.findUnique({
    where: { key },
  });

  if (!config) {
    return null;
  }

  if (config.isEncrypted) {
    try {
      return decryptValue(config.value);
    } catch (error) {
      // The caller logs the thrown error whole, this one as its cause: the message is enough here.
      logger.error({ key, error: toErrorMessage(error) }, 'Config decryption error');
      throw new ConfigDecryptionError(key, { cause: error });
    }
  }

  return config.value;
}

/**
 * A stored value that cannot be used as stored: it does not decrypt, or the registry refuses it. It
 * names the key, never the value: diagnostics are logged and notified, and a value may be secret.
 * A reader with a documented fallback catches this, never the two cases one by one.
 */
export class UnreadableStoredConfigError extends Error {
  constructor(readonly key: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** A stored encrypted value that does not decrypt: a corrupted row, or one written under another key. */
export class ConfigDecryptionError extends UnreadableStoredConfigError {
  constructor(key: string, options?: ErrorOptions) {
    super(key, `Impossibile decifrare configurazione: ${key}`, options);
  }
}

/**
 * The answer to a settings test or save that met a stored value it cannot decrypt: the admin can
 * repair it, and a 5xx's text is masked in production. Names no key: several may be unreadable, and
 * which one a concurrent read reaches first is a race.
 */
export function unreadableConfigError(cause: ConfigDecryptionError): TRPCError {
  return new TRPCError({
    code: 'BAD_REQUEST',
    message: 'Un valore salvato non è leggibile: inseriscilo di nuovo e salva.',
    cause,
  });
}

/** For a read's `.catch` where a user waits for the answer: `unreadableConfigError`, or the error as it is. */
export function rethrowUnreadable(error: unknown): never {
  throw error instanceof ConfigDecryptionError ? unreadableConfigError(error) : error;
}

/**
 * `getConfig` for a settings form, which must open to let the admin repair what it cannot read.
 *
 * @returns The value, with `unreadable` set and a null value for a row that does not decrypt.
 * @throws Whatever else `getConfig` throws.
 */
export async function getConfigForForm(
  prisma: PrismaClient,
  key: AppConfigKey
): Promise<{ value: string | null; unreadable: boolean }> {
  try {
    return { value: await getConfig(prisma, key), unreadable: false };
  } catch (error) {
    if (error instanceof ConfigDecryptionError) return { value: null, unreadable: true };
    throw error;
  }
}

/**
 * Reads a configuration value and parses it through the AppConfigRegistry Zod schema.
 * Returns the value already coerced to the correct TypeScript type (number, boolean, etc.).
 *
 * @param prisma - Prisma client.
 * @param key - Typed configuration key defined in AppConfigRegistry.
 * @returns Parsed and validated value.
 * @throws {Error} If the key does not exist in the database.
 * @throws {ZodError} If the stored value fails schema validation.
 */
export async function getTypedConfig<K extends AppConfigKey>(
  prisma: PrismaClient,
  key: K,
): Promise<AppConfigValue<K>> {
  const raw = await getConfig(prisma, key);
  if (raw === null) {
    throw new Error(`Configuration '${key}' not found`);
  }
  return parseConfigValue(key, raw);
}

/**
 * Reads a key that has a declared default, always returning a usable parsed value.
 *
 * This is what most readers actually wanted. `getConfig` hands back a raw string or `null`, so
 * every call site re-implemented the same two steps — a fallback and a coercion — and the copies
 * drifted apart: `storage.local.enableProxy` was read three different ways, and the `s3.endpoint`
 * fallback disagreed between the provider and the settings page. Here the fallback comes from
 * `APP_CONFIG_DEFAULTS` and the parse from the registry, so neither is a call site's business.
 *
 * A stored value that no longer validates falls back too, with a warning: refusing to serve a
 * storage provider because one row is malformed would take the app down for a bad edit. Where the
 * fallback would silently do the wrong thing — the storage provider's `storage.type`, the backup's
 * `backup.schedule.scope` — the reader uses `getStoredConfigOrDefault` instead. `saveConfig`
 * validates, so an invalid row is a legacy or hand-written one.
 */
export async function getConfigOrDefault<K extends AppConfigKeyWithDefault>(
  prisma: PrismaClient,
  key: K,
): Promise<AppConfigValue<K>> {
  const raw = await getConfig(prisma, key);
  return parseConfigOrDefault(
    raw,
    key,
    // The default is declared in the string form AppConfig stores, and a test proves every entry
    // parses; this is the same schema that test uses. Parsed only when it is used, so a stored
    // row costs no parse of a JSON default such as `collectionControl.alertThresholds`.
    () => parseConfigValue(key, APP_CONFIG_DEFAULTS[key]),
  );
}

/** A stored AppConfig value the registry refuses, for a reader that must not fall back. */
export class InvalidStoredConfigError extends UnreadableStoredConfigError {
  constructor(key: AppConfigKey, options?: ErrorOptions) {
    super(key, `Invalid AppConfig '${key}'`, options);
  }
}

/**
 * Reads a key that has a declared default like `getConfigOrDefault`, but refuses a stored value the
 * registry rejects instead of falling back, for keys whose default would silently do the wrong thing:
 * a `local` storage type misplaces every file, a `DB` backup scope drops them from every backup.
 * No row → the default; an invalid row → `InvalidStoredConfigError`; a database or decryption error
 * propagates.
 */
export async function getStoredConfigOrDefault<K extends AppConfigKeyWithDefault>(
  prisma: Prisma.TransactionClient,
  key: K,
): Promise<AppConfigValue<K>> {
  const raw = await getConfig(prisma, key);
  if (raw === null) return parseConfigValue(key, APP_CONFIG_DEFAULTS[key]);
  try {
    return parseConfigValue(key, raw);
  } catch (error) {
    throw new InvalidStoredConfigError(key, { cause: error });
  }
}

/**
 * Validates all critical configuration keys on server boot.
 * In production, throws an error if any key is missing or fails schema validation,
 * preventing the server from starting in a broken state.
 * In development, only a warning is logged.
 *
 * @throws {Error} In production if one or more critical keys are invalid.
 */
export async function validateCriticalConfig(prisma: PrismaClient): Promise<void> {
  const errors: string[] = [];

  await Promise.all(
    CRITICAL_CONFIG_KEYS.map(async key => {
      try {
        await getTypedConfig(prisma, key);
      } catch (err) {
        errors.push(`${key}: ${toErrorMessage(err)}`);
      }
    }),
  );

  if (errors.length === 0) {
    logger.info('AppConfig validation OK');
    return;
  }

  const message = `AppConfig validation failed:\n${errors.map(e => `  - ${e}`).join('\n')}`;

  if (process.env.NODE_ENV === 'production') {
    throw new Error(message);
  } else {
    logger.warn(message);
  }
}

/** A stored value as the config router hands it out: an encrypted one is never decrypted, only `null`. */
function maskedValue(row: { value: string; isEncrypted: boolean }): string | null {
  return row.isEncrypted ? null : row.value;
}

/**
 * The stored values of `keys`, one entry per requested key in their order, masked like
 * `listConfigsPaged`; `found` says whether the key is stored and `isEncrypted` whether its `null`
 * value is masked, so a page reads it instead of inferring it from `found` and `value`. One read
 * answers existence and encryption together, so no write can land between the two.
 */
export async function getConfigsMasked(
  prisma: PrismaClient,
  keys: string[]
): Promise<{ key: string; value: string | null; found: boolean; isEncrypted: boolean }[]> {
  const rows = await prisma.appConfig.findMany({
    where: { key: { in: keys } },
    select: { key: true, value: true, isEncrypted: true },
  });
  const stored = new Map(rows.map(row => [row.key, row]));
  return keys.map(key => {
    const row = stored.get(key);
    return { key, value: row ? maskedValue(row) : null, found: row !== undefined, isEncrypted: row?.isEncrypted ?? false };
  });
}

/**
 * Returns a paginated, filterable list of configuration entries.
 *
 * **Security**: Encrypted values are never decrypted in this function.
 * `valuePreview` is always `null` for encrypted entries.
 *
 * @param prisma - Prisma client.
 * @param params.q - Case-insensitive substring search on the key.
 * @param params.category - Filter by key prefix (e.g. `"auth"` matches `"auth.ldap.url"`).
 * @param params.isEncrypted - Filter by encryption status.
 * @param params.sortBy - Field to sort by (`'key'` or `'updatedAt'`). Defaults to `'key'`.
 * @param params.sortDir - Sort direction. Defaults to `'asc'`.
 * @param params.page - 1-based page number. Defaults to `1`.
 * @param params.pageSize - Page size (5–100). Defaults to `20`.
 * @returns Paginated result with items, total count, and pagination metadata.
 */
export async function listConfigsPaged(
  prisma: PrismaClient,
  params: {
    q?: string;
    category?: string;
    isEncrypted?: boolean;
    sortBy?: 'key' | 'updatedAt';
    sortDir?: 'asc' | 'desc';
    page?: number;
    pageSize?: number;
  } = {}
): Promise<{
  items: Array<{
    key: string;
    valuePreview: string | null;
    isEncrypted: boolean;
    category: string;
    updatedAt: string;
  }>;
  page: number;
  pageSize: number;
  total: number;
  hasNextPage: boolean;
}> {
  const {
    q,
    category,
    isEncrypted,
    sortBy = 'key',
    sortDir = 'asc',
    page = 1,
    pageSize = 20,
  } = params;

  // Build the where clause for filters
  const where: Prisma.AppConfigWhereInput = {};

  // Handle key filters
  if (q && category) {
    // If we have both search and category, combine the filters
    where.AND = [
      { key: { contains: q, mode: 'insensitive' } },
      { key: { startsWith: `${category}.` } },
    ];
  } else if (q) {
    where.key = { contains: q, mode: 'insensitive' };
  } else if (category) {
    where.key = {
      startsWith: `${category}.`,
    };
  }

  if (typeof isEncrypted === 'boolean') {
    where.isEncrypted = isEncrypted;
  }

  // Compute skip for pagination
  const skip = (page - 1) * pageSize;

  const countWhere: Prisma.AppConfigWhereInput = {};

  if (q && category) {
    countWhere.AND = [
      { key: { contains: q, mode: 'insensitive' } },
      { key: { startsWith: `${category}.` } },
    ];
  } else if (q) {
    countWhere.key = { contains: q, mode: 'insensitive' };
  } else if (category) {
    countWhere.key = { startsWith: `${category}.` };
  }

  if (typeof isEncrypted === 'boolean') {
    countWhere.isEncrypted = isEncrypted;
  }

  // Run the items and total queries in parallel
  const [itemsRaw, total] = await Promise.all([
    prisma.appConfig.findMany({
      where,
      orderBy: { [sortBy]: sortDir },
      skip,
      take: pageSize,
      select: {
        key: true,
        value: true,
        isEncrypted: true,
        updatedAt: true,
      },
    }),
    prisma.appConfig.count({ where: countWhere }),
  ]);

  // Process the results
  const items = itemsRaw.map(item => ({
    key: item.key,
    category: item.key.split('.')[0] || 'misc',
    isEncrypted: item.isEncrypted,
    valuePreview: maskedValue(item),
    updatedAt: item.updatedAt.toISOString(),
  }));

  return {
    items,
    page,
    pageSize,
    total,
    hasNextPage: skip + pageSize < total,
  };
}

/**
 * Permanently deletes a configuration entry from the database, with its critical `CONFIG_DELETE`
 * row in the same transaction. A no-op when the key is absent, which writes no row.
 *
 * @returns Whether a row was deleted: a concurrent delete may have removed it first.
 *
 * `key` stays a `string` where `saveConfig` takes a `BatchConfigKey`, and a dedicated-writer key is
 * removable here too: a delete cannot persist a bad value, and requiring registry membership here
 * would leave a row whose key was later dropped from the registry with no way to remove it from the
 * app.
 */
export async function deleteConfig(
  ctx: AuditContext & { prisma: PrismaClient },
  key: string
): Promise<boolean> {
  const deleted = await ctx.prisma.$transaction(async tx => {
    // A `saveConfigs` that read this row keeps its decision until it commits.
    await acquireAppConfigWriteLock(tx);
    // `deleteMany`, not `delete`: clearing a key that is already absent is the intended outcome of
    // every caller here, and `delete` turns that into a P2025 the caller would have to swallow.
    const { count } = await tx.appConfig.deleteMany({ where: { key } });
    if (count === 0) return false;
    await logAudit(ctx, {
      action: 'CONFIG_DELETE', targetType: 'Config', targetId: key, result: 'SUCCESS', metadata: { key },
    }, { tx });
    return true;
  });

  if (RBAC_CACHE_KEYS.test(key)) {
    invalidateRbacCache();
  }
  return deleted;
}

/**
 * The eight numeric getters below are one line each: `getConfigOrDefault` fetches, the registry
 * schema enforces the bounds, and `APP_CONFIG_DEFAULTS` supplies the fallback for a missing or
 * out-of-range value. They used to share a `getBoundedNumericConfig` helper that took `min`, `max`
 * and `defaultValue` from each call site — one place, but a second declaration: seven of the eight
 * `max` bounds existed *only* there, so `saveConfig` accepted `auditLog.retentionDays: 99999`,
 * stored it, and the reader quietly returned 365. `security.tokenVersionCacheTTL` was worse — the
 * schema allowed `0` while the reader clamped anything under 10s back to the default.
 */

/**
 * Reads the tokenVersion cache TTL from AppConfig.
 * Enforces a minimum of 10 s and a maximum of 10 min; invalid values fall back to the default.
 *
 * @returns TTL in milliseconds. Defaults to 60 000 ms (60 s).
 */
export function getTokenVersionCacheTTL(prisma: PrismaClient): Promise<number> {
  return getConfigOrDefault(prisma, 'security.tokenVersionCacheTTL');
}

/**
 * Whether login and local-access recovery require a verified email (`auth.requireEmailVerification`).
 *
 * A stored value the registry refuses, or one that does not decrypt, reads as `true`, with a
 * warning. The gate then refuses exactly what `true` refuses (an unverified LOCAL login) and never a
 * verified user or an LDAP login, so a bad row can neither switch the gate off nor lock out an
 * administrator who meets it.
 */
export async function getRequireEmailVerification(prisma: Prisma.TransactionClient): Promise<boolean> {
  try {
    return await getStoredConfigOrDefault(prisma, 'auth.requireEmailVerification');
  } catch (error) {
    if (!(error instanceof UnreadableStoredConfigError)) throw error;
    logger.warn({ key: error.key }, 'Stored value unreadable: email verification is required');
    return true;
  }
}

/**
 * Reads the `EditLock` session TTL from AppConfig — currently only consumed by the planning
 * wizard, but the getter (like the underlying lock mechanism) isn't wizard-specific.
 * Enforces the same 5 min – 60 min bounds as `AppConfigRegistry`; invalid values fall back
 * to the default.
 *
 * @returns TTL in milliseconds. Defaults to 900 000 ms (15 min).
 */
export function getEditLockTtlMs(prisma: PrismaClient): Promise<number> {
  return getConfigOrDefault(prisma, 'editLock.ttlMs');
}

/**
 * Reads how many days a backup stays before it's eligible for retention pruning.
 *
 * @returns Retention window in days. Defaults to 30; invalid values fall back to the default.
 */
export function getBackupRetentionDays(prisma: PrismaClient): Promise<number> {
  return getConfigOrDefault(prisma, 'backup.retentionDays');
}

/**
 * Reads how many days a non-critical audit log row stays before it's eligible for retention sweep.
 *
 * @returns Retention window in days. Defaults to 365; invalid values fall back to the default.
 */
export function getAuditLogRetentionDays(prisma: PrismaClient): Promise<number> {
  return getConfigOrDefault(prisma, 'auditLog.retentionDays');
}

/**
 * Reads the retention floor (in days) for audit log rows whose `action` is in
 * `CRITICAL_AUDIT_ACTIONS` — kept far longer than ordinary rows for compliance.
 *
 * @returns Retention window in days. Defaults to 3650 (10 years); invalid values fall back to the default.
 */
export function getAuditLogCriticalRetentionDays(prisma: PrismaClient): Promise<number> {
  return getConfigOrDefault(prisma, 'auditLog.criticalRetentionDays');
}

/**
 * Reads how many days a read notification stays before it's eligible for retention sweep.
 * Unread notifications are never swept, regardless of age.
 *
 * @returns Retention window in days. Defaults to 90; invalid values fall back to the default.
 */
export function getNotificationRetentionDays(prisma: PrismaClient): Promise<number> {
  return getConfigOrDefault(prisma, 'notification.retentionDays');
}

/**
 * Reads how many days a `NotificationDedupKey` row stays before it's eligible for retention
 * sweep. It must outlive the longest dedup window in use, an overdue stage: see the registry entry's
 * minimum.
 *
 * @returns Retention window in days. Defaults to 30; a stored value the registry refuses (below 4)
 *   falls back to the default, with a warning.
 */
export function getNotificationDedupRetentionDays(prisma: PrismaClient): Promise<number> {
  return getConfigOrDefault(prisma, 'notification.dedupRetentionDays');
}

/**
 * Parses a raw config value through its `AppConfigRegistry` Zod schema, falling back to
 * `fallback()` if the key is unset or the stored value no longer validates.
 */
function parseConfigOrDefault<K extends AppConfigKey>(
  raw: string | null,
  key: K,
  fallback: () => AppConfigValue<K>
): AppConfigValue<K> {
  if (raw === null) return fallback();
  try {
    return parseConfigValue(key, raw);
  } catch (error) {
    logger.warn(
      { key, err: error },
      'Invalid AppConfig value, using fallback'
    );
    return fallback();
  }
}

/**
 * The stored backup scope, or `null` when the registry refuses it or it does not decrypt: a
 * scheduled backup must not quietly fall back to `DB` and stop including the files, and the
 * scheduler still reaps and prunes.
 */
async function readBackupScope(prisma: PrismaClient): Promise<BackupScopeField> {
  try {
    return { scope: await getStoredConfigOrDefault(prisma, 'backup.schedule.scope') };
  } catch (error) {
    if (error instanceof UnreadableStoredConfigError) return { scope: null };
    throw error;
  }
}

/**
 * Reads the automatic-backup schedule settings — single source of truth shared by the
 * scheduler tick and the admin settings UI, so both agree on defaults for unset keys.
 */
export async function getBackupScheduleSettings(prisma: PrismaClient): Promise<BackupScheduleSettings> {
  const [enabled, dailyTime, scope, notifyOnFailure, retentionDays, retentionMinCount] =
    await Promise.all([
      getConfigOrDefault(prisma, 'backup.schedule.enabled'),
      getConfigOrDefault(prisma, 'backup.schedule.dailyTime'),
      readBackupScope(prisma),
      getConfigOrDefault(prisma, 'backup.notifyOnFailure'),
      getConfigOrDefault(prisma, 'backup.retentionDays'),
      getConfigOrDefault(prisma, 'backup.retentionMinCount'),
    ]);

  return {
    enabled,
    dailyTime,
    ...scope,
    retentionDays,
    retentionMinCount,
    notifyOnFailure,
  };
}

/**
 * Reads the password policy from AppConfig.
 * Individual keys are read concurrently; a missing or unparseable key falls back to its secure
 * default, which includes anything below the registry's minimum length.
 *
 * @returns Password policy with validated constraints.
 */
export async function getPasswordPolicy(prisma: PrismaClient): Promise<PasswordPolicy> {
  const [minLength, requireUppercase, requireLowercase, requireDigit, requireSpecialChar] =
    await Promise.all([
      getTypedConfig(prisma, 'security.password.minLength').catch(() => DEFAULT_PASSWORD_POLICY.minLength),
      getTypedConfig(prisma, 'security.password.requireUppercase').catch(() => DEFAULT_PASSWORD_POLICY.requireUppercase),
      getTypedConfig(prisma, 'security.password.requireLowercase').catch(() => DEFAULT_PASSWORD_POLICY.requireLowercase),
      getTypedConfig(prisma, 'security.password.requireDigit').catch(() => DEFAULT_PASSWORD_POLICY.requireDigit),
      getTypedConfig(prisma, 'security.password.requireSpecialChar').catch(() => DEFAULT_PASSWORD_POLICY.requireSpecialChar),
    ]);

  return {
    // No clamp: the floor is `AppConfigRegistry`'s `.min(8)`, so a stored value below it fails to
    // parse and the `.catch()` above already returned the secure default. Clamping as well meant
    // two floors that disagreed — 7 became 8, while 4 became 12.
    minLength,
    requireUppercase,
    requireLowercase,
    requireDigit,
    requireSpecialChar,
  };
}

/** On only for the stored text the registry reads as true: ciphertext, invalid or absent is off. */
export function ldapEnabledFrom(stored: string | undefined): boolean {
  return AppConfigRegistry['auth.ldap.enabled'].safeParse(stored).data === true;
}

/** A stored sign-in strategy when the registry accepts it; absent, empty or invalid is `null`. */
function authStrategyFrom(stored: string | null | undefined): LdapStrategy | null {
  return AppConfigRegistry['auth.strategy'].safeParse(stored).data ?? null;
}

/**
 * The sign-in strategy, with no default: a missing or invalid value is `null`, and every reader
 * refuses what it would decide on it. Read as the boot check reads it (`getConfig`): a row an
 * earlier release stored encrypted is decrypted, and one that does not decrypt throws.
 *
 * @param db - Prisma client or transaction client.
 */
export async function getAuthStrategy(db: Prisma.TransactionClient): Promise<LdapStrategy | null> {
  return authStrategyFrom(await getConfig(db, 'auth.strategy'));
}

/**
 * Whether LDAP is on, read alone and never decrypted: LDAP off needs no encrypted key, and a row
 * this instance cannot decrypt must not turn a wrong password into an outage.
 *
 * @param prisma - Prisma client.
 * @returns `true` when `auth.ldap.enabled` is stored as the plain word `true`.
 */
export async function isLdapEnabled(prisma: PrismaClient): Promise<boolean> {
  const row = await prisma.appConfig.findUnique({
    where: { key: 'auth.ldap.enabled' },
    select: { value: true },
  });
  return ldapEnabledFrom(row?.value);
}

/**
 * The LDAP configuration as the settings form reads it: the fields that do not decrypt (#193), and
 * the text of a stored role mapping the registry refuses, which the configuration reads as empty (#112).
 */
interface LdapFormRead {
  config: LdapConfig;
  unreadable: LdapStoredField[];
  invalidRoleMapping: string | null;
}

/**
 * Assembles the LDAP configuration: a stored value that does not decrypt throws if `required` names
 * its field, and otherwise comes back blank and listed in `unreadable` (#193).
 */
async function loadLdapConfig(
  prisma: PrismaClient,
  required: readonly LdapStoredField[]
): Promise<LdapFormRead> {
  const unreadable: LdapStoredField[] = [];
  const decrypt = (field: LdapStoredField, value: string): string => {
    try {
      return decryptValue(value);
    } catch (error) {
      if (required.includes(field)) throw new ConfigDecryptionError(`auth.ldap.${field}`, { cause: error });
      logger.error({ key: `auth.ldap.${field}`, error: toErrorMessage(error) }, 'Config decryption error');
      unreadable.push(field);
      return '';
    }
  };

  const configKeys = ['auth.ldap.enabled', 'auth.strategy', ...LDAP_STORED_FIELDS.map(field => `auth.ldap.${field}`)];

  const configs = await prisma.appConfig.findMany({
    where: {
      key: {
        in: configKeys,
      },
    },
  });

  // Build a map for quick access
  const configMap = new Map(configs.map(c => [c.key, c]));

  // If there's no LDAP configuration, return the default configuration
  if (configs.length === 0) {
    return {
      unreadable,
      invalidRoleMapping: null,
      config: {
        enabled: false,
        url: '',
        bindDN: '',
        bindPassword: '',
        searchBase: '',
        searchFilter: '',
        groupSearchBase: '',
        groupSearchFilter: '',
        roleMapping: {},
        trustedCertificates: '',
        strategy: null,
      },
    };
  }

  // Helper to retrieve a value with fallback
  const getConfigValue = (field: LdapStoredField, defaultValue: string = ''): string => {
    const config = configMap.get(`auth.ldap.${field}`);
    if (!config) return defaultValue;
    return config.isEncrypted ? decrypt(field, config.value) : config.value;
  };

  // Retrieve and decrypt values, falling back for missing keys
  const enabled = ldapEnabledFrom(configMap.get('auth.ldap.enabled')?.value);
  const url = getConfigValue('url');
  const bindDN = getConfigValue('bindDN');
  const bindPassword = getConfigValue('bindPassword');
  const searchBase = getConfigValue('searchBase');
  const searchFilter = getConfigValue('searchFilter');
  const groupSearchBase = getConfigValue('groupSearchBase');
  const groupSearchFilter = getConfigValue('groupSearchFilter');
  const trustedCertificates = getConfigValue('trustedCertificates');
  // `|| '{}'`: blank is what the form's reader makes of a row it cannot decrypt, not invalid JSON.
  const roleMappingStr = getConfigValue('roleMapping') || '{}';
  // The row read above, decrypted as sign-in reads it; one that does not decrypt shows as none
  // here, so the form still opens and a strategy can be saved over it.
  const strategyRow = configMap.get('auth.strategy');
  let strategy: LdapStrategy | null = null;
  try {
    strategy = authStrategyFrom(strategyRow?.isEncrypted ? decryptValue(strategyRow.value) : strategyRow?.value);
  } catch (error) {
    logger.error({ key: 'auth.strategy', error: toErrorMessage(error) }, 'Config decryption error');
  }

  // Dropped whole, never in part: a partial mapping could silently change who is an administrator.
  // Every new LDAP user is then a viewer; existing users keep their role.
  const parsedMapping = AppConfigRegistry['auth.ldap.roleMapping'].safeParse(roleMappingStr);
  if (!parsedMapping.success) {
    const [issue] = parsedMapping.error.issues;
    logger.warn({ path: issue?.path, issue: issue?.message }, 'Stored LDAP role mapping is invalid, using an empty mapping');
  }
  const roleMapping: RoleMapping = parsedMapping.data ?? {};

  const result = {
    enabled,
    url,
    bindDN,
    bindPassword,
    searchBase,
    searchFilter,
    groupSearchBase,
    groupSearchFilter,
    roleMapping,
    trustedCertificates,
    strategy,
  };

  return { config: result, unreadable, invalidRoleMapping: parsedMapping.success ? null : roleMappingStr };
}

/**
 * Assembles the full LDAP configuration from multiple AppConfig keys.
 * Encrypted values (e.g. `bindPassword`) are decrypted automatically.
 * Returns a safe default configuration when no LDAP keys exist in the database.
 *
 * @param required - The fields the caller uses: one of these that does not decrypt throws, any
 *   other reads as not set (#193). Every field by default, so sign-in and readiness refuse on any
 *   unreadable row; a settings test passes only its own (`LDAP_TEST_FIELDS`).
 * @returns Fully populated and decrypted `LdapConfig`.
 * @throws {ConfigDecryptionError} When a required stored value does not decrypt.
 */
export async function getLdapConfig(
  prisma: PrismaClient,
  required: readonly LdapStoredField[] = LDAP_STORED_FIELDS
): Promise<LdapConfig> {
  return (await loadLdapConfig(prisma, required)).config;
}

/**
 * `getLdapConfig` for the settings form: a row that does not decrypt comes back blank and named, and
 * an invalid role mapping comes back as its stored text, so the admin can repair either. Nothing that
 * connects to the directory may use this configuration.
 *
 * @returns The configuration, the fields unreadable (without the `auth.ldap.` prefix) and the
 *   invalid role mapping's text, or `null`.
 */
export function getLdapConfigForForm(prisma: PrismaClient): Promise<LdapFormRead> {
  return loadLdapConfig(prisma, []);
}

/**
 * Reads the LDAP resilience configuration (circuit breaker, retries, timeouts) from AppConfig.
 * Each key is read independently: an absent one reads its `APP_CONFIG_DEFAULTS` entry, an invalid
 * one the same with a warning, and a database failure throws — as `getLdapConfig`, read beside it
 * on the login path, already does.
 *
 * @returns Validated `LdapResilienceConfig` object.
 */
export async function getLdapResilienceConfig(
  prisma: PrismaClient,
): Promise<LdapResilienceConfig> {
  const [timeoutMs, maxRetries, baseDelayMs, breakerFailureThreshold, breakerCooldownMs, halfOpenMaxAttempts] =
    await Promise.all([
      getConfigOrDefault(prisma, 'auth.ldap.resilience.timeoutMs'),
      getConfigOrDefault(prisma, 'auth.ldap.resilience.maxRetries'),
      getConfigOrDefault(prisma, 'auth.ldap.resilience.baseDelayMs'),
      getConfigOrDefault(prisma, 'auth.ldap.resilience.breakerFailureThreshold'),
      getConfigOrDefault(prisma, 'auth.ldap.resilience.breakerCooldownMs'),
      getConfigOrDefault(prisma, 'auth.ldap.resilience.halfOpenMaxAttempts'),
    ]);

  return LdapResilienceSchema.parse({
    timeoutMs,
    maxRetries,
    baseDelayMs,
    breakerFailureThreshold,
    breakerCooldownMs,
    halfOpenMaxAttempts,
  });
}
