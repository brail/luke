
import { createHash, randomUUID } from 'node:crypto';

import { TRPCError } from '@trpc/server';
import pLimit from 'p-limit';
import { z } from 'zod';

import {
  createGoogleCalendarClient,
  desiredFunctionIds,
  functionsToWrite,
  GoogleCalendarUnreachableError,
  GoogleEventIdsExhaustedError,
  isRetryableGoogleError,
  syncMilestone,
  undesiredMappings,
  deleteEvent,
  listEvents,
  buildCalendarSummary,
  calendarToken,
  createCalendar,
  deleteCalendar,
  getGoogleIdentity,
  listOwnedCalendars,
  ownedByLuke,
  parseCalendarToken,
  calendarReachable,
  patchCalendar,
  syncCalendarAcl,
  googleErrorStatus,
  withRetry,
  type CalendarConfig,
  type GoogleEventMappingRecord,
  type ListedEvent,
  type MilestoneForSync,
  type SyncContext,
} from '@luke/calendar';
import { GOOGLE_CALENDARS_UNIT, GOOGLE_REBIND_UNIT, planningGroupName, toErrorMessage, type Role } from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { APPROVED_USER_WHERE } from '../lib/approvedUsers.js';
import { logAudit } from '../lib/auditLog.js';
import { runInBackground } from '../lib/backgroundWork.js';
import { restoreRefusal, tryClaimWork } from '../lib/backup/exclusion.js';
import { getConfig, getConfigOrDefault, prepareConfigWrite } from '../lib/configManager.js';
import { FOREIGN_KEYS, isForeignKeyViolation } from '../lib/error.js';
import { isMaintenanceActiveNow } from '../lib/maintenanceMode.js';
import { brandSeasonLabel, notifyAdmins, notifyDeduped, SYSTEM_FAILURE_DEDUP_MS } from '../lib/notifications.js';
import { withSchedulerLock } from '../lib/schedulerLock.js';

import { teamGrantsFunctionAndBrand } from './calendarAudience.service.js';
import { getUserAllowedIds, UNRESTRICTED_SCOPE_ROLES } from './context.service.js';


