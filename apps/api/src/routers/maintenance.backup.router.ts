/**
 * tRPC router for the full-system backup/restore system (disaster recovery).
 *
 * `create` starts the job in the background (fire-and-forget: `runBackupJob` never throws,
 * it captures every error in the record itself) — the frontend polls `getById`/`list` for status.
 * `restore` is synchronous instead: it first creates a pre-restore safety snapshot (mandatory,
 * cannot be disabled — if it fails the restore is aborted without touching anything), then runs
 * `applyStagedRestore` (which throws on error, unlike the backup job).
 */

import { TRPCError } from '@trpc/server';

import {
  BackupCreateInputSchema,
  BackupExportInputSchema,
  BackupIdSchema,
  BackupListInputSchema,
  BackupRestoreInputSchema,
  BackupScheduleConfigSchema,
  DEFAULT_LOCALE,
  formatInstant,
  isUnfinishedBackup,
  RunMigrationBridgeInputSchema,
  type BackupExportHeader,
  type MaintenanceModeState,
  type RestoreOutcome,
  trpcProceduresOf,
} from '@luke/core';

import { APPROVED_ADMIN_WHERE } from '../lib/approvedUsers';
import { logAudit, type AuditParams } from '../lib/auditLog';
import { newAuditStageSchema } from '../lib/backup/auditStage';
import { unwrapDek, wrapDekWithPassphrase } from '../lib/backup/crypto';
import { createPendingBackupRecord, deleteBackupBlob, runBackupJob } from '../lib/backup/dumpPipeline';
import { claimBackupWork, claimRestore } from '../lib/backup/exclusion';
import { classifySchemaCompatibility, runMigrationBridgeJob } from '../lib/backup/migrationBridge';
import { neutralizeStagedRestore, type NeutralizationReport } from '../lib/backup/nonProductionRestore';
import {
  assertStorageNotHeld,
  discardRestoreMarker,
  holdStorageForState,
  imageLatestMigration,
  restoreMarkerPath,
  writeRestoreMarker,
  type RestoreMarker,
  type RestoreMarkerPhase,
} from '../lib/backup/restoreMarker';
import {
  applyStagedRestore,
  assertPgToolchainCompatible,
  discardStagedRestore,
  RestorePreconditionError,
  readRestoreState,
  stageBackupArchive,
} from '../lib/backup/restorePipeline';
import { runRestoreResets } from '../lib/backup/restoreResets';
import { getBackupScheduleSettings, saveConfigs } from '../lib/configManager';
import { RestoreFailedError, toErrorCode } from '../lib/error';
import { withIdempotency } from '../lib/idempotencyTrpc';
import { writesSettled } from '../lib/inFlightWrites';
import { instanceRole } from '../lib/instanceRole';
import { keysetPage, type KeysetOrder } from '../lib/keysetCursor';
import {
  forceLogoutNonAdmins,
  holdRestoreLockdown,
  releaseRestoreLockdown,
  WRITE_BACK_RETRY_MS,
  writeBackRestoreLockdown,
  writeMaintenanceState,
} from '../lib/maintenanceMode';
import { bulkNotify, notifyAdmins } from '../lib/notifications';
import { requirePermission } from '../lib/permissions';
import { endEverySessionNow } from '../lib/sessionRevocation';
import { router, protectedProcedure, t, type Context } from '../lib/trpc';
import { groupByTimeZone } from '../lib/userTimeZone';
import { signInProblemsAfterRestore, type SignInProblem } from '../services/authConfig.service';
import { getStorageProvider } from '../storage';
import { signExportToken } from '../utils/downloadToken';

import type { RestorePhase, RestoreState, RestoreTailResult, StagedRestore } from '../lib/backup/restorePipeline';

/** The backup list's sort: newest first, id as the tie-breaker. */
const BACKUP_ORDER: KeysetOrder = [
  { field: 'createdAt', direction: 'desc', kind: 'date' },
  { field: 'id', direction: 'desc', kind: 'id' },
];

const BACKUP_SELECT = {
  id: true,
  filename: true,
  scope: true,
  trigger: true,
  status: true,
  label: true,
  sizeBytesEncrypted: true,
  checksumSha256: true,
  fileCount: true,
  appVersion: true,
  schemaMigrationName: true,
  errorMessage: true,
  createdById: true,
  sourceBackupId: true,
  startedAt: true,
  completedAt: true,
  createdAt: true,
} as const;

/** Serializes a BackupRecord row for the wire — BigInt has no native JSON representation. */
function serializeRecord<T extends { sizeBytesEncrypted: bigint | null }>(
  record: T
): Omit<T, 'sizeBytesEncrypted'> & { sizeBytesEncrypted: string | null } {
  return { ...record, sizeBytesEncrypted: record.sizeBytesEncrypted?.toString() ?? null };
}

/**
 * A preflight refusal written for the admin stays a 412 with its own text, after `prefix`. Any other
 * failure is a server fault whose text can carry paths, driver errors or pg_restore output: it goes
 * out as a 500 with the fixed `fallback`, and its own text reaches only the tRPC `onError` log,
 * through `cause` (#255).
 */
function preflightError(err: unknown, fallback: string, prefix = ''): TRPCError {
  if (err instanceof RestorePreconditionError) {
    return new TRPCError({ code: 'PRECONDITION_FAILED', message: `${prefix}${err.message}`, cause: err });
  }
  return new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: fallback, cause: err });
}

