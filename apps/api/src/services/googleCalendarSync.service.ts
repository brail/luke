
import { createHash, randomUUID } from 'node:crypto';

import { TRPCError } from '@trpc/server';
import pLimit from 'p-limit';
import { z } from 'zod';

import {
  createGoogleCalendarClient,
  desiredFunctionIds,
  GoogleEventIdsExhaustedError,
  isRetryableGoogleError,
  needsWrite,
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
  syncCalendarAcl,
  googleErrorStatus,
  withRetry,
  type CalendarConfig,
  type GoogleEventMappingRecord,
  type ListedEvent,
  type MilestoneForSync,
  type SyncContext,
} from '@luke/calendar';
import { planningGroupName, toErrorMessage, type Role } from '@luke/core';
import type { PrismaClient } from '@luke/db';

import { APPROVED_USER_WHERE } from '../lib/approvedUsers.js';
import { logAudit } from '../lib/auditLog.js';
import { GOOGLE_SYNC_RUNNING, tryClaimBackupWork } from '../lib/backup/exclusion.js';
import { getConfig, getConfigOrDefault, prepareConfigWrite } from '../lib/configManager.js';
import { FOREIGN_KEYS, isForeignKeyViolation } from '../lib/error.js';
import { isMaintenanceActiveNow } from '../lib/maintenanceMode.js';
import { brandSeasonLabel, notifyAdmins, notifyDeduped, SYSTEM_FAILURE_DEDUP_MS } from '../lib/notifications.js';
import { withSchedulerLock } from '../lib/schedulerLock.js';

import { teamGrantsFunctionAndBrand } from './calendarAudience.service.js';
import { getUserAllowedIds } from './context.service.js';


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
 * (single events and calendar reconcile), reader reconcile, deletes. Separate rows, so the reader
 * job's success every 10 minutes cannot hide a failing event sync.
 */
const GOOGLE_SYNC_OPERATIONS = ['events', 'readers', 'delete'] as const;
type GoogleSyncOperation = (typeof GOOGLE_SYNC_OPERATIONS)[number];

const statusKey = (operation: GoogleSyncOperation) => `google-calendar:${operation}` as const;

