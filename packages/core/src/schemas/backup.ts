/**
 * Zod schemas for the full-system backup/restore feature (disaster recovery).
 */

import { z } from 'zod';

import { typedConfirmation } from './confirmation.js';
import { WallTimeSchema } from './dates.js';
import { intInRange } from './number.js';
import { listLimit, ListCursorSchema } from './pagination.js';

/** Confirmation phrase the restore dialog makes the admin type. */
export const BACKUP_RESTORE_CONFIRM_PHRASE = 'RIPRISTINA';

/**
 * Where a failed restore left the instance, once it had closed it (#311): closed either way, with the
 * database as it was, or restored with later steps (backup list, storage settings, files) missing.
 * Sent as `data.restoreOutcome` of the error; absent when the restore failed before closing.
 */
export type RestoreOutcome = 'closed-unchanged' | 'closed-restored-incomplete';

export const BackupScopeSchema = z.enum(['DB', 'DB_AND_FILES']);

/** Optional free-text label, shared by any backup-creating input (manual create, import). */
const BackupLabelSchema = z.string().max(255).trim().optional();

/** Minimum passphrase length for a portable backup export/import package. */
export const BACKUP_EXPORT_PASSPHRASE_MIN_LENGTH = 12;

/** Passphrase for a portable backup export/import package, shared by the export and import inputs. */
const BackupExportPassphraseSchema = z
  .string()
  .min(BACKUP_EXPORT_PASSPHRASE_MIN_LENGTH, `La passphrase deve avere almeno ${BACKUP_EXPORT_PASSPHRASE_MIN_LENGTH} caratteri`)
  .max(255);

/** Input schema for triggering a manual backup. */
export const BackupCreateInputSchema = z.object({
  scope: BackupScopeSchema,
  label: BackupLabelSchema,
});

/** Input schema for listing backups with cursor pagination. */
export const BackupListInputSchema = z.object({
  cursor: ListCursorSchema.optional(),
  limit: listLimit(100, 50),
});

/** Schema for identifying a single backup by UUID. */
export const BackupIdSchema = z.object({
  id: z.uuid('ID backup non valido'),
});

/** Input schema for a restore. See {@link typedConfirmation} for what `confirmPhrase` does and does not guarantee. */
export const BackupRestoreInputSchema = z.object({
  id: z.uuid('ID backup non valido'),
  preserveAuditLog: z.boolean(),
  restoreFiles: z.boolean(),
  confirmPhrase: typedConfirmation(BACKUP_RESTORE_CONFIRM_PHRASE),
});

/**
 * How a backup's `schemaMigrationName` compares to this instance's current one:
 * - `SAME`: identical, restore proceeds normally.
 * - `OLDER`: the backup predates one or more migrations still bundled with this instance —
 *   recoverable via the migration bridge (`runMigrationBridge`), never by restoring directly.
 * - `NEWER_OR_UNKNOWN`: the backup's migration isn't in this instance's bundled history at all
 *   (a newer Luke version, or an unrelated schema) — migrations have no maintained "down" path
 *   and several are structurally destructive, so this is a hard block with no bypass.
 */
export const SchemaCompatibilitySchema = z.enum(['SAME', 'OLDER', 'NEWER_OR_UNKNOWN']);

/** Result of `classifySchemaCompatibility` — shared between the API's migration-bridge engine and the tRPC output below. */
export const SchemaCompatibilityResultSchema = z.object({
  classification: SchemaCompatibilitySchema,
  currentSchemaMigrationName: z.string().nullable(),
  /** Populated only when `classification === 'OLDER'`: the migrations that will be replayed, in order. */
  pendingMigrations: z.array(z.string()),
});

/** Output of `maintenance.backup.checkRestoreCompatibility`. */
export const CheckRestoreCompatibilityOutputSchema = SchemaCompatibilityResultSchema.extend({
  backupSchemaMigrationName: z.string().nullable(),
});

/** Input schema for running the migration bridge on a backup classified `OLDER`. */
export const RunMigrationBridgeInputSchema = BackupIdSchema.extend({
  acknowledgeMigrationBridge: z.literal(true, {
    message: 'Devi confermare per procedere',
  }),
});

/** Input schema for preparing a passphrase-protected, instance-portable backup export. */
export const BackupExportInputSchema = z.object({
  id: z.uuid('ID backup non valido'),
  passphrase: BackupExportPassphraseSchema,
});

/** Multipart text fields accompanying an uploaded export package on `/upload/backup-import`. */
export const BackupImportFieldsSchema = z.object({
  passphrase: BackupExportPassphraseSchema,
  label: BackupLabelSchema,
});

/** A backup's DEK, wrapped a second time with a key derived from a user passphrase (Argon2id) — additive to the server-master-key wrapping, so the package is decryptable without access to `~/.luke/secret.key`. */
export const PassphraseWrappedDekSchema = z.object({
  saltHex: z.string(),
  ivHex: z.string(),
  authTagHex: z.string(),
  ciphertextHex: z.string(),
});

/**
 * Header prepended to a `.lukebak` export package (see `apps/api/src/lib/backup/exportFormat.ts`):
 * everything needed to decrypt the backup body given only the passphrase, independent of which
 * server instance originally created it or will later import it.
 */