/** The end of a fixed answer whose cause is only in the tRPC `onError` log line. */
const DETAIL_IN_LOG = 'il dettaglio è nel log del server';

/** What the administrators read for each problem `signInProblemsAfterRestore` reports. */
const SIGN_IN_PROBLEM_TEXT: Record<SignInProblem, string> = {
  'strategy-unreadable': 'La strategia di accesso ripristinata manca, non è valida o non è leggibile su questa istanza.',
  'ldap-only-without-ldap': 'La strategia è ldap-only ma LDAP è disattivato: possono accedere solo gli amministratori con password locale.',
  'no-local-admin': 'Nessun amministratore attivo e approvato può accedere con una password locale.',
};

/** The warning when the check itself could not run: never read as "nothing to report". */
const SIGN_IN_CHECK_FAILED = 'Non è stato possibile controllare la configurazione di accesso ripristinata: verificala a mano.';

/**
 * Checks the sign-in configuration a restore brought back, unchecked (#200), and tells the
 * administrators. Reports, never corrects, and never fails the restore.
 *
 * @returns The warnings' texts, also for the caller: the restoring administrator may not be among
 *   the restored users the notice reaches.
 */
async function reportSignInProblems(ctx: Context): Promise<string[]> {
  let problems: SignInProblem[];
  try {
    problems = await signInProblemsAfterRestore(ctx.prisma);
  } catch (err) {
    ctx.logger.error({ err }, 'Restore: checking the restored sign-in configuration failed');
    return [SIGN_IN_CHECK_FAILED];
  }
  const warnings = problems.map(p => SIGN_IN_PROBLEM_TEXT[p]);
  if (warnings.length === 0) return warnings;
  ctx.logger.warn({ problems }, 'Restore: the restored sign-in configuration can keep administrators out');
  await noticeAdmins(ctx, 'sign-in configuration', { problems }, {
    category: 'SYSTEM',
    title: 'Accesso da verificare dopo il ripristino',
    message: `${warnings.join(' ')} Correggi le impostazioni di autenticazione prima di terminare la manutenzione.`,
    data: { type: 'restore_sign_in', problems },
  });
  return warnings;
}

/**
 * Tells the administrators that the backup's storage settings differed from this instance's, which
 * the restore kept (#311). Reports, never fails the restore.
 *
 * @returns The warning's text for the caller, or `null` when the settings matched.
 */
async function reportStorageDifferences(ctx: Context, keys: string[]): Promise<string | null> {
  if (keys.length === 0) return null;
  const warning =
    `Il backup aveva impostazioni di storage diverse da questa istanza (${keys.join(', ')}): sono state mantenute quelle dell'istanza. ` +
    'Se i file del backup si trovano in un altro storage, reinserisci le impostazioni in Impostazioni → Storage prima di terminare la manutenzione.';
  ctx.logger.warn({ keys }, "Restore: the backup's storage settings differed from this instance's; the instance's were kept");
  await noticeAdmins(ctx, 'storage settings', { keys }, {
    category: 'SYSTEM',
    title: 'Storage da verificare dopo il ripristino',
    message: warning,
    data: { type: 'restore_storage', keys },
  });
  return warning;
}

/**
 * Tells the administrators how a restore that ended every session went: their tabs were
 * signed out, so the answer alone may reach nobody. `completed` false: the restore failed after
 * `pg_restore` committed. Each administrator reads the backup's instant in their own zone. Reports,
 * never fails the restore.
 */
async function noticeRestoreOutcome(
  ctx: Context,
  completed: boolean,
  backup: { completedAt: Date | null; createdAt: Date },
  neutralized: NeutralizationReport | undefined
): Promise<void> {
  const [title, type, tail] = completed
    ? ['Ripristino completato', 'restore_completed', ". Tutte le sessioni sono state chiuse; l'istanza resta in manutenzione " +
      'finché non la termini.' + (neutralized ? ' Impostazioni esterne di produzione rimosse.' : '')]
    : ['Ripristino incompleto', 'restore_incomplete', ', ma alcuni passi successivi non sono terminati (elenco backup, ' +
      "impostazioni di storage o file). Tutte le sessioni sono state chiuse; l'istanza resta in manutenzione: controlla " +
      'il log del server prima di terminarla.'];
  try {
    const admins = await ctx.prisma.user.findMany({ where: APPROVED_ADMIN_WHERE, select: { id: true, timezone: true } });
    let notified = false;
    for (const [timeZone, group] of await groupByTimeZone(ctx.prisma, admins, ctx.logger)) {
      const when = formatInstant(backup.completedAt ?? backup.createdAt, timeZone, {
        day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
      }, DEFAULT_LOCALE);
      const message = `Il database è stato ripristinato dal backup del ${when}${tail}`;
      notified = (await bulkNotify(ctx.prisma, group.map(a => a.id), { category: 'SYSTEM', title, message, data: { type } })) || notified;
    }
    if (!notified) ctx.logger.warn('Restore: no administrator received the outcome notice');
  } catch (err) {
    ctx.logger.error({ err }, 'Restore: the outcome notice could not be written');
  }
}

/** Sends a restore's notice to the administrators: a failure is logged, never fails the restore. */
async function noticeAdmins(
  ctx: Context,
  about: string,
  logFields: Record<string, unknown>,
  notice: Parameters<typeof notifyAdmins>[1]
): Promise<void> {
  try {
    const notified = await notifyAdmins(ctx.prisma, notice);
    if (!notified) ctx.logger.warn(logFields, `Restore: no administrator received the ${about} notice`);
  } catch (err) {
    ctx.logger.error({ err }, `Restore: notifying the administrators of the ${about} failed`);
  }
}