const FAILURE_TITLES: Record<GoogleSyncOperation, string> = {
  events: 'Google Calendar: sincronizzazione eventi non riuscita',
  readers: 'Google Calendar: lettori dei calendari non aggiornati',
  delete: 'Google Calendar: eliminazioni non riuscite',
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
 * nothing. Never throws (`cleanUpAfterPurge` awaits the deletes): a failed write or notice is
 * logged, and the sync's own result stands.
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
 * The Google Calendar readers of one (season calendar, function) pair: active admins, plus active
 * members of an active team that holds both the function and the season calendar's brand. Users
 * pending approval read nothing.
 */
export async function getCalendarReaderEmails(
  companyFunctionId: string,
  brandId: string,
  prisma: PrismaClient
): Promise<string[]> {
  const users = await prisma.user.findMany({
    where: {
      ...APPROVED_USER_WHERE,
      OR: [
        { role: 'admin' },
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
      try {
        // A refused reader change is retried by the next `reconcileGoogleReaders` pass; a calendar
        // whose ACL could not be read or whose domain rule could not be pinned is not bound.
        await syncCalendarAcl(googleCalendarId, await getCalendarReaderEmails(companyFunctionId, cal.brandId, prisma));
      } catch (err) {
        // No binding will point at it: delete it rather than leave it with the org's default
        // sharing, out of every reconcile — only one this call created; an adopted one may be
        // another runner's. Best effort: the sync's own error is the one reported.
        if (created) {
          await withRetry(() => deleteCalendar(googleCalendarId)).catch((deleteErr: unknown) =>
            logger.warn({ err: deleteErr, googleCalendarId }, 'Google Calendar: a calendar left unshared was not deleted'));
        }
        throw err;
      }

      // Insert if absent: of two concurrent provisioners, the first bind wins and the other uses it.
      await prisma.googleCalendarBinding.createMany({
        data: [{ ...pair, googleCalendarId, isProvisioned: true }],
        skipDuplicates: true,
      });
      const bound = await prisma.googleCalendarBinding.findUniqueOrThrow({ where: { seasonCalendarId_companyFunctionId: pair } });
      if (bound.googleCalendarId !== googleCalendarId && created) {
        await withRetry(() => deleteCalendar(googleCalendarId)).catch(err =>
          logger.warn({ err, googleCalendarId }, 'Google Calendar: a calendar that lost its bind was not deleted'));
      }
      return bound;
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

/** A sync refused while maintenance is active (owner D8). */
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
 * (calendar budget), copies whose deletion waits for an administrator (the brake).
 */
export interface PassResult {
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

/** How often the full pass over a calendar also audits its copies on Google (D4). */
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
      if (isRetryableGoogleError(err)) throw err;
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
  const bindings = await prisma.googleCalendarBinding.findMany({ where: { seasonCalendarId: calendarId, isProvisioned: true } });
  const failures: unknown[] = [];
  const listed = scope === 'all' && auditDue(calendarId)
    ? await listBoundCalendars(logger, calendarId, bindings.map(b => b.googleCalendarId), failures)
    : null;
  const [events, storedMappings] = await Promise.all([
    prisma.calendarEvent.findMany({ where: eventWhere, include: MILESTONE_INCLUDE, orderBy: [{ startAt: 'asc' }, { id: 'asc' }] }),
    prisma.googleEventMapping.findMany({ where: { event: eventWhere } }),
  ]);
  const failed = failedLastPass.get(calendarId) ?? new Set<string>();
  const milestones = events
    .map(mapMilestone)
    .sort((a, b) => Number(failed.has(a.id)) - Number(failed.has(b.id)));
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
  const toWrite = milestones.filter(m => needsWrite(m, mappingsOf(m.id), bound));
  const toDelete: DecidedCopy[] = [...milestones.flatMap(m => undesiredMappings(m, mappingsOf(m.id))), ...audit.copies];

  const result: PassResult = { written: 0, deleted: 0, failed: 0, deferred: 0, held: 0 };
  let calledGoogle = (listed?.size ?? 0) > 0;
  let outage = false;
  if (toWrite.length > 0) {
    const base = await buildSyncContext(calendarId, prisma, logger, run.ownerTag);
    const ctx: SyncContext = {
      ...base,
      getOrCreateBinding: async functionId => bindingOf.get(functionId) ?? base.getOrCreateBinding(functionId),
      getMappings: async eventId => mappingsOf(eventId),
    };
    // Functions whose calendar this pass already asked for: their later events need none.
    const requested = new Set(bound.keys());
    for (const m of toWrite) {
      const unbound = desiredFunctionIds(m).filter(functionId => !requested.has(functionId));
      if (run.provisions) {
        if (unbound.length > run.provisions.remaining) {
          result.deferred++;
          continue;
        }
        run.provisions.remaining -= unbound.length;
      }
      for (const functionId of unbound) requested.add(functionId);
      try {
        if (await syncMilestone(m, ctx)) calledGoogle = true;
        failed.delete(m.id);
        result.written++;
      } catch (err) {
        failures.push(err);
        failed.add(m.id);
        result.failed++;
        logger.error({ err, calendarId, eventId: m.id }, 'Google Calendar: event not synced');
        // Google unreachable (or an unknown failure): the next events would fail the same way. An
        // event out of id generations fails alone, every pass: a refusal, not an outage.
        if (isRetryableGoogleError(err) && !(err instanceof GoogleEventIdsExhaustedError)) {
          outage = true;
          break;
        }
      }
    }
  }
  if (!outage) {
    const deletion = await deleteDecided(prisma, logger, calendarId, toDelete, scope === 'all');
    result.deleted = deletion.deleted;
    result.held = deletion.held;
    failures.push(...deletion.failures);
    if (deletion.calledGoogle) calledGoogle = true;
    // An audit counts once the pass acted on it: after an outage or under maintenance, the next pass audits again.
    if (listed && !deletion.postponed) auditedAt.set(calendarId, Date.now());
  }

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
/** Per season calendar, the deletion set the last full pass held. */
const heldDeletions = new Map<string, HeldDeletion>();

/** A copy to delete; one the audit found carries the etag it was listed with, and is deleted only while unchanged. */
type DecidedCopy = Pick<GoogleEventMappingRecord, 'eventId' | 'companyFunctionId' | 'googleCalendarId' | 'googleEventId'> & { etag?: string };

/** The digest naming a deletion set, whatever its order: what an administrator confirms. */
function digestOf(copies: DecidedCopy[]): string {
  const keys = copies.map(c => `${pairKey(c)}:${c.googleEventId}`).sort();
  return createHash('sha256').update(keys.join('\n')).digest('hex');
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
 * The one way a deletion decided by comparing Luke with Google reaches Google (ADR-054): copies no
 * calendar should show any more. Explicit deletes (an event deleted, a purge) keep their own path.
 * Re-reads maintenance past its cache right before deleting: maintenance, or a state that cannot be
 * read, deletes nothing now (a later pass does). A set over the brake is deleted whole only once an
 * administrator confirmed its digest, otherwise held whole; a full pass (`full`) records the set it
 * holds, and drops a held set once its deletions fall under the brake. Each deletion is logged with
 * its ids and audited per calendar run and reason; a copy Google does not confirm deleted keeps its
 * mapping, for the next pass. An audit copy changed since its listing (412) is kept until the next audit.
 */
async function deleteDecided(
  prisma: PrismaClient,
  logger: SyncLogger,
  calendarId: string,
  copies: DecidedCopy[],
  full: boolean
): Promise<{ deleted: number; held: number; failures: unknown[]; calledGoogle: boolean; postponed?: true }> {
  // A full pass replaces the held set whatever it finds: a confirmation releases only that set, now.
  const before = full ? heldDeletions.get(calendarId) : undefined;
  if (copies.length === 0) {
    if (full) heldDeletions.delete(calendarId);
    return { deleted: 0, held: 0, failures: [], calledGoogle: false };
  }
  if (await isMaintenanceActiveNow(prisma)) {
    logger.info({ calendarId, count: copies.length }, 'Google Calendar: deletions left for after maintenance');
    return { deleted: 0, held: 0, failures: [], calledGoogle: false, postponed: true };
  }
  if (full) heldDeletions.delete(calendarId);
  if (await overBrake(prisma, calendarId, copies.length)) {
    const digest = digestOf(copies);
    if (!(before?.confirmed && before.digest === digest)) {
      logger.warn({ calendarId, count: copies.length }, 'Google Calendar: deletions held for an administrator');
      const heldAt = before?.digest === digest ? before.heldAt : new Date();
      if (full) await holdDeletions(prisma, logger, calendarId, { digest, count: copies.length, heldAt, confirmed: false });
      return { deleted: 0, held: copies.length, failures: [], calledGoogle: false };
    }
  }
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

/** Records a held set and tells the admins, once per window. */
async function holdDeletions(prisma: PrismaClient, logger: SyncLogger, calendarId: string, held: HeldDeletion) {
  heldDeletions.set(calendarId, held);
  const { count } = held;
  // The notice is a courtesy: its failure must not fail the pass, which held the set already.
  await notifyDeduped(prisma, `google-sync:held-deletions:${calendarId}`, SYSTEM_FAILURE_DEDUP_MS, async () => {
    const calendar = await prisma.seasonCalendar.findUniqueOrThrow({
      where: { id: calendarId },
      select: { brand: { select: { name: true } }, season: { select: { name: true } } },
    });
    return notifyAdmins(prisma, {
      category: 'SYSTEM',
      title: 'Google Calendar: eliminazioni in attesa di conferma',
      message: `${brandSeasonLabel(calendar)}: ${count} copie di eventi da eliminare da Google Calendar attendono la conferma di un amministratore.`,
      link: '/settings/google',
    });
  }).catch((err: unknown) => logger.error({ err, calendarId }, 'Google Calendar: held-deletions notice not sent'));
}

/** The held deletion sets not yet confirmed, labelled by brand and season, for the Google settings page. */
export async function listHeldDeletions(prisma: PrismaClient) {
  const waiting = [...heldDeletions].filter(([, held]) => !held.confirmed);
  if (waiting.length === 0) return [];
  const calendars = await prisma.seasonCalendar.findMany({
    where: { id: { in: waiting.map(([calendarId]) => calendarId) } },
    select: { id: true, brand: { select: { name: true } }, season: { select: { name: true } } },
  });
  const labels = new Map(calendars.map(calendar => [calendar.id, brandSeasonLabel(calendar)]));
  // A calendar purged meanwhile has no label, and nothing left to confirm.
  return waiting.flatMap(([calendarId, { count, digest, heldAt }]) => {
    const label = labels.get(calendarId);
    return label ? [{ calendarId, label, count, digest, heldAt }] : [];
  });
}

/** A confirmation naming a set that is no longer the one held. */
const HELD_DELETIONS_CHANGED = 'Le eliminazioni in attesa sono cambiate: ricarica la pagina';

/**
 * Releases held deletion sets (ADR-054, #110): each unit must name the digest held now, or nothing is
 * recorded. `audit` records each release first: a release that cannot be audited does not happen.
 * Then the sets leave the held list, and the pass asked for here over each calendar deletes its
 * set once (a set that changed meanwhile is held again).
 *
 * @throws {TRPCError} CONFLICT `HELD_DELETIONS_CHANGED` when a unit's set changed or is gone.
 */
export async function confirmHeldDeletions(
  prisma: PrismaClient,
  logger: SyncLogger,
  units: { calendarId: string; digest: string }[],
  audit: (unit: { calendarId: string; count: number }) => Promise<void>
): Promise<number> {
  const confirmed = units.map(unit => {
    const held = heldDeletions.get(unit.calendarId);
    if (!held || held.confirmed || held.digest !== unit.digest) {
      throw new TRPCError({ code: 'CONFLICT', message: HELD_DELETIONS_CHANGED });
    }
    return { calendarId: unit.calendarId, count: held.count, held };
  });
  for (const { calendarId, count } of confirmed) await audit({ calendarId, count });
  for (const { calendarId, held } of confirmed) {
    held.confirmed = true;
    void requestGoogleSync(prisma, logger, calendarId, 'all');
  }
  return confirmed.length;
}

/** A run that did not start, and why, in the words the person who asked for it reads. */
type Refused = { refused: string };

/**
 * One pass over a calendar, if it may run: a restore excludes it (and is refused while it runs),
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
  const claim = tryClaimBackupWork(undefined, GOOGLE_SYNC_RUNNING);
  if (typeof claim === 'string') return { refused: claim };
  try {
    if (await isMaintenanceActiveNow(prisma)) return { refused: GOOGLE_SYNC_MAINTENANCE };
    const run = knownRun ?? (await prepareRun(prisma, logger));
    if (!run) return null;
    const result = await withSchedulerLock(prisma, `google-sync:${calendarId}`, () =>
      failureRecorded(prisma, logger, 'events', () => syncCalendarPass(prisma, logger, calendarId, scope, run))
    )();
    return result ?? 'busy';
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

/** New Google calendars one sweep may create: Google blocks an account that creates many in a short time (D5). */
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
    void requestGoogleSync(prisma, logger, calendarId, 'all');
    return { status: 'queued' };
  }
  if (outcome === null) return { status: 'done', synced: 0, errors: 0, held: 0 };
  if ('refused' in outcome) throw new TRPCError({ code: 'CONFLICT', message: outcome.refused });
  return { status: 'done', synced: outcome.written, errors: outcome.failed, held: outcome.held };
}

// ─── Reader reconcile ─────────────────────────────────────────────────────────

/** Bindings whose Google calendar answered 404, warned once per process: it will not come back. */
const missingCalendarsWarned = new Set<string>();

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
    select: { id: true, googleCalendarId: true, companyFunctionId: true, seasonCalendar: { select: { brandId: true } } },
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
      if (googleErrorStatus(err) === 404) {
        if (!missingCalendarsWarned.has(b.id)) {
          missingCalendarsWarned.add(b.id);
          logger.warn({ bindingId: b.id }, 'Google calendar of a binding no longer exists in Google');
        }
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