export const BackupExportHeaderSchema = z.object({
  version: z.literal(1),
  backupId: z.uuid(),
  scope: BackupScopeSchema,
  algorithm: z.literal('aes-256-gcm'),
  kdf: z.literal('argon2id'),
  passphraseWrapped: PassphraseWrappedDekSchema,
  bodyIvHex: z.string(),
  bodyAuthTagHex: z.string(),
  checksumSha256: z.string(),
  sizeBytesEncrypted: z.string(),
  appVersion: z.string().nullable(),
  schemaMigrationName: z.string().nullable(),
  createdAt: z.string(),
});

/** Every status of a backup record; equal to the Prisma `BackupStatus` enum (parity test in apps/api). */
export const BACKUP_STATUSES = ['PENDING', 'RUNNING', 'COMPLETED', 'FAILED'] as const;
export type BackupRecordStatus = (typeof BACKUP_STATUSES)[number];

/**
 * Whether each status is final: `COMPLETED` and `FAILED` are, and no write changes them (#349). A new
 * status does not compile here until it is classified, so the unfinished set below cannot miss it.
 */
const BACKUP_STATUS_IS_FINAL: Record<BackupRecordStatus, boolean> = {
  PENDING: false,
  RUNNING: false,
  COMPLETED: true,
  FAILED: true,
};

/** The statuses a backup record still leaves. The server refuses to delete such a record (CONFLICT). */
export const UNFINISHED_BACKUP_STATUSES: readonly BackupRecordStatus[] = BACKUP_STATUSES.filter(
  status => !BACKUP_STATUS_IS_FINAL[status]
);

/** Whether a backup with this status is still queued or running. */
export function isUnfinishedBackup(status: BackupRecordStatus): boolean {
  return !BACKUP_STATUS_IS_FINAL[status];
}

/** Full backup record as returned by the API. */
export const BackupRecordSchema = z.object({
  id: z.uuid(),
  filename: z.string(),
  scope: BackupScopeSchema,
  trigger: z.enum(['MANUAL', 'SCHEDULED', 'PRE_RESTORE_SAFETY', 'IMPORTED', 'PRE_MIGRATION_SAFETY', 'MIGRATED']),
  status: z.enum(BACKUP_STATUSES),
  label: z.string().nullable(),
  sourceBackupId: z.string().nullable(),
  sizeBytesEncrypted: z.string().nullable(), // BigInt serialized as string over the wire
  checksumSha256: z.string().nullable(),
  fileCount: z.number().int().nullable(),
  appVersion: z.string().nullable(),
  schemaMigrationName: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdById: z.string().nullable(),
  // tRPC has no superjson transformer configured — Dates cross the wire as ISO strings.
  startedAt: z.string(),
  completedAt: z.string().nullable(),
  createdAt: z.string(),
});

/** Form/input schema for the automatic-backup schedule + retention settings (one AppConfig key each). */
export const BackupScheduleConfigSchema = z.object({
  enabled: z.boolean(),
  dailyTime: WallTimeSchema,
  // The form's message for an unchosen scope; the shared enum keeps Zod's, which lists the values.
  scope: z.enum(BackupScopeSchema.options, { error: 'Scegli il contenuto del backup' }),
  retentionDays: intInRange(1, 3650, 'Inserisci un numero di giorni tra 1 e 3650'),
  retentionMinCount: intInRange(0, 1000, 'Inserisci un numero tra 0 e 1000'),
  notifyOnFailure: z.boolean(),
});

export type BackupScope = z.infer<typeof BackupScopeSchema>;
export type BackupCreateInput = z.infer<typeof BackupCreateInputSchema>;
export type BackupListInput = z.infer<typeof BackupListInputSchema>;
export type BackupId = z.infer<typeof BackupIdSchema>;
export type BackupRestoreInput = z.infer<typeof BackupRestoreInputSchema>;
export type SchemaCompatibility = z.infer<typeof SchemaCompatibilitySchema>;
export type SchemaCompatibilityResult = z.infer<typeof SchemaCompatibilityResultSchema>;
export type CheckRestoreCompatibilityOutput = z.infer<typeof CheckRestoreCompatibilityOutputSchema>;
export type RunMigrationBridgeInput = z.infer<typeof RunMigrationBridgeInputSchema>;
export type BackupExportInput = z.infer<typeof BackupExportInputSchema>;
export type BackupImportFields = z.infer<typeof BackupImportFieldsSchema>;
export type PassphraseWrappedDek = z.infer<typeof PassphraseWrappedDekSchema>;
export type BackupExportHeader = z.infer<typeof BackupExportHeaderSchema>;
export type BackupRecord = z.infer<typeof BackupRecordSchema>;
export type BackupScheduleConfig = z.infer<typeof BackupScheduleConfigSchema>;

/**
 * The stored schedule as `maintenance.backup.getScheduleConfig` reports it. `scope` is `null` when
 * the stored value is not a scope — a hand edit or an older version: the routers refuse one — so the
 * page asks for a choice instead of a default. The value itself is not reported: diagnostics name a
 * key, never what it holds.
 */
export type BackupScheduleSettings = Omit<BackupScheduleConfig, 'scope'> & BackupScopeField;

/** The scope of `BackupScheduleSettings`: a valid one, or `null` when the stored one is not. */
export type BackupScopeField = { scope: BackupScope | null };