/**
 * The restore is sent alone (#311): a batch could carry a write the restore would then wait for, in
 * its own request. The web sends it unbatched (`SOLE_REQUEST_PROCEDURES`).
 */
const aloneInRequest = t.middleware(({ ctx, path, next }) => {
  // A test caller has no URL.
  if (trpcProceduresOf(ctx.req.url ?? '').length > 1) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: `${path} must be sent alone, not in a batch` });
  }
  return next();
});

/** How long a restore waits for the writes other requests have in flight before it closes (#311). */
const WRITES_WAIT_MS = 60_000;

/** A restore refused because writes other requests started still run after `WRITES_WAIT_MS`. */
const WRITES_STILL_RUNNING = `Altre modifiche sono ancora in corso dopo ${WRITES_WAIT_MS / 1000} secondi: ripristino annullato, l'istanza resta aperta. Riprova tra qualche minuto.`;

/** The fixed answer of a toolchain check (pg_dump, pg_restore, the server's version) that failed for a reason other than a refusal. */
const TOOLCHAIN_CHECK_FAILED = `Controllo di compatibilità di pg_dump e pg_restore non riuscito: ${DETAIL_IN_LOG}`;

/** The prefix of a staging failure's answer, a refusal's text or the fixed fallback after it. */
const NOT_RESTORABLE = 'Backup non ripristinabile: ';