interface SyncLogger {
  info(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
}

// ─── Client factory ───────────────────────────────────────────────────────────

/** The stored credentials of one authentication mode; an absent key is `null`. */
export type StoredGoogleCredentials =
  | { authMode: 'oauth_user'; clientId: string | null; clientSecret: string | null; refreshToken: string | null }
  | { authMode: 'service_account'; serviceEmail: string | null; serviceKey: string | null; impersonateEmail: string | null };

/**
 * The client configuration for the stored Google settings, or null while a credential is missing.
 * The one mapping the sync and the settings connection test share (#223): a connection test that
 * passes authenticates as the sync does, impersonation included.
 */
export function toGoogleCalendarConfig(domain: string, stored: StoredGoogleCredentials): CalendarConfig | null {
  if (stored.authMode === 'oauth_user') {
    const { clientId, clientSecret, refreshToken } = stored;
    if (!clientId || !clientSecret || !refreshToken) return null;
    return { mode: 'oauth_user', clientId, clientSecret, refreshToken, workspaceDomain: domain };
  }
  const { serviceEmail, serviceKey, impersonateEmail } = stored;
  if (!serviceEmail || !serviceKey) return null;
  return {
    mode: 'service_account',
    serviceAccountEmail: serviceEmail,
    serviceAccountPrivateKey: serviceKey,
    workspaceDomain: domain,
    impersonateEmail: impersonateEmail || undefined,
  };
}

/**
 * Reads Google integration config from AppConfig and initialises the Google Calendar client.
 * Supports oauth_user and service_account authentication modes.
 *
 * Event sync needs `integrations.google.calendarSync.enabled` on. Work that keeps existing Google
 * calendars in line with Luke (reader reconcile, deleting purged calendars) passes
 * `requireSyncEnabled: false`: turning event sync off must not freeze who can read them.
 *
 * @returns The configured workspace domain, or null if the integration is disabled or misconfigured.
 */
export async function getConfiguredGoogleClient(
  prisma: PrismaClient,
  { requireSyncEnabled = true }: { requireSyncEnabled?: boolean } = {}
): Promise<{ domain: string } | null> {
  const [authMode, domain, enabled] = await Promise.all([
    getConfig(prisma, 'integrations.google.authMode'),
    getConfig(prisma, 'integrations.google.domain'),
    getConfigOrDefault(prisma, 'integrations.google.calendarSync.enabled'),
  ]);

  if (!domain || (requireSyncEnabled && !enabled)) return null;

  let config: CalendarConfig | null;
  if (authMode === 'oauth_user') {
    const [clientId, clientSecret, refreshToken] = await Promise.all([
      getConfig(prisma, 'integrations.google.oauth.clientId'),
      getConfig(prisma, 'integrations.google.oauth.clientSecret'),
      getConfig(prisma, 'integrations.google.oauth.refreshToken'),
    ]);
    config = toGoogleCalendarConfig(domain, { authMode: 'oauth_user', clientId, clientSecret, refreshToken });
  } else {
    const [serviceEmail, serviceKey, impersonateEmail] = await Promise.all([
      getConfig(prisma, 'integrations.google.serviceEmail'),
      getConfig(prisma, 'integrations.google.serviceKey'),
      getConfig(prisma, 'integrations.google.impersonateEmail'),
    ]);
    config = toGoogleCalendarConfig(domain, { authMode: 'service_account', serviceEmail, serviceKey, impersonateEmail });
  }
  if (!config) return null;

  createGoogleCalendarClient(config);
  return { domain };
}

// ─── Sync outcome (#223) ──────────────────────────────────────────────────────

/**
 * The Google operations whose last outcome is kept, one `IntegrationStatus` row each: event sync
 * (single events and calendar reconcile), reader reconcile, deletes, the calendar GC. Separate rows,
 * so the reader job's success every 10 minutes cannot hide a failing event sync.
 */
const GOOGLE_SYNC_OPERATIONS = ['events', 'readers', 'delete', 'cleanup'] as const;
type GoogleSyncOperation = (typeof GOOGLE_SYNC_OPERATIONS)[number];

const statusKey = (operation: GoogleSyncOperation) => `google-calendar:${operation}` as const;

const FAILURE_TITLES: Record<GoogleSyncOperation, string> = {
  events: 'Google Calendar: sincronizzazione eventi non riuscita',
  readers: 'Google Calendar: lettori dei calendari non aggiornati',
  delete: 'Google Calendar: eliminazioni non riuscite',
  cleanup: 'Google Calendar: pulizia dei calendari non riuscita',
};

const MAX_ERROR_LENGTH = 500;

/** What a pass did on Google: sent no request, succeeded, or failed (with its first error). */
type GoogleOutcome = 'none' | 'success' | { error: unknown };

function outcomeOf(failures: unknown[], calledGoogle: boolean): GoogleOutcome {
  if (failures.length > 0) return { error: failures[0] };
  return calledGoogle ? 'success' : 'none';
}

const rejectionsOf = (results: PromiseSettledResult<unknown>[]): unknown[] =>
  results.flatMap(r => (r.status === 'rejected' ? [r.reason] : []));

/**
 * Keeps the last outcome of `operation`: a success stores its time; a failure its time and message,
 * and tells the admins at most once per `SYSTEM_FAILURE_DEDUP_MS` and operation; 'none' stores
 * nothing. Never throws: a failed write or notice is logged, and the sync's own result stands.
 */
async function recordGoogleOutcome(
  prisma: PrismaClient,
  logger: SyncLogger,
  operation: GoogleSyncOperation,
  outcome: GoogleOutcome
): Promise<void> {
  if (outcome === 'none') return;
  const integration = statusKey(operation);
  const now = new Date();
  // The page and the notice show the same text.
  const message = outcome === 'success' ? null : toErrorMessage(outcome.error).slice(0, MAX_ERROR_LENGTH);
  const data = message === null ? { lastSuccessAt: now } : { lastErrorAt: now, lastError: message };
  try {
    await prisma.integrationStatus.upsert({ where: { integration }, create: { integration, ...data }, update: data });
  } catch (err) {
    logger.error({ err, integration }, 'Google Calendar: sync outcome not recorded');
  }
  if (message === null) return;

  await notifyDeduped(prisma, `google-sync:failure:${operation}`, SYSTEM_FAILURE_DEDUP_MS, () => notifyAdmins(prisma, {
    category: 'SYSTEM',
    title: FAILURE_TITLES[operation],
    message,
    link: '/settings/google',
    data: { type: 'google_sync_failure' },
  })).catch(err => logger.error({ err, operation }, 'Google Calendar: admins not told of a sync failure'));
}

/** Runs `work`; a throw is recorded as a failure of `operation`, then rethrown. */
async function failureRecorded<T>(
  prisma: PrismaClient,
  logger: SyncLogger,
  operation: GoogleSyncOperation,
  work: () => Promise<T>
): Promise<T> {
  try {
    return await work();
  } catch (err) {
    await recordGoogleOutcome(prisma, logger, operation, { error: err });
    throw err;
  }
}

/**
 * `getConfiguredGoogleClient` for `operation`. Only its `null` means "not configured": a
 * configuration it cannot read (an undecryptable credential) fails the operation.
 */
const googleClientFor = (
  prisma: PrismaClient,
  logger: SyncLogger,
  operation: GoogleSyncOperation,
  options?: { requireSyncEnabled?: boolean }
) => failureRecorded(prisma, logger, operation, () => getConfiguredGoogleClient(prisma, options));

/**
 * The last outcome of each Google operation that has one, in a fixed order, for the settings page.
 * An operation that has neither failed nor sent Google a request has no entry.
 */
export async function getGoogleSyncStatus(prisma: PrismaClient) {
  const rows = await prisma.integrationStatus.findMany({
    where: { integration: { in: GOOGLE_SYNC_OPERATIONS.map(statusKey) } },
  });
  return GOOGLE_SYNC_OPERATIONS.flatMap(operation => {
    const row = rows.find(r => r.integration === statusKey(operation));
    return row ? [{ operation, lastSuccessAt: row.lastSuccessAt, lastErrorAt: row.lastErrorAt, lastError: row.lastError }] : [];
  });
}

// ─── Owner tag (ADR-054) ──────────────────────────────────────────────────────

const OWNER_TAG_KEY = 'integrations.google.ownerTag';

/**
 * This instance's owner tag in Google, minted on first use. Concurrent first uses keep one tag:
 * the insert skips an existing row and every caller reads the stored one back. A mint writes a
 * system audit row and, when provisioned bindings already exist, tells the admins — expected once,
 * after the update that introduces the tag; otherwise the tag was lost. A stored value that is not
 * a UUID fails the caller and is never replaced: replacing it would disown Luke's calendars.
 */
export async function ensureGoogleOwnerTag(prisma: PrismaClient, logger: SyncLogger): Promise<string> {
  let stored = await getConfig(prisma, OWNER_TAG_KEY);
  if (stored === null) {
    const { key, value, encrypt } = prepareConfigWrite({ key: OWNER_TAG_KEY, value: randomUUID(), encrypt: false });
    // The tag and its audit row commit together; a concurrent first use inserts nothing.
    const minted = await prisma.$transaction(async tx => {
      const { count } = await tx.appConfig.createMany({ data: [{ key, value, isEncrypted: encrypt }], skipDuplicates: true });
      if (count === 0) return false;
      await logAudit({ prisma, logger }, {
        action: 'CONFIG_UPSERT', targetType: 'Config', targetId: OWNER_TAG_KEY, result: 'SUCCESS',
        metadata: { key: OWNER_TAG_KEY, isEncrypted: encrypt },
      }, { tx });
      return true;
    });
    if (minted) await ownerTagMinted(prisma, logger);
    stored = await getConfig(prisma, OWNER_TAG_KEY);
  }
  const parsed = z.uuid().safeParse(stored);
  if (!parsed.success) throw new Error(`${OWNER_TAG_KEY} is stored but is not a UUID; it is not replaced`);
  return parsed.data;
}

/** Tells the admins of a tag minted while provisioned calendars exist: expected once, after the update that introduces it. */
async function ownerTagMinted(prisma: PrismaClient, logger: SyncLogger): Promise<void> {
  if ((await prisma.googleCalendarBinding.count({ where: { isProvisioned: true } })) === 0) return;
  logger.warn({}, 'Google Calendar: owner tag minted while provisioned calendars exist');
  await notifyDeduped(prisma, 'google-owner-tag:minted', SYSTEM_FAILURE_DEDUP_MS, () => notifyAdmins(prisma, {
    category: 'SYSTEM',
    title: 'Google Calendar: nuovo identificativo di istanza',
    message: 'Luke ha creato un nuovo identificativo per i calendari Google mentre esistono calendari già collegati. '
      + "È previsto una sola volta, dopo l'aggiornamento che lo introduce; in seguito significa che quello precedente "
      + 'è andato perso, ad esempio con un ripristino.',
    link: '/settings/google',
    data: { type: 'google_owner_tag_minted' },
  })).catch(err => logger.error({ err }, 'Google Calendar: admins not told of a new owner tag'));
}

// ─── Milestone mapping ────────────────────────────────────────────────────────

type MilestoneRow = {
  id: string;
  title: string;
  description: string | null;
  startAt: Date;
  endAt: Date | null;
  allDay: boolean;
  cancelledAt: Date | null;
  publishExternally: boolean;
  visibilities: { functionId: string }[];
  planningGroup: { name: string | null };
};

function mapMilestone(m: MilestoneRow): MilestoneForSync {
  return {
    id: m.id,
    title: m.title,
    description: m.description,
    startAt: m.startAt,
    endAt: m.endAt,
    allDay: m.allDay,
    cancelled: !!m.cancelledAt,
    publishExternally: m.publishExternally,
    visibilityFunctionIds: m.visibilities.map(v => v.functionId),
    planningGroupName: planningGroupName(m.planningGroup),
  };
}

// ─── SyncContext builder ──────────────────────────────────────────────────────

/**
 * The Google Calendar readers of one (season calendar, function) pair: active `*:*` holders (today
 * admins), plus active members of an active team that holds both the function and the season
 * calendar's brand. Users pending approval read nothing.
 */
async function getCalendarReaderEmails(
  companyFunctionId: string,
  brandId: string,
  prisma: PrismaClient
): Promise<string[]> {
  const users = await prisma.user.findMany({
    where: {
      ...APPROVED_USER_WHERE,
      OR: [
        // `P_access`'s unrestricted case, as the read path decides it (`hasUnrestrictedScope`).
        { role: { in: UNRESTRICTED_SCOPE_ROLES } },
        { teamMemberships: { some: { team: teamGrantsFunctionAndBrand(companyFunctionId, brandId) } } },
      ],
    },
    select: { email: true },
  });
  return users.map(u => u.email).filter((e): e is string => !!e);
}

/**
 * Builds the SyncContext for a season calendar, wiring up the DB-backed callbacks
 * (getOrCreateBinding, getMappings, upsertMapping) used by @luke/calendar sync, and the instance's
 * owner tag (`ensureGoogleOwnerTag`, unless the caller already read it once for its whole run).
 *
 * @returns A fully configured SyncContext ready to be passed to syncMilestone.
 */
export async function buildSyncContext(
  calendarId: string,
  prisma: PrismaClient,
  logger: SyncLogger,
  knownOwnerTag?: string
): Promise<SyncContext> {
  const cal = await prisma.seasonCalendar.findUniqueOrThrow({
    where: { id: calendarId },
    include: {
      brand: { select: { code: true } },
      season: { select: { code: true } },
    },
  });

  const brandCode = cal.brand.code;
  const seasonCode = cal.season.code;
  const ownerTag = knownOwnerTag ?? (await ensureGoogleOwnerTag(prisma, logger));

  return {
    seasonCalendarId: calendarId,
    brandCode,
    seasonCode,
    ownerTag,
    logger,

    getOrCreateBinding: async (companyFunctionId) => {
      const pair = { seasonCalendarId: calendarId, companyFunctionId };
      const existing = await prisma.googleCalendarBinding.findUnique({ where: { seasonCalendarId_companyFunctionId: pair } });
      if (existing?.isProvisioned) return existing;

      const fn = await prisma.companyFunction.findUnique({
        where: { id: companyFunctionId },
        select: { name: true },
      });
      const summary = buildCalendarSummary(brandCode, seasonCode, fn?.name ?? companyFunctionId);
      const { googleCalendarId, created } = await findOrCreateCalendar(
        { ownerTag, seasonCalendarId: calendarId, functionId: companyFunctionId },
        summary
      );
      return bindCalendar(prisma, logger, { ...pair, brandId: cal.brandId }, googleCalendarId, created);
    },

    getMappings: (eventId) =>
      prisma.googleEventMapping.findMany({ where: { eventId } }),

    upsertMapping: async ({ eventId, companyFunctionId, googleEventId, googleCalendarId, contentHash }) => {
      const data = { googleEventId, googleCalendarId, contentHash, lastSyncedAt: new Date() };
      try {
        await prisma.googleEventMapping.upsert({
          where: { eventId_companyFunctionId: { eventId, companyFunctionId } },
          create: { eventId, companyFunctionId, ...data },
          update: data,
        });
        return true;
      } catch (err) {
        // The event was deleted after the sync read it: the caller removes the copy.
        if (isForeignKeyViolation(err, FOREIGN_KEYS.googleMappingEvent)) return false;
        throw err;
      }
    },
  };
}

/**
 * The Google calendar for one pair: Luke's own calendar carrying the pair's token, lowest id first
 * when there are several (`ownedByLuke`: our tag and our identity as data owner), or a new one.
 * The lookup and the insert are retried together, never the insert alone: an insert whose answer
 * was lost is found by the lookup of the next attempt instead of being made twice. An unresolved
 * identity fails the provisioning: nothing is adopted on a guess.
 */
async function findOrCreateCalendar(
  token: { ownerTag: string; seasonCalendarId: string; functionId: string },
  summary: string
): Promise<{ googleCalendarId: string; created: boolean }> {
  const identity = await getGoogleIdentity();
  return withRetry(async () => {
    const adoptable = (await listOwnedCalendars())
      .filter(entry => {
        const found = parseCalendarToken(entry.description);
        return ownedByLuke(entry, identity, token.ownerTag)
          && found?.seasonCalendarId === token.seasonCalendarId && found.functionId === token.functionId;
      })
      .flatMap(entry => (entry.id ? [entry.id] : []))
      .sort();
    if (adoptable[0]) return { googleCalendarId: adoptable[0], created: false };
    const { id } = await createCalendar(summary, calendarToken(token));
    return { googleCalendarId: id, created: true };
  });
}

/**
 * Binds a Google calendar to its pair: shares it with the pair's readers, then binds it unless
 * another runner bound one first (insert if absent), and returns the binding that holds. A calendar
 * this caller `created` is deleted when it cannot be shared or lost the bind: no binding will point
 * at it, and an unshared one would keep the organisation's default sharing. An adopted calendar is
 * never deleted here: it may be another runner's.
 */
async function bindCalendar(
  prisma: PrismaClient,
  logger: SyncLogger,
  pair: { seasonCalendarId: string; companyFunctionId: string; brandId: string },
  googleCalendarId: string,
  created: boolean
) {
  const { brandId, ...key } = pair;
  try {
    // A refused reader change is retried by the next `reconcileGoogleReaders` pass; a calendar
    // whose ACL could not be read or whose domain rule could not be pinned is not bound.
    await syncCalendarAcl(googleCalendarId, await getCalendarReaderEmails(key.companyFunctionId, brandId, prisma));
  } catch (err) {
    // Best effort: the sync's own error is the one reported.
    if (created) {
      await withRetry(() => deleteCalendar(googleCalendarId)).catch((deleteErr: unknown) =>
        logger.warn({ err: deleteErr, googleCalendarId }, 'Google Calendar: a calendar left unshared was not deleted'));
    }
    throw err;
  }
  await prisma.googleCalendarBinding.createMany({ data: [{ ...key, googleCalendarId, isProvisioned: true }], skipDuplicates: true });
  const bound = await prisma.googleCalendarBinding.findUniqueOrThrow({ where: { seasonCalendarId_companyFunctionId: key } });
  if (bound.googleCalendarId !== googleCalendarId && created) {
    await withRetry(() => deleteCalendar(googleCalendarId)).catch((err: unknown) =>
      logger.warn({ err, googleCalendarId }, 'Google Calendar: a calendar that lost its bind was not deleted'));
  }
  return bound;
}

// ─── Sync operations ─────────────────────────────────────────────────────────

/**
 * Google deletes in flight at once in one fan-out: a purge of a large calendar stays under Google's
 * per-user rate limit instead of failing most of its requests at once.
 */
const GOOGLE_DELETE_CONCURRENCY = 5;

/** Runs `remove` on every item, `GOOGLE_DELETE_CONCURRENCY` at a time, each through `withRetry`. */
function deleteAllOnGoogle<T, R>(items: T[], remove: (item: T) => Promise<R>) {
  const limit = pLimit(GOOGLE_DELETE_CONCURRENCY);
  return Promise.allSettled(items.map(item => limit(() => withRetry(() => remove(item)))));
}

/**
 * Deletes the Google Calendar copies of events already deleted from Luke — the mappings went with
 * them (cascade), so the caller reads `copies` before its delete (`deleteEvents`). Best effort: a
 * copy Google refuses to delete is logged, recorded and stays in Google. No-ops if the integration
 * is disabled.
 */
export async function deleteGoogleCopies(
  copies: { googleCalendarId: string; googleEventId: string }[],
  prisma: PrismaClient,
  logger: SyncLogger
): Promise<void> {
  if (copies.length === 0) return;
  if (!(await googleClientFor(prisma, logger, 'delete'))) return;

  const results = await deleteAllOnGoogle(copies, c => deleteEvent(c.googleCalendarId, c.googleEventId));
  const failures = rejectionsOf(results);
  if (failures.length > 0) {
    logger.warn({ failed: failures.length, total: copies.length }, 'Some Google Calendar copies of deleted events were not deleted');
  }
  logger.info({ count: copies.length - failures.length }, 'Google Calendar copies of deleted events removed');
  await recordGoogleOutcome(prisma, logger, 'delete', outcomeOf(failures, true));
}

/**
 * Deletes Google calendars Luke provisioned, once their bindings are gone (a purged season calendar).
 * Best effort, as `deleteGoogleCopies`: a calendar Google refuses to delete is logged by id,
 * recorded and stays. Runs with event sync off too (only credentials are needed): a purged calendar must not keep
 * its readers.
 */
export async function deleteGoogleCalendars(
  googleCalendarIds: string[],
  prisma: PrismaClient,
  logger: SyncLogger
): Promise<void> {
  if (googleCalendarIds.length === 0) return;
  if (!(await googleClientFor(prisma, logger, 'delete', { requireSyncEnabled: false }))) return;

  const results = await deleteAllOnGoogle(googleCalendarIds, deleteCalendar);
  const failedIds = googleCalendarIds.filter((_, i) => results[i].status === 'rejected');
  if (failedIds.length > 0) {
    logger.warn({ failedIds, total: googleCalendarIds.length }, 'Some provisioned Google calendars were not deleted');
  }
  logger.info({ count: googleCalendarIds.length - failedIds.length }, 'Provisioned Google calendars deleted');
  await recordGoogleOutcome(prisma, logger, 'delete', outcomeOf(rejectionsOf(results), true));
}

// ─── Sync runs: pass, changes, sweep (#110, ADR-054) ──────────────────────────

/** A sync refused while maintenance is active (ADR-054). */
export const GOOGLE_SYNC_MAINTENANCE = 'Manutenzione attiva: la sincronizzazione riprende al termine';

/** What a run reads once from the configuration, however many calendars it syncs (the client is built with it). */
interface SyncRun {
  ownerTag: string;
  /** New Google calendars the run may still create; absent for a single change's own sync. */
  provisions?: { remaining: number };
}

/** Configures the client and reads the owner tag; `null` when event sync is off or not configured. */
async function prepareRun(prisma: PrismaClient, logger: SyncLogger): Promise<SyncRun | null> {
  if (!(await googleClientFor(prisma, logger, 'events'))) return null;
  return { ownerTag: await failureRecorded(prisma, logger, 'events', () => ensureGoogleOwnerTag(prisma, logger)) };
}

/**
 * What a pass did: events written, copies deleted, events failed, events left for a later run
 * (calendar budget: the calendars it allowed are created), copies whose deletion waits for an
 * administrator (the brake).
 */
interface PassResult {
  written: number;
  deleted: number;
  failed: number;
  deferred: number;
  held: number;
}

/** The events of each calendar that failed in its previous pass: tried last, so one bad event cannot starve the rest. */
// ponytail: in memory, one API replica (ADR-011); a restart forgets the order, not the events.
const failedLastPass = new Map<string, Set<string>>();

const MILESTONE_INCLUDE = {
  visibilities: { select: { functionId: true } },
  planningGroup: { select: { name: true } },
} as const;

/** How often the full pass over a calendar also audits its copies on Google (ADR-054). */
const AUDIT_INTERVAL_MS = 60 * 60 * 1000;
// ponytail: in memory, one API replica (ADR-011); a restart audits every calendar at its next full pass.
/** When each season calendar's copies were last audited. */
const auditedAt = new Map<string, number>();

/**
 * Whether a full pass over the calendar audits now: once an hour, and while a deletion set waits
 * for an administrator (its pass must find the audit's part of the set again, not drop it).
 */
const auditDue = (calendarId: string) =>
  heldDeletions.has(calendarId) || Date.now() - (auditedAt.get(calendarId) ?? Number.NEGATIVE_INFINITY) >= AUDIT_INTERVAL_MS;

/**
 * Whether the rest of the pass would fail the same way: Google unreachable, or an error with no
 * status that is not a network failure — a local one, which the next calls would hit too.
 * `withRetry` does not retry the latter (#323); a pass still stops on it.
 */
const endsThePass = (err: unknown) => isRetryableGoogleError(err) || googleErrorStatus(err) === undefined;

/**
 * The live events of each bound Google calendar, listed before the pass reads the database: a copy
 * written after its listing is never taken for one Luke does not know. A calendar Google refuses to
 * list is not audited (its refusal joins `failures`); Google unreachable throws, ending the pass.
 */
async function listBoundCalendars(
  logger: SyncLogger,
  calendarId: string,
  googleCalendarIds: string[],
  failures: unknown[]
): Promise<Map<string, ListedEvent[]>> {
  const listed = new Map<string, ListedEvent[]>();
  for (const googleCalendarId of googleCalendarIds) {
    try {
      listed.set(googleCalendarId, await withRetry(() => listEvents(googleCalendarId)));
    } catch (err) {
      if (endsThePass(err)) throw err;
      failures.push(err);
      logger.warn({ err, calendarId, googleCalendarId }, 'Google Calendar: events not listed; that calendar is not audited');
    }
  }
  return listed;
}

const pairKey = (m: { eventId: string; companyFunctionId: string }) => `${m.eventId}:${m.companyFunctionId}`;
const copyKey = (googleCalendarId: string, googleEventId: string) => `${googleCalendarId}/${googleEventId}`;

/**
 * The event audit (ADR-054, #110): compares the listed copies with Luke, our owner tag only.
 * - A mapped copy carrying another hash, no label or another tag is rewritten (`forced`), and so is
 *   a desired, live pair whose mapped copy is missing from its listed calendar (deleted by hand).
 * - A labelled copy no mapping names is deleted (`copies`, with its etag), unless its pair is
 *   desired, live and not mapped yet: the pass adopts it (409). That covers a copy whose cleanup
 *   failed, a pair's other generation and a live copy of a cancelled event.
 * - An unlabelled copy no mapping names is counted and left; another tag's copy is left.
 */
function auditCopies(
  listed: Map<string, ListedEvent[]>,
  milestones: MilestoneForSync[],
  mappings: GoogleEventMappingRecord[],
  ownerTag: string
) {
  const byId = new Map(milestones.map(m => [m.id, m]));
  /** A pair a live copy should show: published to the function, and not cancelled. */
  const wanted = (eventId: string, functionId: string) => {
    const milestone = byId.get(eventId);
    return milestone !== undefined && !milestone.cancelled && desiredFunctionIds(milestone).includes(functionId);
  };
  const mappedPairs = new Set(mappings.map(pairKey));
  const byCopy = new Map(mappings.map(m => [copyKey(m.googleCalendarId, m.googleEventId), m]));
  const forced = new Set<string>();
  const copies: (DecidedCopy & { etag: string })[] = [];
  let unlabelled = 0;
  const live = new Set<string>();
  for (const [googleCalendarId, events] of listed) {
    for (const { id, etag, labels } of events) {
      live.add(copyKey(googleCalendarId, id));
      const mapping = byCopy.get(copyKey(googleCalendarId, id));
      if (mapping) {
        if (labels.lukeOwner !== ownerTag || labels.lukeHash !== mapping.contentHash) forced.add(pairKey(mapping));
      } else if (labels.lukeOwner === undefined) {
        unlabelled++;
      } else if (labels.lukeOwner === ownerTag && labels.lukeEvent && labels.lukeFunction) {
        const pair = { eventId: labels.lukeEvent, companyFunctionId: labels.lukeFunction };
        if (wanted(pair.eventId, pair.companyFunctionId) && !mappedPairs.has(pairKey(pair))) continue;
        copies.push({ ...pair, googleCalendarId, googleEventId: id, etag });
      }
    }
  }
  for (const m of mappings) {
    const handDeleted = listed.has(m.googleCalendarId) && !live.has(copyKey(m.googleCalendarId, m.googleEventId))
      && wanted(m.eventId, m.companyFunctionId);
    if (handDeleted) forced.add(pairKey(m));
  }
  return { forced, copies, unlabelled };
}

/** A binding as people read it: brand · season · function. */
const bindingLabel = (b: { seasonCalendar: { brand: { name: string }; season: { name: string } }; companyFunction: { name: string } }) =>
  `${brandSeasonLabel(b.seasonCalendar)} · ${b.companyFunction.name}`;

/** The failure a sync records for a binding whose calendar answers 404, naming it: the cause, not a 404 per event (ADR-055). */
const unreachableCalendarError = (b: Parameters<typeof bindingLabel>[0]) =>
  new Error(`Calendario Google non raggiungibile: ${bindingLabel(b)}`);

/** The title of every notice about gone calendars Luke recreates. */
const REBIND_NOTICE_TITLE = 'Google Calendar: calendari da ricreare';

/**
 * One pass over a season calendar (`scope`: every event, or some): reads bindings, then — a full
 * pass when the audit is due (`auditDue`) — lists their events on Google, then reads events and
 * mappings, and decides what to write and what to delete before changing anything on Google. Writes
 * event by event, then deletes what no calendar should show any more and what the audit found
 * (`deleteDecided`). A refused event is skipped and counted; a failure a retry could change (Google
 * unreachable) ends the pass, the rest waiting for the next one. Records the outcome as the
 * `events` operation.
 */
async function syncCalendarPass(
  prisma: PrismaClient,
  logger: SyncLogger,
  calendarId: string,
  scope: ReadonlySet<string> | 'all',
  run: SyncRun
): Promise<PassResult> {
  const eventWhere = scope === 'all' ? { calendarId } : { calendarId, id: { in: [...scope] } };
  const bindings = await prisma.googleCalendarBinding.findMany({
    where: { seasonCalendarId: calendarId, isProvisioned: true },
    // Labels only for the failure a gone calendar records.
    include: { companyFunction: { select: { name: true } }, seasonCalendar: { select: { brand: { select: { name: true } }, season: { select: { name: true } } } } },
  });
  const failures: unknown[] = [];
  // Functions whose calendar answers 404 (ADR-055): their pairs are left alone — not listed, written
  // or deleted, mappings kept — until the GC rebinds them or finds the calendar again.
  const gone = new Set(bindings.filter(b => unreachableCalendars.has(b.googleCalendarId)).map(b => b.companyFunctionId));
  const listed = scope === 'all' && auditDue(calendarId)
    ? await listBoundCalendars(logger, calendarId, bindings.filter(b => !gone.has(b.companyFunctionId)).map(b => b.googleCalendarId), failures)
    : null;
  const [events, allMappings] = await Promise.all([
    prisma.calendarEvent.findMany({ where: eventWhere, include: MILESTONE_INCLUDE, orderBy: [{ startAt: 'asc' }, { id: 'asc' }] }),
    prisma.googleEventMapping.findMany({ where: { event: eventWhere } }),
  ]);
  const failed = failedLastPass.get(calendarId) ?? new Set<string>();
  const withoutGone = (m: MilestoneForSync): MilestoneForSync => (gone.size === 0 ? m
    : { ...m, visibilityFunctionIds: m.visibilityFunctionIds.filter(functionId => !gone.has(functionId)) });
  const milestones = events
    .map(mapMilestone)
    .map(withoutGone)
    .sort((a, b) => Number(failed.has(a.id)) - Number(failed.has(b.id)));
  const storedMappings = allMappings.filter(m => !gone.has(m.companyFunctionId));
  const audit = auditCopies(listed ?? new Map(), milestones, storedMappings, run.ownerTag);
  if (audit.unlabelled > 0) {
    logger.warn({ calendarId, count: audit.unlabelled }, 'Google Calendar: events Luke did not write in its calendars; left unchanged');
  }
  // A forced pair's recorded hash is ignored for this pass, so the pass writes it again.
  const mappings = storedMappings.map(m => (audit.forced.has(pairKey(m)) ? { ...m, contentHash: '' } : m));
  const mappingsByEvent = new Map<string, typeof mappings>();
  for (const m of mappings) {
    const list = mappingsByEvent.get(m.eventId);
    if (list) list.push(m);
    else mappingsByEvent.set(m.eventId, [m]);
  }
  const mappingsOf = (eventId: string) => mappingsByEvent.get(eventId) ?? [];
  const bindingOf = new Map(bindings.map(b => [b.companyFunctionId, b]));
  const bound = new Map(bindings.map(b => [b.companyFunctionId, b.googleCalendarId]));
  const toWrite = milestones.filter(m => functionsToWrite(m, mappingsOf(m.id), bound).length > 0);
  const toDelete: DecidedCopy[] = [...milestones.flatMap(m => undesiredMappings(m, mappingsOf(m.id))), ...audit.copies];

  const result: PassResult = { written: 0, deleted: 0, failed: 0, deferred: 0, held: 0 };
  let calledGoogle = (listed?.size ?? 0) > 0;
  let outage = false;
  if (toWrite.length > 0) {
    const base = await buildSyncContext(calendarId, prisma, logger, run.ownerTag);
    // Functions whose calendar this pass already asked for: their later events need none.
    const requested = new Set(bound.keys());
    const ctx: SyncContext = {
      ...base,
      getOrCreateBinding: async functionId => {
        const binding = bindingOf.get(functionId);
        if (binding) return binding;
        // Counted when asked for, refused or not: Google may have created it before the failure.
        if (run.provisions && !requested.has(functionId)) run.provisions.remaining--;
        requested.add(functionId);
        return base.getOrCreateBinding(functionId);
      },
      getMappings: async eventId => mappingsOf(eventId),
    };
    for (const m of toWrite) {
      const unbound = functionsToWrite(m, mappingsOf(m.id), bound).filter(functionId => !requested.has(functionId));
      const affordable = unbound.slice(0, run.provisions?.remaining);
      try {
        if (affordable.length < unbound.length) {
          // The calendars the budget allows, kept for the next sweep, which then needs fewer: skipped
          // whole, an event that needs more than one sweep's budget would never be published.
          result.deferred++;
          let refused: unknown;
          for (const functionId of affordable) {
            try {
              await ctx.getOrCreateBinding(functionId);
              calledGoogle = true;
            } catch (err) {
              if (endsThePass(err)) throw err;
              refused ??= err; // the others are still created
            }
          }
          if (refused !== undefined) throw refused;
          continue;
        }
        if (await syncMilestone(withoutGone(m), ctx)) calledGoogle = true;
        failed.delete(m.id);
        result.written++;
      } catch (err) {
        failures.push(err);
        failed.add(m.id);
        result.failed++;
        logger.error({ err, calendarId, eventId: m.id }, 'Google Calendar: event not synced');
        // The calendar itself answered 404: its pairs are left alone for the rest of the pass, and after it.
        if (err instanceof GoogleCalendarUnreachableError) {
          for (const { googleCalendarId, functionId } of err.calendars) {
            unreachableCalendars.add(googleCalendarId);
            if (functionId) gone.add(functionId);
          }
        }
        // Google unreachable (or an unknown failure): the next events would fail the same way. An
        // event out of id generations, or a gone calendar, fails alone: a refusal, not an outage.
        const refusal = err instanceof GoogleEventIdsExhaustedError || err instanceof GoogleCalendarUnreachableError;
        if (endsThePass(err) && !refusal) {
          outage = true;
          break;
        }
      }
    }
  }
  if (!outage) {
    const deletable = toDelete.filter(c => !unreachableCalendars.has(c.googleCalendarId));
    const deletion = await deleteDecided(prisma, logger, calendarId, deletable, scope === 'all');
    result.deleted = deletion.deleted;
    result.held = deletion.held;
    failures.push(...deletion.failures);
    if (deletion.calledGoogle) calledGoogle = true;
    // An audit counts once the pass acted on it: after an outage or under maintenance, the next pass audits again.
    if (listed && !deletion.postponed) auditedAt.set(calendarId, Date.now());
  }

  if (gone.size > 0) failures.unshift(...bindings.filter(b => gone.has(b.companyFunctionId)).map(unreachableCalendarError));
  if (failed.size > 0) failedLastPass.set(calendarId, failed);
  else failedLastPass.delete(calendarId);
  if (calledGoogle || failures.length > 0 || result.deferred > 0 || result.held > 0) logger.info({ calendarId, ...result }, 'Google Calendar: pass completed');
  await recordGoogleOutcome(prisma, logger, 'events', outcomeOf(failures, calledGoogle));
  return result;
}

/** Deletions a pass decides beyond which it holds them for an administrator (ADR-054, #110). */
const BRAKE_MAX_COPIES = 10;
const BRAKE_MIN_COPIES = 3;
const BRAKE_MAX_SHARE = 0.2;

/**
 * A calendar's deletion set waiting for an administrator: the set's digest, its size, since when,
 * and whether an administrator confirmed it (then the next full pass deletes it, if unchanged).
 */
interface HeldDeletion {
  digest: string;
  count: number;
  heldAt: Date;
  confirmed: boolean;
}

// ponytail: per process, one API replica (ADR-011): a restart forgets it, and the next full pass holds again.
/** Per unit — a season calendar's copies, or the calendar GC's calendars (`GOOGLE_CALENDARS_UNIT`) — the set the last full run held. */
const heldDeletions = new Map<string, HeldDeletion>();

/**
 * Forgets the per-process sync and GC memos after a restore replaced the calendars, bindings and
 * mappings they describe (#311): a confirmed deletion set must not be carried out against them, nor a
 * one-sweep confirmation complete an adoption or a rebind. As after a restart: the next full pass
 * audits and holds again, and the GC confirms over two sweeps again.
 */
export function resetGoogleSyncState(): void {
  failedLastPass.clear();
  auditedAt.clear();
  heldDeletions.clear();
  unboundAtLastGc.clear();
  goneAtLastGc.clear();
  unreachableCalendars.clear();
}

/** A copy to delete; one the audit found carries the etag it was listed with, and is deleted only while unchanged. */
type DecidedCopy = Pick<GoogleEventMappingRecord, 'eventId' | 'companyFunctionId' | 'googleCalendarId' | 'googleEventId'> & { etag?: string };

/** The digest naming a deletion set by its keys, whatever their order: what an administrator confirms. */
function digestOf(keys: string[]): string {
  return createHash('sha256').update([...keys].sort().join('\n')).digest('hex');
}

/** Whether the brake holds `count` deletions: more than 10, or at least 3 and more than 20 % of the calendar's copies. */
async function overBrake(prisma: PrismaClient, calendarId: string, count: number): Promise<boolean> {
  if (count > BRAKE_MAX_COPIES) return true;
  if (count < BRAKE_MIN_COPIES) return false;
  // The calendar's copies, not the pass's: a change's own pass reads only its events' mappings.
  const copies = await prisma.googleEventMapping.count({ where: { event: { calendarId } } });
  return count > BRAKE_MAX_SHARE * copies;
}

/**
 * What the brake lets a non-empty deletion set of `unit` do (ADR-054): `'postponed'` under
 * maintenance, re-read past its cache (or a state that cannot be read); `'held'` over the brake
 * unless an administrator confirmed exactly this set; `'delete'` otherwise. With `record` (a full
 * run over the unit) the run replaces the unit's held set: it drops it, and holds and announces the
 * set it holds (`notice`: the admins' message).
 */
async function gateDeletions(
  prisma: PrismaClient,
  logger: SyncLogger,
  unit: string,
  keys: string[],
  options: { record: boolean; overBrake: () => Promise<boolean>; notice: () => Promise<string>; title?: string }
): Promise<'delete' | 'held' | 'postponed'> {
  // A confirmation releases only the set it named, at the next run that reaches here.
  const before = options.record ? heldDeletions.get(unit) : undefined;
  if (await isMaintenanceActiveNow(prisma)) {
    logger.info({ unit, count: keys.length }, 'Google Calendar: deletions left for after maintenance');
    return 'postponed';
  }
  if (options.record) heldDeletions.delete(unit);
  if (!(await options.overBrake())) return 'delete';
  const digest = digestOf(keys);
  if (before?.confirmed && before.digest === digest) return 'delete';
  logger.warn({ unit, count: keys.length }, 'Google Calendar: deletions held for an administrator');
  if (options.record) {
    const heldAt = before?.digest === digest ? before.heldAt : new Date();
    await holdDeletions(prisma, logger, unit, { digest, count: keys.length, heldAt, confirmed: false }, options.notice, options.title);
  }
  return 'held';
}

/**
 * The one way a deletion decided by comparing Luke with Google reaches Google (ADR-054): copies no
 * calendar should show any more. Explicit deletes (an event deleted, a purge) keep their own path.
 * Goes through the brake (`gateDeletions`); a full pass (`full`) records the set it holds, and drops
 * a held set once its deletions fall under the brake. Each deletion is logged with its ids and
 * audited per calendar run and reason; a copy Google does not confirm deleted keeps its mapping, for
 * the next pass. An audit copy changed since its listing (412) is kept until the next audit.
 */
async function deleteDecided(
  prisma: PrismaClient,
  logger: SyncLogger,
  calendarId: string,
  copies: DecidedCopy[],
  full: boolean
): Promise<{ deleted: number; held: number; failures: unknown[]; calledGoogle: boolean; postponed?: true }> {
  if (copies.length === 0) {
    if (full) heldDeletions.delete(calendarId);
    return { deleted: 0, held: 0, failures: [], calledGoogle: false };
  }
  const gate = await gateDeletions(prisma, logger, calendarId, copies.map(c => `${pairKey(c)}:${c.googleEventId}`), {
    record: full,
    overBrake: () => overBrake(prisma, calendarId, copies.length),
    notice: async () => {
      const calendar = await prisma.seasonCalendar.findUniqueOrThrow({
        where: { id: calendarId },
        select: { brand: { select: { name: true } }, season: { select: { name: true } } },
      });
      return `${brandSeasonLabel(calendar)}: ${copies.length} copie di eventi da eliminare da Google Calendar attendono la conferma di un amministratore.`;
    },
  });
  if (gate === 'postponed') return { deleted: 0, held: 0, failures: [], calledGoogle: false, postponed: true };
  if (gate === 'held') return { deleted: 0, held: copies.length, failures: [], calledGoogle: false };
  const results = await deleteAllOnGoogle(copies, c => deleteEvent(c.googleCalendarId, c.googleEventId, c.etag));
  const done = copies.filter((_, i) => {
    const r = results[i];
    return r.status === 'fulfilled' && r.value;
  });
  if (done.length > 0) {
    const keys = done.map(c => ({
      eventId: c.eventId, companyFunctionId: c.companyFunctionId, googleCalendarId: c.googleCalendarId, googleEventId: c.googleEventId,
    }));
    // Only a mapping that still names the deleted copy: one rewritten meanwhile stays.
    await prisma.googleEventMapping.deleteMany({ where: { OR: keys } });
    logger.warn({ calendarId, copies: keys }, 'Google Calendar: copies no calendar should show deleted');
    const audited = done.filter(c => c.etag !== undefined).length;
    for (const [reason, count] of [['no-longer-published', done.length - audited], ['audit', audited]] as const) {
      if (count === 0) continue;
      await logAudit({ prisma, logger }, {
        action: 'GOOGLE_EVENTS_AUTO_DELETE', targetType: 'SeasonCalendar', targetId: calendarId, result: 'SUCCESS',
        metadata: { count, reason },
      });
    }
  }
  return { deleted: done.length, held: 0, failures: rejectionsOf(results), calledGoogle: true };
}

/** Records a held set and tells the admins `message()` under `title`, once per window and unit. */
async function holdDeletions(
  prisma: PrismaClient,
  logger: SyncLogger,
  unit: string,
  held: HeldDeletion,
  message: () => Promise<string>,
  title = 'Google Calendar: eliminazioni in attesa di conferma'
) {
  heldDeletions.set(unit, held);
  // The notice is a courtesy: its failure must not fail the run, which held the set already.
  await notifyDeduped(prisma, `google-sync:held-deletions:${unit}`, SYSTEM_FAILURE_DEDUP_MS, async () => notifyAdmins(prisma, {
    category: 'SYSTEM',
    title,
    message: await message(),
    link: '/settings/google',
  })).catch((err: unknown) => logger.error({ err, unit }, 'Google Calendar: held-deletions notice not sent'));
}

/**
 * The held deletion sets not yet confirmed, for the Google settings page: each season calendar's
 * event copies, labelled by brand and season, then the calendar GC's set (`GOOGLE_CALENDARS_UNIT`).
 */
export async function listHeldDeletions(prisma: PrismaClient) {
  const waiting = [...heldDeletions].filter(([, held]) => !held.confirmed);
  const calendars = waiting.length === 0 ? [] : await prisma.seasonCalendar.findMany({
    where: { id: { in: waiting.map(([unit]) => unit).filter(unit => !GLOBAL_UNITS.has(unit)) } },
    select: { id: true, brand: { select: { name: true } }, season: { select: { name: true } } },
  });
  const labels = new Map<string, string>(calendars.map(calendar => [calendar.id, brandSeasonLabel(calendar)]));
  labels.set(GOOGLE_CALENDARS_UNIT, 'Calendari Google');
  labels.set(GOOGLE_REBIND_UNIT, 'Calendari Google da ricreare');
  // A calendar purged meanwhile has no label, and nothing left to confirm.
  return waiting.flatMap(([unit, { count, digest, heldAt }]) => {
    const label = labels.get(unit);
    return label ? [{ unit, label, count, digest, heldAt }] : [];
  });
}

/** The held units the calendar GC carries out, not a season calendar's pass. */
const GLOBAL_UNITS: ReadonlySet<string> = new Set([GOOGLE_CALENDARS_UNIT, GOOGLE_REBIND_UNIT]);

/** A confirmation naming a set that is no longer the one held. */
const HELD_DELETIONS_CHANGED = 'Le eliminazioni in attesa sono cambiate: ricarica la pagina';

/**
 * Releases held sets (ADR-054, ADR-055, #110): each unit must name the digest held now, or nothing is
 * recorded. `audit` records each release first: a release that cannot be audited does not happen.
 * Then the sets leave the held list: the pass asked for here over each season calendar deletes its
 * copies once, the next sweep's GC deletes the calendars or rebinds the gone ones (a set that changed
 * meanwhile is held again).
 *
 * @throws {TRPCError} CONFLICT `HELD_DELETIONS_CHANGED` when a unit's set changed or is gone.
 */
export async function confirmHeldDeletions(
  prisma: PrismaClient,
  logger: SyncLogger,
  units: { unit: string; digest: string }[],
  audit: (unit: { unit: string; count: number }) => Promise<void>
): Promise<number> {
  const confirmed = units.map(({ unit, digest }) => {
    const held = heldDeletions.get(unit);
    if (!held || held.confirmed || held.digest !== digest) {
      throw new TRPCError({ code: 'CONFLICT', message: HELD_DELETIONS_CHANGED });
    }
    return { unit, count: held.count, held };
  });
  for (const { unit, count } of confirmed) await audit({ unit, count });
  for (const { unit, held } of confirmed) {
    held.confirmed = true;
    // A global unit is carried out by the next GC; a season calendar's copies by a pass asked for now.
    if (!GLOBAL_UNITS.has(unit)) runInBackground('google-sync', () => requestGoogleSync(prisma, logger, unit, 'all'));
  }
  return confirmed.length;
}

/** A run that did not start, and why, in the words the person who asked for it reads. */
type Refused = { refused: string };

/**
 * One pass over a calendar, if it may run: a restore excludes it (and waits while it runs),
 * maintenance defers it, and one pass per calendar runs at a time across instances
 * (`google-sync:<id>`, `'busy'` otherwise). `null` when event sync is off or not configured.
 */
async function runPass(
  prisma: PrismaClient,
  logger: SyncLogger,
  calendarId: string,
  scope: ReadonlySet<string> | 'all',
  knownRun?: SyncRun
): Promise<PassResult | 'busy' | Refused | null> {
  const claim = tryClaimWork(`google-sync:${calendarId}`);
  if (typeof claim === 'string') return { refused: claim };
  try {
    if (await isMaintenanceActiveNow(prisma)) return { refused: GOOGLE_SYNC_MAINTENANCE };
    const run = knownRun ?? (await prepareRun(prisma, logger));
    if (!run) return null;
    const result = await withSchedulerLock(prisma, `google-sync:${calendarId}`, () =>
      failureRecorded(prisma, logger, 'events', () => syncCalendarPass(prisma, logger, calendarId, scope, run))
    )();
    if (result !== undefined) return result;
    // Not run: a restore asked meanwhile keeps the pass out, or another holder has the calendar.
    const refusal = restoreRefusal();
    return refusal === null ? 'busy' : { refused: refusal };
  } finally {
    claim();
  }
}

/**
 * Events waiting for their calendar's next pass, per calendar (`'all'` covers every event), with
 * the run that asked: the sweep's calendar budget holds for its own passes, not a later change's.
 */
const pending = new Map<string, { scope: Set<string> | 'all'; run?: SyncRun }>();
/** The run draining each calendar's `pending`, while one does. */
const drains = new Map<string, Promise<void>>();

async function drainPending(prisma: PrismaClient, logger: SyncLogger, calendarId: string): Promise<void> {
  for (;;) {
    const next = pending.get(calendarId);
    // Checked and cleared with no await in between: a change arriving later starts a new drain.
    if (!next) {
      drains.delete(calendarId);
      return;
    }
    pending.delete(calendarId);
    const outcome = await runPass(prisma, logger, calendarId, next.scope, next.run).catch((err: unknown) => {
      logger.error({ err, calendarId }, 'Google Calendar: pass failed');
      return null;
    });
    if (outcome === 'busy' || (outcome !== null && 'refused' in outcome)) {
      // Another instance runs this calendar, or a restore or maintenance holds: the sweep publishes it.
      logger.info({ calendarId, outcome }, 'Google Calendar: sync left to the next sweep');
    }
  }
}

/**
 * Asks for a pass over `eventIds` (or every event) of a season calendar, after a change committed.
 * Not to be awaited by the request that made the change: changes arriving while a pass runs are
 * coalesced into one more pass. A pass that cannot run now is left to the sweep (`google-sync`
 * scheduler), which publishes whatever is missing.
 *
 * @returns The drain running this calendar's passes, for a caller that must wait (the sweep, tests).
 */
export function requestGoogleSync(
  prisma: PrismaClient,
  logger: SyncLogger,
  calendarId: string,
  eventIds: string[] | 'all',
  run?: SyncRun
): Promise<void> {
  const current = pending.get(calendarId);
  pending.set(calendarId, {
    scope: current?.scope === 'all' || eventIds === 'all' ? 'all' : new Set([...(current?.scope ?? []), ...eventIds]),
    // A change merged with the sweep's request shares its budget: one pass serves both.
    run: run ?? current?.run,
  });
  let drain = drains.get(calendarId);
  if (!drain) {
    drain = drainPending(prisma, logger, calendarId);
    drains.set(calendarId, drain);
  }
  return drain;
}

/** New Google calendars one sweep may create: Google blocks an account that creates many in a short time. */
const SWEEP_NEW_CALENDARS = 5;
/** No new season calendar is started after this long: a sweep ends well before the next one is due. */
const SWEEP_BUDGET_MS = 5 * 60 * 1000;
/** Where the next sweep starts, so a budget cut never starves the same calendars. */
let sweepStart = 0;

/**
 * Every season calendar, one pass each: what a change's own sync missed (a crash, an outage, a
 * busy calendar) reaches Google here. The caller holds the restore claim, the maintenance guard
 * and the `google-sync` lock (`googleSyncScheduler.ts`).
 */
export async function syncAllCalendars(prisma: PrismaClient, logger: SyncLogger): Promise<void> {
  const run = await prepareRun(prisma, logger);
  if (!run) return;
  run.provisions = { remaining: SWEEP_NEW_CALENDARS };
  const calendars = await prisma.seasonCalendar.findMany({ select: { id: true }, orderBy: { id: 'asc' } });
  if (calendars.length === 0) return;
  const start = sweepStart++ % calendars.length;
  const startedAt = Date.now();
  for (const { id } of [...calendars.slice(start), ...calendars.slice(0, start)]) {
    if (Date.now() - startedAt > SWEEP_BUDGET_MS) break;
    await requestGoogleSync(prisma, logger, id, 'all', run);
  }
}

/**
 * `Sincronizza`: one pass over every event of a calendar, with the event audit (whenever it last
 * ran), answered with its counts. A pass already running for the calendar answers `queued` and is
 * asked for once more. Refused, saying why, during a restore or maintenance.
 */
export async function syncCalendarNow(
  prisma: PrismaClient,
  logger: SyncLogger,
  calendarId: string
): Promise<{ status: 'done'; synced: number; errors: number; held: number } | { status: 'queued' }> {
  auditedAt.delete(calendarId);
  const outcome = await runPass(prisma, logger, calendarId, 'all');
  if (outcome === 'busy') {
    runInBackground('google-sync', () => requestGoogleSync(prisma, logger, calendarId, 'all'));
    return { status: 'queued' };
  }
  if (outcome === null) return { status: 'done', synced: 0, errors: 0, held: 0 };
  if ('refused' in outcome) throw new TRPCError({ code: 'CONFLICT', message: outcome.refused });
  return { status: 'done', synced: outcome.written, errors: outcome.failed, held: outcome.held };
}

/**
 * The sweep (`googleSyncScheduler.ts`): the calendar GC, then a pass over every season calendar. A
 * failed GC is recorded as its own operation and does not stop the passes.
 */
export async function sweepGoogle(prisma: PrismaClient, logger: SyncLogger): Promise<void> {
  await collectGoogleCalendars(prisma, logger).catch((err: unknown) => logger.error({ err }, 'Google Calendar: calendar GC failed'));
  await syncAllCalendars(prisma, logger);
}

// ─── Calendar GC (ADR-054, #110) ──────────────────────────────────────────────

/** Calendar deletions one GC run makes alone; beyond, it holds them for an administrator. */
const BRAKE_MAX_CALENDARS = 3;
const BRAKE_MIN_CALENDARS = 2;

/** Why the GC deletes a calendar: its pair is bound to another one, or its season calendar or function is gone. */
type CalendarDeleteReason = 'unbound-duplicate' | 'owner-gone';

// ponytail: per process: after a restart, adoption waits one more sweep.
/** Luke's unbound calendars the last GC would have adopted: adoptable at the next one. */
let unboundAtLastGc = new Set<string>();

// ponytail: per process: after a restart, a rebind waits one more sweep.
/** The bindings (`bindingId:googleCalendarId`) whose calendar answered 404 at the last GC: rebound if it still does (ADR-055). */
let goneAtLastGc = new Set<string>();

// ponytail: per process: after a restart, a pass classifies a calendar again at its first 404.
/**
 * Calendars that answer 404 to Luke's identity, by Google id: the GC's finding, or a pass's after a
 * 404 it checked. A pass leaves their pairs alone, mappings kept, until the GC rebinds them or finds
 * the calendar again (ADR-055).
 */
let unreachableCalendars = new Set<string>();

/** A binding whose calendar answered 404 at two GCs in a row, with its label for the notices. */
type GoneBinding = { id: string; seasonCalendarId: string; companyFunctionId: string; googleCalendarId: string; label: string };

/** A calendar a report names: its Google id, and its name in Google or the pair its binding names. */
interface ReportedCalendar {
  googleCalendarId: string;
  label: string | null;
}

/**
 * What the calendar GC found and does not change (ADR-054): calendars carrying this instance's tag
 * under another data owner, bound calendars Luke's identity does not own, bindings whose calendar
 * answers but is not in the identity's list, calendars event copies point at with no binding, and
 * calendars made before tokens (`Luke • ` name, Luke's identity as data owner, no token, unbound).
 * Also the bindings whose calendar answers 404, which the GC rebinds (ADR-055).
 *
 * @public The router's emitted declarations name it.
 */
export interface GoogleCleanupReport {
  checkedAt: Date;
  forgedTokens: ReportedCalendar[];
  boundNotOwned: ReportedCalendar[];
  bindingsNotListed: ReportedCalendar[];
  bindingsGone: ReportedCalendar[];
  mappedUnbound: ReportedCalendar[];
  legacyOrphans: ReportedCalendar[];
}

// ponytail: per process, one API replica (ADR-011): empty until the first GC after a restart.
let lastReport: GoogleCleanupReport | null = null;
/** The last report's lists, serialised: logged again only when they change. */
let lastReportKey = '';

/** The last GC's report, `null` before the first GC of this process. */
export const getGoogleCleanupReport = () => lastReport;

/** Prefix of the name Luke gave its calendars before they carried a token (`buildCalendarSummary`). */
const LEGACY_SUMMARY_PREFIX = 'Luke • ';

/**
 * The calendar GC (ADR-054, #110), every sweep, with credentials only (event sync may be off).
 * Lists the identity's calendars **before** reading the database, so a calendar bound meanwhile is
 * never taken for an orphan. A bound calendar is never deleted: Luke's own gets its token back when
 * it lacks it. A calendar `ownedByLuke` and unbound is deleted when its pair is bound to another
 * calendar or its season calendar or function is gone, otherwise adopted (shared and bound, the
 * lowest id per pair) once two GCs in a row found it unbound. A pair whose binding names a calendar
 * Luke cannot list keeps its other calendars. Deletions go through the calendar brake; the rest is
 * reported, never changed.
 */
export async function collectGoogleCalendars(prisma: PrismaClient, logger: SyncLogger): Promise<void> {
  if (!(await googleClientFor(prisma, logger, 'cleanup', { requireSyncEnabled: false }))) return;
  const failures: unknown[] = [];
  await failureRecorded(prisma, logger, 'cleanup', async () => {
    const identity = await getGoogleIdentity();
    const ownerTag = await ensureGoogleOwnerTag(prisma, logger);
    const listed = (await withRetry(() => listOwnedCalendars()))
      .flatMap(entry => (entry.id ? [{ ...entry, id: entry.id }] : []))
      .sort((a, b) => a.id.localeCompare(b.id));
    const tokens = listed.flatMap(entry => {
      const token = parseCalendarToken(entry.description);
      return token?.ownerTag === ownerTag ? [token] : [];
    });
    const [bindings, seasonCalendars, functions, mapped] = await Promise.all([
      prisma.googleCalendarBinding.findMany({
        select: {
          id: true, seasonCalendarId: true, companyFunctionId: true, googleCalendarId: true,
          seasonCalendar: { select: { brand: { select: { name: true, code: true } }, season: { select: { name: true, code: true } } } },
          companyFunction: { select: { name: true } },
        },
      }),
      prisma.seasonCalendar.findMany({ where: { id: { in: tokens.map(t => t.seasonCalendarId) } }, select: { id: true, brandId: true } }),
      prisma.companyFunction.findMany({ where: { id: { in: tokens.map(t => t.functionId) } }, select: { id: true } }),
      prisma.googleEventMapping.groupBy({ by: ['googleCalendarId'] }),
    ]);

    const bindingOf = new Map(bindings.map(b => [b.googleCalendarId, b]));
    const pairOf = (seasonCalendarId: string, functionId: string) => `${seasonCalendarId}:${functionId}`;
    const boundCalendarOfPair = new Map(bindings.map(b => [pairOf(b.seasonCalendarId, b.companyFunctionId), b.googleCalendarId]));
    const listedIds = new Set(listed.map(entry => entry.id));
    const unboundNow = new Set<string>();
    const brandOf = new Map(seasonCalendars.map(c => [c.id, c.brandId]));
    const functionIds = new Set(functions.map(f => f.id));
    const report: Omit<GoogleCleanupReport, 'checkedAt'> = {
      forgedTokens: [], boundNotOwned: [], bindingsNotListed: [], bindingsGone: [], mappedUnbound: [], legacyOrphans: [],
    };
    const candidates: { googleCalendarId: string; reason: CalendarDeleteReason }[] = [];
    const adopted = new Set<string>();
    let owned = 0;

    for (const entry of listed) {
      const token = parseCalendarToken(entry.description);
      const isOwner = entry.dataOwner?.toLowerCase() === identity;
      const reported = { googleCalendarId: entry.id, label: entry.summary ?? null };
      const ours = token !== null && ownedByLuke(entry, identity, ownerTag);
      if (ours) owned++;
      const binding = bindingOf.get(entry.id);
      if (binding) {
        if (!isOwner) report.boundNotOwned.push(reported);
        else await keepBoundCalendarCurrent(logger, entry, binding, ownerTag, failures);
        continue;
      }
      if (!token || !ours) {
        if (token?.ownerTag === ownerTag) report.forgedTokens.push(reported);
        else if (!token && isOwner && entry.summary?.startsWith(LEGACY_SUMMARY_PREFIX)) report.legacyOrphans.push(reported);
        continue;
      }
      const pair = pairOf(token.seasonCalendarId, token.functionId);
      const brandId = brandOf.get(token.seasonCalendarId);
      const boundCalendar = boundCalendarOfPair.get(pair);
      // The pair's binding names a calendar Luke cannot list (reported below): this one may be all it has left.
      if (boundCalendar !== undefined && !listedIds.has(boundCalendar)) continue;
      if (boundCalendar !== undefined || adopted.has(pair)) {
        candidates.push({ googleCalendarId: entry.id, reason: 'unbound-duplicate' });
      } else if (brandId === undefined || !functionIds.has(token.functionId)) {
        candidates.push({ googleCalendarId: entry.id, reason: 'owner-gone' });
      } else {
        unboundNow.add(entry.id);
        // Adopted only once a previous GC saw it unbound too: a provisioner still sharing a calendar it
        // just made deletes it if the sharing fails, which would leave an adopted binding on nothing.
        if (!unboundAtLastGc.has(entry.id)) continue;
        const key = { seasonCalendarId: token.seasonCalendarId, companyFunctionId: token.functionId, brandId };
        // The lowest id per pair is adopted; a higher one is a duplicate, deleted with this run's deletions.
        try {
          const bound = await bindCalendar(prisma, logger, key, entry.id, false);
          adopted.add(pair);
          logger.info({ googleCalendarId: entry.id, adopted: bound.googleCalendarId === entry.id }, 'Google Calendar: unbound calendar adopted');
        } catch (err) {
          // Purged after the read: the next GC finds the pair gone and deletes the calendar.
          if (isForeignKeyViolation(err, FOREIGN_KEYS.googleBindingCalendar, FOREIGN_KEYS.googleBindingFunction)) continue;
          failures.push(err);
          logger.warn({ err, googleCalendarId: entry.id }, 'Google Calendar: unbound calendar not adopted');
        }
      }
    }
    unboundAtLastGc = unboundNow;

    // A binding whose calendar is not among Luke's: one that still answers is only reported; one that
    // answers 404 (deleted, or another identity's) is rebound once two GCs in a row saw it so (ADR-055).
    const goneNow = new Set<string>();
    let unanswered = 0;
    const unreachable = new Set<string>();
    const rebinds: GoneBinding[] = [];
    for (const b of bindings) {
      if (listedIds.has(b.googleCalendarId)) continue;
      const reportedBinding = { googleCalendarId: b.googleCalendarId, label: bindingLabel(b) };
      let reachable: boolean;
      try {
        reachable = await withRetry(() => calendarReachable(b.googleCalendarId));
      } catch (err) {
        // Google did not say: nothing is decided about this binding now, and it counts as gone for
        // the "every binding gone" hold, so one unanswered check cannot let a wrong identity through.
        failures.push(err);
        unanswered++;
        if (unreachableCalendars.has(b.googleCalendarId)) unreachable.add(b.googleCalendarId);
        continue;
      }
      if (reachable) {
        report.bindingsNotListed.push(reportedBinding);
        continue;
      }
      report.bindingsGone.push(reportedBinding);
      unreachable.add(b.googleCalendarId);
      const observed = `${b.id}:${b.googleCalendarId}`;
      goneNow.add(observed);
      if (goneAtLastGc.has(observed)) rebinds.push({ ...b, label: reportedBinding.label });
    }
    goneAtLastGc = goneNow;
    unreachableCalendars = unreachable;
    for (const { googleCalendarId } of mapped) {
      if (!bindingOf.has(googleCalendarId)) report.mappedUnbound.push({ googleCalendarId, label: null });
    }
    recordReport(logger, report);

    failures.push(...(await deleteDecidedCalendars(prisma, logger, candidates, owned)));
    failures.push(...(await rebindGoneCalendars(prisma, logger, rebinds, { bindings: bindings.length, gone: goneNow.size + unanswered })));
  });
  await recordGoogleOutcome(prisma, logger, 'cleanup', outcomeOf(failures, true));
}

/**
 * Gives a bound calendar Luke owns the title and token Luke would give it today (#321): a renamed
 * function, brand or season reaches the title at the next GC. One patch for both, only when one differs.
 */
async function keepBoundCalendarCurrent(
  logger: SyncLogger,
  entry: { id: string; summary?: string | null; description?: string | null },
  binding: { seasonCalendarId: string; companyFunctionId: string; seasonCalendar: { brand: { code: string }; season: { code: string } }; companyFunction: { name: string } },
  ownerTag: string,
  failures: unknown[]
) {
  const summary = buildCalendarSummary(binding.seasonCalendar.brand.code, binding.seasonCalendar.season.code, binding.companyFunction.name);
  const fields: { summary?: string; description?: string } = {};
  if (entry.summary !== summary) fields.summary = summary;
  if (parseCalendarToken(entry.description)?.ownerTag !== ownerTag) {
    fields.description = calendarToken({ ownerTag, seasonCalendarId: binding.seasonCalendarId, functionId: binding.companyFunctionId });
  }
  if (Object.keys(fields).length === 0) return;
  await withRetry(() => patchCalendar(entry.id, fields)).catch((err: unknown) => {
    failures.push(err);
    logger.warn({ err, googleCalendarId: entry.id }, 'Google Calendar: title or token not written on a bound calendar');
  });
}

/** Keeps the report for the settings page, and logs it when it changed and is not empty. */
function recordReport(logger: SyncLogger, report: Omit<GoogleCleanupReport, 'checkedAt'>) {
  const key = JSON.stringify(report);
  if (key !== lastReportKey && Object.values(report).some(list => list.length > 0)) {
    logger.warn(report, 'Google Calendar: calendars the GC reports and leaves unchanged');
  }
  lastReportKey = key;
  lastReport = { checkedAt: new Date(), ...report };
}

/**
 * The calendar GC's deletions (ADR-054): as `deleteDecided` for copies, maintenance re-read past
 * its cache first, then the brake — more than 3, or at least 2 and more than 20 % of the calendars
 * Luke owns under its tag — holding the whole set until an administrator confirms its digest. Each
 * deleted calendar is logged and audited as the system's. Returns Google's refusals.
 */
async function deleteDecidedCalendars(
  prisma: PrismaClient,
  logger: SyncLogger,
  candidates: { googleCalendarId: string; reason: CalendarDeleteReason }[],
  owned: number
): Promise<unknown[]> {
  if (candidates.length === 0) {
    heldDeletions.delete(GOOGLE_CALENDARS_UNIT);
    return [];
  }
  const count = candidates.length;
  const gate = await gateDeletions(prisma, logger, GOOGLE_CALENDARS_UNIT, candidates.map(c => c.googleCalendarId), {
    record: true,
    overBrake: async () => count > BRAKE_MAX_CALENDARS || (count >= BRAKE_MIN_CALENDARS && count > BRAKE_MAX_SHARE * owned),
    notice: async () => `${count} calendari Google che Luke non usa più attendono la conferma di un amministratore per essere eliminati.`,
  });
  if (gate !== 'delete') return [];
  const results = await deleteAllOnGoogle(candidates, c => deleteCalendar(c.googleCalendarId));
  const done = candidates.filter((_, i) => results[i].status === 'fulfilled');
  if (done.length > 0) logger.warn({ calendars: done }, 'Google Calendar: calendars Luke no longer uses deleted');
  for (const { googleCalendarId, reason } of done) {
    await logAudit({ prisma, logger }, {
      action: 'GOOGLE_CALENDAR_AUTO_DELETE', targetType: 'GoogleCalendar', targetId: googleCalendarId, result: 'SUCCESS',
      metadata: { reason },
    });
  }
  return rejectionsOf(results);
}

/**
 * Rebinds the bindings whose calendar answered 404 at two GCs in a row (ADR-055, #322): the binding
 * and the mappings naming that calendar go, so the sweep's passes provision a new calendar for the
 * pair and write its events there. Through the brake as one unit (`GOOGLE_REBIND_UNIT`): more than 3,
 * or at least 2 and more than 20 % of the bindings, or every binding unreachable (one included: a
 * wrong identity or credential) waits for an administrator. Each rebind runs under the pair's calendar
 * lock, the one every pass takes, and deletes the binding only while it still names the calendar seen
 * gone. A pair whose lock is busy is left, still confirmed, to the next GC. The admins are told why,
 * held or not: each new calendar is shared again with its readers, and Google emails them.
 */
async function rebindGoneCalendars(
  prisma: PrismaClient,
  logger: SyncLogger,
  gone: GoneBinding[],
  counts: { bindings: number; gone: number }
): Promise<unknown[]> {
  if (gone.length === 0) {
    heldDeletions.delete(GOOGLE_REBIND_UNIT);
    return [];
  }
  const keyOf = (b: GoneBinding) => `${b.seasonCalendarId}:${b.companyFunctionId}:${b.googleCalendarId}`;
  const count = gone.length;
  const gate = await gateDeletions(prisma, logger, GOOGLE_REBIND_UNIT, gone.map(keyOf), {
    record: true,
    overBrake: async () => counts.gone === counts.bindings
      || count > BRAKE_MAX_CALENDARS || (count >= BRAKE_MIN_CALENDARS && count > BRAKE_MAX_SHARE * counts.bindings),
    title: REBIND_NOTICE_TITLE,
    notice: async () => `${count} calendari Google non rispondono più a Luke (eliminati, o di un altro account): ${gone.map(b => b.label).join(', ')}. Luke li ricrea dopo la conferma di un amministratore e li condivide di nuovo con i lettori.`,
  });
  if (gate !== 'delete') return [];

  const busy: GoneBinding[] = [];
  const rebound: GoneBinding[] = [];
  const failures: unknown[] = [];
  for (const b of gone) {
    try {
      const done = await withSchedulerLock(prisma, `google-sync:${b.seasonCalendarId}`, () => rebind(prisma, logger, b))();
      if (done === undefined) busy.push(b);
      else if (done) rebound.push(b);
    } catch (err) {
      // Rolled back whole: the binding stays, and the next GC tries again.
      failures.push(err);
      logger.error({ err, bindingId: b.id }, 'Google Calendar: binding to a gone calendar not removed');
    }
  }
  if (rebound.length > 0) {
    // Once per set rebound: readers are about to get Google's share email, and the admins hear why first.
    await notifyDeduped(prisma, `google-sync:rebind:${digestOf(rebound.map(keyOf))}`, SYSTEM_FAILURE_DEDUP_MS, () => notifyAdmins(prisma, {
      category: 'SYSTEM',
      title: REBIND_NOTICE_TITLE,
      message: `${rebound.length} calendari Google non rispondevano più a Luke (eliminati, o di un altro account): ${rebound.map(b => b.label).join(', ')}. Luke li ricrea ora e li condivide di nuovo con i lettori.`,
      link: '/settings/google',
    })).catch((err: unknown) => logger.error({ err }, 'Google Calendar: rebind notice not sent'));
  }
  // The administrator confirmed these pairs too: the next GC rebinds them without asking again.
  if (busy.length > 0) {
    heldDeletions.set(GOOGLE_REBIND_UNIT, { digest: digestOf(busy.map(keyOf)), count: busy.length, heldAt: new Date(), confirmed: true });
  }
  return failures;
}

/** One rebind, in one transaction: the binding only while it names the calendar seen gone, then its mappings there, then the audit row. */
async function rebind(prisma: PrismaClient, logger: SyncLogger, b: GoneBinding): Promise<boolean> {
  const done = await prisma.$transaction(async tx => {
    const { count } = await tx.googleCalendarBinding.deleteMany({
      where: { id: b.id, seasonCalendarId: b.seasonCalendarId, companyFunctionId: b.companyFunctionId, googleCalendarId: b.googleCalendarId },
    });
    if (count !== 1) return false;
    await tx.googleEventMapping.deleteMany({
      where: { companyFunctionId: b.companyFunctionId, googleCalendarId: b.googleCalendarId, event: { calendarId: b.seasonCalendarId } },
    });
    await logAudit({ prisma, logger }, {
      action: 'GOOGLE_CALENDAR_REBIND', targetType: 'SeasonCalendar', targetId: b.seasonCalendarId, result: 'SUCCESS',
      metadata: { functionId: b.companyFunctionId, reason: 'calendar-gone' },
    }, { tx });
    return true;
  });
  if (done) {
    unreachableCalendars.delete(b.googleCalendarId);
    logger.warn({ seasonCalendarId: b.seasonCalendarId, functionId: b.companyFunctionId, googleCalendarId: b.googleCalendarId }, 'Google Calendar: binding to a gone calendar removed; the next pass makes a new one');
  }
  return done;
}

// ─── Reader reconcile ─────────────────────────────────────────────────────────

/** The last unmanaged-rule report, logged again only when it changes. */
let lastUnmanagedReport = '';

/**
 * Addresses inserted per binding on the previous pass. One inserted again means Google did not keep
 * the reader under it — an alias Google no longer resolves (#243): the share email and the access
 * flap would repeat every pass. Per process: a restart needs two passes to see it again.
 */
const insertedLastPass = new Map<string, Set<string>>();

/**
 * Brings the ACL of every provisioned Google calendar back to what Luke grants (`syncCalendarAcl`):
 * readers from `getCalendarReaderEmails`, the domain rule read-only. Revokes whoever lost access in Luke (left a team, team lost the
 * brand or was deactivated, user deactivated or pending, address changed) and adds whoever gained
 * it. Each calendar is reconciled on its own: one failure does not stop the others. Rules Luke does
 * not manage are reported, aggregated per pass, never changed.
 *
 * Runs with event sync off too, as long as credentials exist. A failed calendar or a refused reader
 * change makes the recorded outcome a failure; a pass that read no ACL records nothing.
 *
 * @returns Counts for the pass, or null when Google is not configured.
 */
export async function reconcileGoogleReaders(
  prisma: PrismaClient,
  logger: SyncLogger
): Promise<{ calendars: number; added: number; removed: number; failed: number } | null> {
  const creds = await googleClientFor(prisma, logger, 'readers', { requireSyncEnabled: false });
  if (!creds) return null;

  const bindings = await prisma.googleCalendarBinding.findMany({
    where: { isProvisioned: true },
    select: {
      id: true, googleCalendarId: true, companyFunctionId: true, companyFunction: { select: { name: true } },
      seasonCalendar: { select: { brandId: true, brand: { select: { name: true } }, season: { select: { name: true } } } },
    },
  });

  // The same (function, brand) pair repeats across seasons: one query per pair.
  const readersByPair = new Map<string, Promise<string[]>>();
  const unmanaged = new Map<string, number>();
  let added = 0;
  let removed = 0;
  let failed = 0;
  /** Whether Google returned a calendar's ACL: a 404 calendar is no read. */
  let readAcl = false;
  /** Refused reader changes and failed calendars, for the recorded outcome. */
  const failures: unknown[] = [];

  for (const b of bindings) {
    // A calendar already known to answer 404 is not asked again: a failure naming it until the GC rebinds it (ADR-055).
    if (unreachableCalendars.has(b.googleCalendarId)) {
      failed++;
      failures.push(unreachableCalendarError(b));
      continue;
    }
    const pair = `${b.companyFunctionId}:${b.seasonCalendar.brandId}`;
    let readers = readersByPair.get(pair);
    if (!readers) {
      readers = getCalendarReaderEmails(b.companyFunctionId, b.seasonCalendar.brandId, prisma);
      readersByPair.set(pair, readers);
    }

    try {
      const result = await syncCalendarAcl(b.googleCalendarId, await readers);
      readAcl = true;
      added += result.added;
      removed += result.removed;
      if (result.errors.length > 0) {
        failures.push(result.errors[0]);
        logger.warn(
          { bindingId: b.id, unsettled: result.errors.length, err: result.errors[0] },
          'Some readers were refused by Google or could not be resolved; retried on the next pass'
        );
      }
      const previous = insertedLastPass.get(b.id);
      const reinserted = result.inserted.filter(address => previous?.has(address)).length;
      if (result.inserted.length > 0) insertedLastPass.set(b.id, new Set(result.inserted));
      else insertedLastPass.delete(b.id);
      if (reinserted > 0) {
        failures.push(new Error('Google did not keep readers inserted on the previous pass'));
        logger.warn(
          { bindingId: b.id, reinserted },
          'Google did not keep readers under the addresses Luke inserted; alias not resolved?'
        );
      }
      for (const r of result.unmanaged) {
        const key = `${r.role}/${r.scopeType}`;
        unmanaged.set(key, (unmanaged.get(key) ?? 0) + 1);
      }
    } catch (err) {
      // What this pass inserted is unknown: the next pass has nothing to compare against.
      insertedLastPass.delete(b.id);
      // A calendar that answers 404 is the GC's to rebind (ADR-055): a failure naming it until then.
      if (googleErrorStatus(err) === 404) {
        failed++;
        failures.push(unreachableCalendarError(b));
        logger.warn({ bindingId: b.id, googleCalendarId: b.googleCalendarId }, 'Google Calendar: the calendar of a binding answers 404');
        continue;
      }
      failed++;
      failures.push(err);
      logger.error({ err, bindingId: b.id }, 'Google Calendar reader reconcile failed for a calendar');
    }
  }

  const current = new Set(bindings.map(b => b.id));
  for (const id of insertedLastPass.keys()) if (!current.has(id)) insertedLastPass.delete(id);

  const unmanagedRules = Object.fromEntries([...unmanaged].sort());
  const report = JSON.stringify(unmanagedRules);
  if (report !== lastUnmanagedReport && unmanaged.size > 0) {
    logger.warn(
      { unmanagedRules },
      'Google calendars carry ACL rules Luke does not manage; left unchanged'
    );
  }
  lastUnmanagedReport = report;

  logger.info({ calendars: bindings.length, added, removed, failed }, 'Google Calendar readers reconciled');
  await recordGoogleOutcome(prisma, logger, 'readers', outcomeOf(failures, readAcl));
  return { calendars: bindings.length, added, removed, failed };
}

// ─── Subscription info ────────────────────────────────────────────────────────

/**
 * Lists the provisioned Google Calendars for a season calendar, one per company function,
 * for display in the "subscribe" panel. Only includes bindings that have actually been
 * provisioned (a Google Calendar was created for them).
 *
 * Scoped to the requesting user by the rule the Google readers follow (`getCalendarReaderEmails`):
 * admins see every section, anyone else a section only when one of their teams holds both its
 * function and the calendar's brand.
 */
export async function listGoogleCalendarBindings(
  calendarId: string,
  prisma: PrismaClient,
  userId: string,
  userRole?: Role
): Promise<{ companyFunctionId: string; functionName: string; googleCalendarId: string }[]> {
  const [{ functionBrands }, bindings] = await Promise.all([
    getUserAllowedIds(userId, prisma, userRole),
    prisma.googleCalendarBinding.findMany({
      where: { seasonCalendarId: calendarId, isProvisioned: true },
      include: { companyFunction: { select: { name: true } }, seasonCalendar: { select: { brandId: true } } },
    }),
  ]);
  return bindings
    .filter(b => functionBrands === null || functionBrands.get(b.companyFunctionId)?.has(b.seasonCalendar.brandId))
    .map(b => ({
      companyFunctionId: b.companyFunctionId,
      functionName: b.companyFunction.name,
      googleCalendarId: b.googleCalendarId,
    }));
}