export const backupRouter = router({
  /**
   * Lists backups, newest first, with cursor-based pagination.
   *
   * @auth {maintenance:read}
   * @input Optional `{ limit?, cursor? }` — defaults to 50 items, no cursor (first page).
   * @output `{ items: BackupRecord[], nextCursor: string | null, hasMore: boolean }` — serialized
   * records (BigInt sizes as strings), keyset paged (`keysetPage`).
   */
  list: protectedProcedure
    .use(requirePermission('maintenance:read'))
    .input(BackupListInputSchema.prefault({}))
    .query(async ({ ctx, input }) => {
      const page = await keysetPage(
        BACKUP_ORDER,
        input,
        {},
        q => ctx.prisma.backupRecord.findMany({ ...q, select: BACKUP_SELECT }),
      );
      return { ...page, items: page.items.map(serializeRecord) };
    }),

  /**
   * Returns a single backup's current state — polled by `scripts/rc-prod-clone.ts` to wait for a
   * job to finish (the backup page polls `list` instead).
   *
   * @auth {maintenance:read}
   * @input `{ id: string }` — the backup record id.
   * @output The serialized `BackupRecord`, or `NOT_FOUND` if it doesn't exist.
   */
  getById: protectedProcedure
    .use(requirePermission('maintenance:read'))
    .input(BackupIdSchema)
    .query(async ({ ctx, input }) => {
      const record = await ctx.prisma.backupRecord.findUnique({
        where: { id: input.id },
        select: BACKUP_SELECT,
      });
      if (!record) throw new TRPCError({ code: 'NOT_FOUND', message: 'Backup non trovato' });
      return serializeRecord(record);
    }),

  /**
   * Prepares a passphrase-protected, instance-portable export package (`.lukebak`) for a
   * completed backup: unwraps its DEK with the server master key, re-wraps it with a key derived
   * from the given passphrase (Argon2id), and mints a signed token embedding that re-wrapped
   * envelope so `/download/backup/:id/export` can stream the package without hitting the DB
   * again. The passphrase itself is never persisted or included in the token.
   *
   * @auth {maintenance:backup_export}
   * @input `{ id: string, passphrase: string }` — backup id and the export passphrase.
   * @output `{ token, filename }` — signed export token and the `.lukebak` filename.
   */
  prepareExport: protectedProcedure
    .use(requirePermission('maintenance:backup_export'))
    .input(BackupExportInputSchema)
    .mutation(async ({ ctx, input }) => {
      const record = await ctx.prisma.backupRecord.findUnique({ where: { id: input.id } });
      if (!record || record.status !== 'COMPLETED' || !record.filename) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Backup non trovato o non completato' });
      }
      if (!record.ivHex || !record.authTagHex || !record.wrappedDekHex || !record.checksumSha256) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Metadati crittografici del backup mancanti' });
      }

      const dek = unwrapDek(record.wrappedDekHex);
      const passphraseWrapped = await wrapDekWithPassphrase(dek, input.passphrase);

      const header: BackupExportHeader = {
        version: 1,
        backupId: record.id,
        scope: record.scope,
        algorithm: 'aes-256-gcm',
        kdf: 'argon2id',
        passphraseWrapped,
        bodyIvHex: record.ivHex,
        bodyAuthTagHex: record.authTagHex,
        checksumSha256: record.checksumSha256,
        sizeBytesEncrypted: record.sizeBytesEncrypted?.toString() ?? '0',
        appVersion: record.appVersion,
        schemaMigrationName: record.schemaMigrationName,
        createdAt: (record.completedAt ?? record.createdAt).toISOString(),
      };

      const token = signExportToken({ bucket: 'backups', key: record.filename, header });

      await logAudit(ctx, {
        action: 'BACKUP_EXPORT',
        targetType: 'BackupRecord',
        targetId: record.id,
        result: 'SUCCESS',
        metadata: { scope: record.scope },
      });

      return { token, filename: `${record.id}.lukebak` };
    }),

  /**
   * Classifies a backup's schema against this instance's current one (SAME/OLDER/NEWER_OR_UNKNOWN)
   * — the frontend uses this to decide which of the three restore-dialog branches to show before
   * the admin even attempts anything.
   *
   * @auth {maintenance:read}
   * @input `{ id: string }` — the backup record id.
   * @output Compatibility classification plus `backupSchemaMigrationName`.
   */
  checkRestoreCompatibility: protectedProcedure
    .use(requirePermission('maintenance:read'))
    .input(BackupIdSchema)
    .query(async ({ ctx, input }) => {
      const target = await ctx.prisma.backupRecord.findUnique({
        where: { id: input.id },
        select: { schemaMigrationName: true },
      });
      if (!target) throw new TRPCError({ code: 'NOT_FOUND', message: 'Backup non trovato' });

      const compat = await classifySchemaCompatibility(ctx.prisma, target.schemaMigrationName);
      return { ...compat, backupSchemaMigrationName: target.schemaMigrationName };
    }),

  /**
   * Triggers a manual backup. Returns immediately with the record id (status PENDING);
   * the job itself runs in the background.
   *
   * @auth {maintenance:backup_create}
   * @input `{ scope, label? }` — backup scope and optional label.
   * @output `{ id: string }` — the new (pending) backup record's id.
   */
  create: protectedProcedure
    .use(requirePermission('maintenance:backup_create'))
    .input(BackupCreateInputSchema)
    .use(withIdempotency())
    .mutation(async ({ ctx, input }) => {
      // Held until the background job ends; released here only if the job never started.
      const release = claimBackupWork();
      let started = false;
      try {
        const record = await createPendingBackupRecord(ctx.prisma, {
          scope: input.scope,
          trigger: 'MANUAL',
          createdById: ctx.session.user.id,
          label: input.label,
        }, release);

        // Fire-and-forget: runBackupJob never throws, it captures every error in the record itself.
        // nosemgrep: luke-detached-work -- backup work: claimed by claimBackupWork until it settles (a restore is refused meanwhile), which owns its records
        void runBackupJob({
          prisma: ctx.prisma,
          backupId: record.id,
          scope: input.scope,
          logger: ctx.logger,
        }).finally(release);
        started = true;

        await logAudit(ctx, {
          action: 'BACKUP_CREATE',
          targetType: 'BackupRecord',
          targetId: record.id,
          result: 'SUCCESS',
          metadata: { scope: input.scope, trigger: 'MANUAL' },
        });

        return { id: record.id };
      } finally {
        if (!started) release();
      }
    }),

  /**
   * Runs the migration bridge on a backup classified `OLDER`: creates a disposable temp database,
   * restores the old backup into it, snapshots it (`PRE_MIGRATION_SAFETY`), applies the missing
   * migrations there, and saves the result as a new `MIGRATED` backup. Never touches this
   * instance's real database. Fire-and-forget like `create` — the bridge can take minutes (restore
   * + dump + migrate + dump again), so the mutation returns immediately with the new backup's id
   * (status PENDING) and the frontend polls `list` for progress, same as any other backup job.
   *
   * @auth {maintenance:backup_restore}
   * @input `{ id: string }` — the source backup record id.
   * @output `{ id: string }` — the new `MIGRATED` backup record's id (status PENDING).
   */
  runMigrationBridge: protectedProcedure
    .use(requirePermission('maintenance:backup_restore'))
    .input(RunMigrationBridgeInputSchema)
    .use(withIdempotency())
    .mutation(async ({ ctx, input }) => {
      // Held until the background job ends, its failure included: it names its temporary database
      // and directory after the source backup. Taken before the reads, so a restore cannot start
      // between them; released here only if the job never started.
      const release = claimBackupWork({ id: `bridge:${input.id}`, busy: 'Il migration bridge di questo backup è già in corso' });
      let started = false;
      try {
        const target = await ctx.prisma.backupRecord.findUnique({ where: { id: input.id } });
        if (!target || target.status !== 'COMPLETED') {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Backup non trovato o non completato' });
        }
        if (!target.ivHex || !target.authTagHex || !target.wrappedDekHex) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Metadati crittografici del backup mancanti' });
        }

        // Always re-validates server-side, never trust the classification shown to the client.
        const compat = await classifySchemaCompatibility(ctx.prisma, target.schemaMigrationName);
        if (compat.classification !== 'OLDER' || !target.schemaMigrationName || !compat.currentSchemaMigrationName) {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'Questo backup non ha uno schema più vecchio di quello corrente: il migration bridge non si applica.',
          });
        }

        // Same pg_restore, same skew — the bridge restores into a temp database on this same server.
        try {
          await assertPgToolchainCompatible(ctx.prisma);
        } catch (err) {
          throw preflightError(err, TOOLCHAIN_CHECK_FAILED);
        }

        const migrated = await createPendingBackupRecord(ctx.prisma, {
          scope: 'DB',
          trigger: 'MIGRATED',
          createdById: ctx.session.user.id,
          sourceBackupId: target.id,
        }, release);

        // Fire-and-forget: runMigrationBridgeJob never throws, it captures every error in the record itself.
        // nosemgrep: luke-detached-work -- backup work: claimed by claimBackupWork until it settles (a restore is refused meanwhile), which owns its records
        void runMigrationBridgeJob({
          prisma: ctx.prisma,
          migratedBackupId: migrated.id,
          sourceBackup: {
            id: target.id,
            filename: target.filename,
            ivHex: target.ivHex,
            authTagHex: target.authTagHex,
            wrappedDekHex: target.wrappedDekHex,
            schemaMigrationName: target.schemaMigrationName,
          },
          pendingMigrations: compat.pendingMigrations,
          currentSchemaMigrationName: compat.currentSchemaMigrationName,
          createdById: ctx.session.user.id,
          logger: ctx.logger,
          owner: release,
        })
          .finally(release)
          // The job records its own errors; a rejection left is one that could not be recorded.
          .catch((err: unknown) => ctx.logger.error({ err, migratedBackupId: migrated.id }, 'Migration bridge job failed unrecorded'));
        started = true;

        await logAudit(ctx, {
          action: 'BACKUP_MIGRATION_BRIDGE',
          targetType: 'BackupRecord',
          targetId: target.id,
          result: 'SUCCESS',
          metadata: { migratedBackupId: migrated.id, migrationsApplied: compat.pendingMigrations.length },
        });

        return { id: migrated.id };
      } finally {
        if (!started) release();
      }
    }),

  /**
   * Deletes a backup: removes the encrypted blob + sidecar from storage, then the DB record.
   *
   * @auth {maintenance:backup_delete}
   * @input `{ id: string }` — the backup record id.
   * @output `{ success: true }`
   */
  delete: protectedProcedure
    .use(requirePermission('maintenance:backup_delete'))
    .input(BackupIdSchema)
    .mutation(async ({ ctx, input }) => {
      // A restore puts back the inventory it copied aside: a row deleted meanwhile would return
      // without its file.
      const release = claimBackupWork();
      try {
        const record = await ctx.prisma.backupRecord.findUnique({ where: { id: input.id } });
        if (!record) throw new TRPCError({ code: 'NOT_FOUND', message: 'Backup non trovato' });

        // Only a record that has ended (#349): a running job would upload its file after the row is gone.
        // `COMPLETED` and `FAILED` are final, so what was read holds to the end.
        if (isUnfinishedBackup(record.status)) {
          throw new TRPCError({ code: 'CONFLICT', message: 'Il backup è ancora in corso: riprova quando è terminato' });
        }

        // By id, whatever `filename` says: a job cut before it completed may have uploaded its file.
        const provider = await getStorageProvider(ctx.prisma);
        await deleteBackupBlob(provider, record.id).catch((err: unknown) => {
          // Best-effort: the row goes anyway; the file stays in storage, unlisted.
          ctx.logger.warn({ err, backupId: record.id }, 'Backup delete: file not removed from storage');
        });
        await ctx.prisma.backupRecord.delete({ where: { id: input.id } });

        await logAudit(ctx, {
          action: 'BACKUP_DELETE',
          targetType: 'BackupRecord',
          targetId: input.id,
          result: 'SUCCESS',
          metadata: { scope: record.scope, filename: record.filename },
        });

        return { success: true };
      } finally {
        release();
      }
    }),

  /**
   * Restores the database (and optionally storage files) from a completed backup.
   * Always creates a PRE_RESTORE_SAFETY snapshot first — if that fails, the restore is
   * aborted before anything is touched.
   *
   * @auth {maintenance:backup_restore}
   * @input `{ id: string, preserveAuditLog: boolean, restoreFiles: boolean }`
   * @output `{ success: true, safetySnapshotId: string, neutralized?: { removedKeys, copiedKeys, clearedTables },
   *   authWarnings: string[], storageWarning: string | null }` —
   *   `neutralized` on a non-production instance only; `authWarnings`: the texts of the sign-in problems
   *   of the restored configuration (`signInProblemsAfterRestore`), also sent to the administrators (#200),
   *   preceded by a warning when the maintenance state could not be written back yet (#308);
   *   `storageWarning`: set when the backup's storage settings differed from this instance's, which the
   *   restore kept, also sent to the administrators (#311)
   */
  restore: protectedProcedure
    .use(requirePermission('maintenance:backup_restore'))
    .use(aloneInRequest)
    .input(BackupRestoreInputSchema)
    .mutation(async ({ ctx, input }) => {
      // Alone (#248, #308, #311), from its first read to its last cleanup: no other restore, no backup
      // work, and no other work once what was running has ended (up to a minute). The reads below can
      // fail while another restore's pg_restore reloads the tables, so the guard comes first. Its own
      // safety snapshot runs inside it.
      const release = await claimRestore();
      try {
        // An earlier restore's pending steps come first (#311): a restart completes them, or the admin.
        assertStorageNotHeld();

        const target = await ctx.prisma.backupRecord.findUnique({ where: { id: input.id } });
        if (!target || target.status !== 'COMPLETED') {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Backup non trovato o non completato' });
        }
        if (!target.ivHex || !target.authTagHex || !target.wrappedDekHex) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Metadati crittografici del backup mancanti' });
        }

        // A backup with a schema different from the current one can leave the DB in an inconsistent
        // state after pg_restore --clean (missing/unexpected columns, unknown enums). SAME proceeds as
        // usual; OLDER must first be brought to the current schema via the migration bridge;
        // NEWER_OR_UNKNOWN is a hard block with no bypass (migrations are forward-only, going backward
        // would mean inventing legitimately deleted data).
        const compat = await classifySchemaCompatibility(ctx.prisma, target.schemaMigrationName);
        if (compat.classification !== 'SAME') {
          const message = compat.classification === 'NEWER_OR_UNKNOWN'
            ? `Schema del backup ("${target.schemaMigrationName}") più recente o sconosciuto rispetto a quello corrente ("${compat.currentSchemaMigrationName}"). Aggiorna questa istanza a una versione ≥ di quella del backup, poi riprova.`
            : `Schema del backup ("${target.schemaMigrationName}") più vecchio di quello corrente ("${compat.currentSchemaMigrationName}"). Usa prima "Applica migrazioni", poi ripristina il risultato.`;
          throw new TRPCError({ code: 'PRECONDITION_FAILED', message });
        }

        // Before anything irreversible: a pg_restore whose major differs from the server's aborts on
        // its own prologue. Caught here, that costs nothing; caught inside applyStagedRestore it would
        // already have taken a safety snapshot and put the instance into Maintenance Mode.
        try {
          await assertPgToolchainCompatible(ctx.prisma);
        } catch (err) {
          throw preflightError(err, TOOLCHAIN_CHECK_FAILED);
        }

        // Once the database is restored, the restoring administrator may not be among its users (an
        // RC's own admin, a fresh one on a recovery server): the audit row's foreign key would refuse
        // them and fail a restore that completed. Their username is recorded instead (#200).
        let actorGone = false;
        const restoringActorGone = async () => {
          const actor = await ctx.prisma.user.findUnique({ where: { id: ctx.session.user.id }, select: { id: true } })
            .catch((err: unknown) => {
              ctx.logger.warn({ err }, 'Restore: could not check whether the restoring user still exists; auditing by username');
              return null;
            });
          return actor === null;
        };
        const auditRestore = (params: AuditParams) => logAudit(actorGone ? { ...ctx, session: null } : ctx, params);

        /** The audit row of a restore that did not complete: a stable code, never the caught message. */
        const auditRestoreFailure = (errorCode: string) => auditRestore({
          action: 'BACKUP_RESTORE',
          targetType: 'BackupRecord',
          targetId: target.id,
          result: 'FAILURE',
          metadata: {
            preserveAuditLog: input.preserveAuditLog,
            restoreFiles: input.restoreFiles,
            errorCode,
            username: actorGone ? ctx.session.user.username : undefined,
          },
        });

        // Download, decrypt, unpack and verify the archive before anything else. All of it is
        // non-destructive, and it is where a backup written by an incompatible pg_dump is caught —
        // so an unreadable backup costs a temp directory instead of leaving the instance in
        // Maintenance Mode with a safety snapshot taken for a restore that never had a chance.
        let staged: StagedRestore;
        try {
          staged = await stageBackupArchive({
            prisma: ctx.prisma,
            filename: target.filename,
            ivHex: target.ivHex,
            authTagHex: target.authTagHex,
            wrappedDekHex: target.wrappedDekHex,
            restoreFiles: input.restoreFiles,
            logger: ctx.logger,
          });
        } catch (err) {
          const error = preflightError(err, `${NOT_RESTORABLE}${DETAIL_IN_LOG}`, NOT_RESTORABLE);
          // The code the client gets: a refusal or a server fault. The message stays out of the
          // audit trail — it can carry paths or pg_restore output — and reaches the server log.
          await auditRestoreFailure(toErrorCode(error));
          throw error;
        }

        // Everything from here on owns the staged working directory: a full decrypted copy of the
        // backup on local disk. The safety snapshot, the maintenance write and the audit writes can
        // all throw, and none of them is a reason to leave gigabytes behind under ~/.luke.
        try {
          // The lockdown activated below, before the database is touched; also written into a
          // neutralized copy.
          const maintenanceState: MaintenanceModeState = {
            status: 'ACTIVE',
            scheduledAt: null,
            activatedAt: new Date().toISOString(),
            message: 'Ripristino database in corso',
            forceLogout: true,
            warningLeadMinutes: [],
            warningsSent: [],
            activatedByUserId: ctx.session.user.id,
            notifyByEmail: false,
          };

          // A non-production instance never writes production's outbound settings (#200): the live
          // restore uses a neutralized copy, prepared before anything live is touched.
          let neutralized: NeutralizationReport | undefined;
          if (instanceRole() === 'non-production') {
            try {
              ({ staged, neutralized } = await neutralizeStagedRestore({
                prisma: ctx.prisma, staged, maintenance: maintenanceState, logger: ctx.logger,
              }));
            } catch (err) {
              ctx.logger.error({ err }, 'Restore: neutralizing the staged copy failed; nothing live was touched');
              await auditRestoreFailure('INTERNAL_SERVER_ERROR');
              throw new TRPCError({
                code: 'INTERNAL_SERVER_ERROR',
                // The usual causes, never the caught text: the CREATEDB privilege and disk space.
                message: `Restore annullato prima di toccare il database (verifica il privilegio CREATEDB e lo spazio su disco): ${DETAIL_IN_LOG}`,
                cause: err,
              });
            }
          }

          // Closed in memory first (#308): from here only maintenance roles are signed in, whatever the
          // stored state says while `pg_restore` replaces it.
          holdRestoreLockdown(maintenanceState);
          let writtenBack = true;
          let tail: RestoreTailResult;
          // Assigned once the close is stored, before `phase` moves past 'closed'.
          let safetySnapshotId: string;
          // How far it got (#311): 'open' until the close is stored; the outcome of a later failure is
          // read from the database, not from where it threw.
          let phase: 'open' | 'closed' | RestorePhase = 'open';
          const stashSchema = newAuditStageSchema();
          // On the API's volume from the persisted close until an admin ends maintenance: a restart
          // comes back closed and tells what this restore left (#311).
          let marker: RestoreMarker = {
            version: 1,
            restoreId: ctx.traceId,
            phase: 'closed',
            stashSchema,
            safetySnapshotId: null,
            backupId: target.id,
            imageMigrationName: null, // read below, where a failure releases the lockdown
            preserveAuditLog: input.preserveAuditLog,
            restoreFiles: input.restoreFiles,
            maintenance: maintenanceState,
            username: ctx.session.user.username,
          };
          const markPhase = async (next: RestoreMarkerPhase) => {
            marker = { ...marker, phase: next, safetySnapshotId };
            await writeRestoreMarker(marker);
          };
          const stateOfFailure = async (): Promise<RestoreState> => {
            if (phase === 'closed') return 'unchanged';
            if (phase === 'replaying') return 'restored';
            const state = await readRestoreState(ctx.prisma, { stashSchema, safetySnapshotId })
              .catch((err: unknown) => {
                ctx.logger.error({ err }, 'Restore: could not read where the failed restore left the database');
                return 'unknown' as const;
              });
            // The database may hold the backup's storage settings, as after a crash: storage held and
            // maintenance kept until a restart completes the tail or an admin follows the procedure.
            holdStorageForState(state);
            return state;
          };
          try {
            // The writes other requests already have in flight land before the close (#311).
            if (!(await writesSettled(WRITES_WAIT_MS))) {
              await auditRestoreFailure('CONFLICT');
              throw new TRPCError({ code: 'CONFLICT', message: WRITES_STILL_RUNNING });
            }

            // The marker before the first persisted change: without it, a crash would reopen on whatever
            // the restore left.
            try {
              marker = { ...marker, imageMigrationName: await imageLatestMigration() };
              await writeRestoreMarker(marker);
            } catch (err) {
              ctx.logger.error({ err, path: restoreMarkerPath() }, 'Restore: the restore marker could not be prepared or written; nothing was touched');
              // Before the audit row, which can fail too: left behind, it would close the next start.
              await discardRestoreMarker(marker.restoreId).catch((discardErr: unknown) => {
                ctx.logger.error({ err: discardErr, path: restoreMarkerPath() }, 'Restore: could not confirm the removal of the refused restore\'s marker');
              });
              await auditRestoreFailure('INTERNAL_SERVER_ERROR');
              throw new TRPCError({
                code: 'INTERNAL_SERVER_ERROR',
                message: `Restore annullato prima di toccare il database: ${DETAIL_IN_LOG}`,
                cause: err,
              });
            }

            // The close, persisted: maintenance ACTIVE, non-admins signed out. It stays ACTIVE after the
            // restore completes too, until an admin ends it. From here every exit goes through the
            // write-back below and leaves the instance closed (#311).
            phase = 'closed';
            await writeMaintenanceState(ctx.prisma, maintenanceState);
            await forceLogoutNonAdmins(ctx.prisma);
            await logAudit(ctx, {
              action: 'MAINTENANCE_MODE_ACTIVATED',
              targetType: 'MaintenanceMode',
              result: 'SUCCESS',
              metadata: { trigger: 'RESTORE', forceLogout: true },
            });

            // Mandatory safety snapshot, taken closed: no other role's write reaches it or follows it
            // (maintenance roles' own writes are an accepted residual, #311).
            // No owner: created and finished inside the restore, while the backup tick, its reaper, is refused.
            const safety = await createPendingBackupRecord(ctx.prisma, {
              scope: 'DB',
              trigger: 'PRE_RESTORE_SAFETY',
              createdById: ctx.session.user.id,
            }, null);
            safetySnapshotId = safety.id;
            await runBackupJob({ prisma: ctx.prisma, backupId: safety.id, scope: 'DB', logger: ctx.logger });
            const safetyResult = await ctx.prisma.backupRecord.findUnique({
              where: { id: safety.id },
              select: { status: true },
            });
            if (safetyResult?.status !== 'COMPLETED') {
              throw new TRPCError({
                code: 'INTERNAL_SERVER_ERROR',
                // The snapshot's own error is on its row in the backup list, for the admin (#223, #255).
                message: 'Snapshot di sicurezza pre-restore fallito, restore annullato: il dettaglio è nella sua riga in elenco',
              });
            }

            tail = await applyStagedRestore({
              prisma: ctx.prisma,
              staged,
              stashSchema,
              onPhase: async next => {
                phase = next;
                await markPhase(next);
              },
              maintenance: maintenanceState,
              preserveAuditLog: input.preserveAuditLog,
              restoreFiles: input.restoreFiles,
              logger: ctx.logger,
            });
            // Not a reason to fail a completed restore: a restart then reads the state from the database.
            await markPhase('finished').catch((err: unknown) => {
              ctx.logger.error({ err }, 'Restore: the restore marker was not moved to finished');
            });
          } catch (err) {
            if (phase === 'open') throw err;
            const state = await stateOfFailure();
            const outcome: RestoreOutcome = state === 'unchanged' ? 'closed-unchanged' : 'closed-restored-incomplete';
            // `pg_restore` may have brought the backup's session versions back: every earlier session
            // ends now, whether or not the tail ran here, and the outcome reaches the
            // administrators as a notice, since their tabs are signed out too.
            if (state !== 'unchanged') {
              await endEverySessionNow(ctx.prisma, ctx.logger);
              await noticeRestoreOutcome(ctx, false, target, neutralized);
            }
            actorGone = await restoringActorGone();
            // The restore's own error is what the admin needs: a failing audit row must not replace it.
            await auditRestoreFailure(toErrorCode(err)).catch((auditErr: unknown) => {
              ctx.logger.error({ err: auditErr }, 'Restore: could not audit the failed restore');
            });
            // Its outcome recorded, the marker says what a restart and the entrypoint need (#311): an
            // `applying` left on an unchanged database would refuse the next image for nothing.
            if (state === 'unchanged' && marker.phase === 'applying') {
              await markPhase('closed').catch((markErr: unknown) => {
                ctx.logger.error({ err: markErr }, 'Restore: the restore marker was not moved back to closed');
              });
            }
            ctx.logger.error({ outcome, phase, stashSchema }, 'Restore: failed after closing the instance');
            throw new RestoreFailedError(outcome, {
              message: err instanceof TRPCError ? err.message : `Restore fallito: ${DETAIL_IN_LOG}`,
              cause: err,
            });
          } finally {
            if (phase !== 'open') {
              // The database may have been rewritten: every in-memory copy of its data is forgotten
              // (`restoreResets.ts`). First and unconditionally, so a failed write-back below cannot skip it.
              await runRestoreResets(ctx.prisma, ctx.logger);

              // `pg_restore` overwrote both halves of the lockdown with the snapshot's copy: the
              // maintenance state in `app_configs` and `users.tokenVersion` (rolled back to before the
              // force-logout, so every revoked non-admin JWT is valid again). Re-assert both — on the
              // failure path above all, which is exactly when the instance must not reopen. Never
              // throws: on failure the lockdown holds and the write-back is retried until it succeeds.
              writtenBack = await writeBackRestoreLockdown(ctx.prisma, ctx.logger);
            }
            releaseRestoreLockdown();
          }

          // Before the audit row, which can fail the call: the restore has happened either way.
          const authWarnings = await reportSignInProblems(ctx);
          const storageWarning = await reportStorageDifferences(ctx, tail.storageKeysDiffering);
          await noticeRestoreOutcome(ctx, true, target, neutralized);
          if (!writtenBack) {
            authWarnings.unshift(
              `Ripristino completato, ma l'istanza non è stata richiusa: nuovo tentativo ogni ${WRITE_BACK_RETRY_MS / 1000} secondi, controlla il log del server`
            );
          }
          actorGone = await restoringActorGone();
          await auditRestore({
            action: 'BACKUP_RESTORE',
            targetType: 'BackupRecord',
            targetId: target.id,
            result: 'SUCCESS',
            metadata: {
              preserveAuditLog: input.preserveAuditLog,
              restoreFiles: input.restoreFiles,
              safetySnapshotId,
              username: actorGone ? ctx.session.user.username : undefined,
            },
          });

          return { success: true, safetySnapshotId, neutralized, authWarnings, storageWarning };
        } finally {
          await discardStagedRestore(staged, ctx.logger);
        }
      } finally {
        release();
      }
    }),

  /**
   * Returns the current automatic-backup schedule + retention settings, with defaults
   * filled in for any AppConfig key that hasn't been set yet.
   *
   * @auth {maintenance:read}
   * @input None
   * @output Schedule/retention settings: `{ enabled, dailyTime, scope, retentionDays,
   * retentionMinCount, notifyOnFailure }`; `scope` is `null` when the stored one is not a scope
   * (`BackupScheduleSettings`).
   */
  getScheduleConfig: protectedProcedure
    .use(requirePermission('maintenance:read'))
    .query(({ ctx }) => getBackupScheduleSettings(ctx.prisma)),

  /**
   * Updates the automatic-backup schedule + retention settings in AppConfig.
   *
   * @auth {maintenance:update}
   * @input `{ enabled, dailyTime, scope, retentionDays, retentionMinCount, notifyOnFailure }`
   * @output `{ success: true }`
   */
  updateScheduleConfig: protectedProcedure
    .use(requirePermission('maintenance:update'))
    .input(BackupScheduleConfigSchema)
    .mutation(async ({ ctx, input }) => {
      // One change: a failure leaves the stored schedule as it was.
      await saveConfigs(ctx.prisma, [
        { key: 'backup.schedule.enabled', value: input.enabled.toString() },
        { key: 'backup.schedule.dailyTime', value: input.dailyTime },
        { key: 'backup.schedule.scope', value: input.scope },
        { key: 'backup.retentionDays', value: input.retentionDays.toString() },
        { key: 'backup.retentionMinCount', value: input.retentionMinCount.toString() },
        { key: 'backup.notifyOnFailure', value: input.notifyOnFailure.toString() },
      ]);

      await logAudit(ctx, {
        action: 'BACKUP_SCHEDULE_UPDATE',
        targetType: 'Config',
        result: 'SUCCESS',
        // Written out rather than spread: a spread hides the key names from `AuditMetadata`, so
        // adding a field to `BackupScheduleConfigSchema` would silently store it as `[REDACTED]`.
        metadata: {
          enabled: input.enabled,
          dailyTime: input.dailyTime,
          scope: input.scope,
          retentionDays: input.retentionDays,
          retentionMinCount: input.retentionMinCount,
          notifyOnFailure: input.notifyOnFailure,
        },
      });

      return { success: true };
    }),
});
