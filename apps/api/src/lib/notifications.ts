
import { setTimeout as delay } from 'timers/promises';

import { CATEGORY_LEVEL_EVENT_KEY, calendarLink, fullName, type CalendarChangeKey, type CalendarEventKey } from '@luke/core';
import type { PrismaClient, NotificationCategory, Prisma } from '@luke/db';

import { resolveEventAudience, resolveEventAudienceOne } from '../services/calendarAudience.service';

import { APPROVED_ADMIN_WHERE, APPROVED_USER_WHERE } from './approvedUsers';
import { isUniqueViolation } from './error';
import { PERSON_REFERENCE_SELECT } from './personReference';
import { sseStore } from './sseStore';


/** A notification as every sender stores it. */
export interface NotificationRow {
  userId: string;
  category: NotificationCategory;
  title: string;
  message: string;
  link?: string | null;
  data?: Record<string, unknown>;
}

/** Parameters for creating a single in-app notification. */
interface CreateNotificationParams extends NotificationRow {
  /** Optional fine-grained CALENDAR event key — see `receives`. */
  eventKey?: CalendarEventKey;
}

/** How a calendar is named in a notice or an email: "brand · season". */
export function brandSeasonLabel(calendar: { brand: { name: string }; season: { name: string } }): string {
  return `${calendar.brand.name} · ${calendar.season.name}`;
}

/** Stored preferences, by user then event key (`CATEGORY_LEVEL_EVENT_KEY` for the category row). */
export type Preferences = Map<string, Map<string, boolean>>;

export async function preferencesOf(
  prisma: PrismaClient,
  userIds: string[],
  category: NotificationCategory,
  eventKeys: string[],
): Promise<Preferences> {
  const rows = await prisma.notificationPreference.findMany({
    where: { userId: { in: userIds }, category, eventKey: { in: [...new Set([...eventKeys, CATEGORY_LEVEL_EVENT_KEY])] } },
    select: { userId: true, eventKey: true, enabled: true },
  });
  const byUser: Preferences = new Map();
  for (const r of rows) byUser.set(r.userId, (byUser.get(r.userId) ?? new Map()).set(r.eventKey, r.enabled));
  return byUser;
}

/**
 * The one rule every sender applies — a single notification, a grouped notice, the digest: the
 * category is the master switch, and a key the user switched off mutes that kind too. Nothing stored
 * means on. `CATEGORY_LEVEL_EVENT_KEY` asks for the category alone.
 */
export function receives(prefs: Preferences, userId: string, eventKey: string): boolean {
  const mine = prefs.get(userId);
  return mine?.get(CATEGORY_LEVEL_EVENT_KEY) !== false && mine?.get(eventKey) !== false;
}

/** Those of `userIds` who receive `category` notifications of `eventKey` (`receives`). */
export async function recipientsOf(
  prisma: PrismaClient,
  userIds: string[],
  category: NotificationCategory,
  eventKey?: CalendarEventKey,
): Promise<string[]> {
  if (userIds.length === 0) return [];
  const key = eventKey ?? CATEGORY_LEVEL_EVENT_KEY;
  const prefs = await preferencesOf(prisma, userIds, category, [key]);
  return userIds.filter(id => receives(prefs, id, key));
}

/**
 * Creates a single in-app notification for a user who receives it (`recipientsOf`), and pushes an
 * SSE ping to their connected clients.
 */
export async function createNotification(
  prisma: PrismaClient,
  params: CreateNotificationParams
): Promise<void> {
  if ((await recipientsOf(prisma, [params.userId], params.category, params.eventKey)).length === 0) return;
  await insertNotifications(prisma, [params]);
}

/**
 * Shared core: filters disabled prefs, bulk-creates notifications, SSE-pings each recipient.
 * Exported (not just used internally by `notifyAdmins`/`notifyAllUsers`) so a caller that
 * already has the recipient id list on hand — e.g. because it also needs it for something
 * else in the same request — can call this directly instead of forcing another `user.findMany`
 * through `notifyAllUsers`'s own internal query.
 *
 * @returns Whether anyone received it.
 */
export async function bulkNotify(
  prisma: PrismaClient,
  userIds: string[],
  params: Omit<NotificationRow, 'userId'>
): Promise<boolean> {
  const toNotify = await recipientsOf(prisma, userIds, params.category);
  return insertNotifications(prisma, toNotify.map(userId => ({ userId, ...params })));
}

/**
 * Inserts `rows` in one statement and pings each recipient over SSE. No preference check (`recipientsOf`).
 *
 * @returns Whether there was anything to insert.
 */
export async function insertNotifications(prisma: PrismaClient, rows: NotificationRow[]): Promise<boolean> {
  if (!(await writeNotifications(prisma, rows))) return false;
  pingRecipients(rows);
  return true;
}

/**
 * Pings each recipient of `rows` over SSE. A caller that wrote them in a transaction
 * (`writeNotifications`) calls it after the commit, never before nor after a rollback.
 */
export function pingRecipients(rows: Pick<NotificationRow, 'userId'>[]): void {
  for (const { userId } of rows) sseStore.pushToUser(userId, { type: 'notification', payload: {} });
}

/**
 * Inserts `rows` in one statement through `db`, a transaction client included, without the SSE ping
 * (`pingRecipients`). No preference check (`recipientsOf`).
 *
 * @returns Whether there was anything to insert.
 */
export async function writeNotifications(
  db: PrismaClient | Prisma.TransactionClient,
  rows: NotificationRow[]
): Promise<boolean> {
  if (rows.length === 0) return false;
  await db.notification.createMany({
    data: rows.map(r => ({
      userId: r.userId,
      category: r.category,
      title: r.title,
      message: r.message,
      link: r.link ?? null,
      // `data` is built by the senders from JSON-safe values; Prisma types the column as InputJsonValue.
      data: (r.data ?? undefined) as Prisma.InputJsonValue | undefined,
    })),
  });
  return true;
}

// ─── Aggregation buffer for calendar notifications ─────────────────────────────

/** How long an entry collects changes before the periodic flush sends it. */
export const CALENDAR_BUFFER_WINDOW_MS = 3 * 60 * 1000;

/** One `notifyCalendarChange` call held in a buffer entry. */
interface BufferedChange {
  titleSuffix: string;
  message: string;
  link: string;
  /** `CATEGORY_LEVEL_EVENT_KEY` for a call without a key: only the category applies to it. */
  eventKey: string;
}

interface CalendarBufferEntry {
  actorName: string;
  calendarId: string | undefined;
  calendarLabel: string | null;
  /**
   * Per recipient, the calls they were in the audience of. At flush a recipient hears of those they
   * have not muted (`receives`): one by its own title, message and link, several by their count.
   */
  heardBy: Map<string, BufferedChange[]>;
  firstCallAt: number;
}

const calendarBuffer = new Map<string, CalendarBufferEntry>();

/** Drops the buffered calendar changes: a restore replaced the events and people they name (#311). */
export function dropCalendarNotificationBuffer(): void {
  calendarBuffer.clear();
}

function calendarBufferKey(actorId: string, calendarId: string | undefined): string {
  return `${actorId}::${calendarId ?? '_none'}`;
}

/** Records one call in `entry`, once for each of `userIds`. */
function addChange(entry: CalendarBufferEntry, userIds: string[], change: BufferedChange): void {
  for (const id of new Set(userIds)) {
    const heard = entry.heardBy.get(id);
    if (heard) heard.push(change);
    else entry.heardBy.set(id, [change]);
  }
}

/**
 * Sends a CALENDAR-category notification about a calendar event change to all users who can see
 * the event(s) (`resolveEventAudience` — brand-scoped, per-function or per-user grant), excluding
 * the actor.
 *
 * - `eventId`: fetch visibility live for a single event (create/update/status change)
 * - `eventIds`: batch fetch visibility for multiple events (applyTemplate, clone)
 * - `preloadedUserIds`: use pre-fetched snapshot (delete, where event no longer exists) — the
 *   caller is responsible for having already brand-filtered it (see `calendarDigestScheduler`'s
 *   delete branch for the pattern)
 * - `calendarId`: optional — resolves brand·season label appended to the message
 *
 * The link opens `eventId`, else `calendarId` (`calendarLink`).
 *
 * Does not send immediately: enqueues into a short in-memory buffer keyed by
 * (actorId, calendarId), flushed periodically by `flushDueCalendarNotifications`.
 * Multiple calls within the buffer window collapse into a single aggregated
 * notification instead of one per call — see that function for the flush logic.
 *
 * A request starts it as background work, not awaited (`runInBackground('calendar-notifications', …)`, #345),
 * catching and logging its failure.
 */
export async function notifyCalendarChange(
  prisma: PrismaClient,
  params: {
    eventId?: string;
    eventIds?: string[];
    preloadedUserIds?: string[];
    actorId: string;
    titleSuffix: string;
    message: string;
    calendarId?: string;
    /** The change's CALENDAR event key — see `CalendarBufferEntry.heardBy`. */
    eventKey?: CalendarChangeKey;
  }
): Promise<void> {
  let visibleUserIds: string[];
  if (params.preloadedUserIds) {
    visibleUserIds = params.preloadedUserIds;
  } else if (params.eventIds) {
    const map = await resolveEventAudience(params.eventIds, prisma);
    visibleUserIds = [...new Set(params.eventIds.flatMap(id => map.get(id) ?? []))];
  } else if (params.eventId) {
    visibleUserIds = await resolveEventAudienceOne(params.eventId, prisma);
  } else {
    visibleUserIds = [];
  }

  const allIds = visibleUserIds.filter(id => id !== params.actorId);
  if (allIds.length === 0) return;

  const change: BufferedChange = {
    titleSuffix: params.titleSuffix,
    message: params.message,
    link: calendarLink(params),
    eventKey: params.eventKey ?? CATEGORY_LEVEL_EVENT_KEY,
  };
  const key = calendarBufferKey(params.actorId, params.calendarId);
  const existing = calendarBuffer.get(key);
  if (existing) {
    addChange(existing, allIds, change);
    return;
  }

  const [actor, calendar] = await Promise.all([
    prisma.user.findUnique({
      where: { id: params.actorId },
      select: PERSON_REFERENCE_SELECT,
    }),
    params.calendarId
      ? prisma.seasonCalendar.findUnique({
          where: { id: params.calendarId },
          select: { brand: { select: { name: true } }, season: { select: { name: true } } },
        })
      : Promise.resolve(null),
  ]);

  // Another call for the same (actor, calendar) may have opened the entry while this one awaited:
  // join it rather than replace it.
  const opened = calendarBuffer.get(key);
  if (opened) {
    addChange(opened, allIds, change);
    return;
  }
  const entry: CalendarBufferEntry = {
    actorName: actor ? fullName(actor) : params.actorId,
    calendarId: params.calendarId,
    calendarLabel: calendar ? brandSeasonLabel(calendar) : null,
    heardBy: new Map(),
    firstCallAt: Date.now(),
  };
  addChange(entry, allIds, change);
  calendarBuffer.set(key, entry);
}

/**
 * Sends `entry`: each recipient is told of the changes they have not muted (`receives`) — one by its
 * own title, message and link, several by their count — and of nothing if they muted them all.
 */
async function flushCalendarEntry(prisma: PrismaClient, entry: CalendarBufferEntry): Promise<void> {
  const userIds = [...entry.heardBy.keys()];
  const prefs = await preferencesOf(prisma, userIds, 'CALENDAR', [...new Set([...entry.heardBy.values()].flat().map(c => c.eventKey))]);
  const label = entry.calendarLabel ? ` · ${entry.calendarLabel}` : '';

  await insertNotifications(prisma, userIds.flatMap((userId): NotificationRow[] => {
    const heard = (entry.heardBy.get(userId) ?? []).filter(c => receives(prefs, userId, c.eventKey));
    const [only] = heard;
    if (!only) return [];
    if (heard.length === 1) {
      return [{ userId, category: 'CALENDAR', title: `${entry.actorName} ${only.titleSuffix}`, message: `${only.message}${label}`, link: only.link }];
    }
    return [{
      userId,
      category: 'CALENDAR',
      title: `${entry.actorName} ha modificato ${heard.length} eventi`,
      message: `${heard.length} modifiche al calendario${label}`,
      link: calendarLink({ calendarId: entry.calendarId }),
      data: { aggregated: true, count: heard.length, calendarId: entry.calendarId ?? null },
    }];
  }));
}

type Logger = { error: (obj: unknown, msg?: string) => void };

/**
 * Entries out of the buffer whose send has not settled. With the buffer, it makes each entry owned
 * once: in the buffer, or by the one sender that took it out (`takeEntry`) until its send settles.
 */
const calendarInFlight = new Set<CalendarBufferEntry>();

/** How often the shutdown flush checks on sends it does not own. */
const FLUSH_POLL_MS = 25;

/** The calendar an entry is reported by. */
function calendarOf(entry: CalendarBufferEntry): string {
  return entry.calendarId ?? 'none';
}

/** Takes the first entry `pick` accepts out of the buffer: the caller owns it from now on. */
function takeEntry(pick: (entry: CalendarBufferEntry) => boolean): CalendarBufferEntry | undefined {
  for (const [key, entry] of calendarBuffer) {
    if (pick(entry)) {
      calendarBuffer.delete(key);
      return entry;
    }
  }
  return undefined;
}

/** Sends an entry taken out of the buffer; a failure is logged with its calendar and added to `failed`. */
async function sendEntry(prisma: PrismaClient, entry: CalendarBufferEntry, log: Logger, failed?: string[]): Promise<void> {
  calendarInFlight.add(entry);
  try {
    await flushCalendarEntry(prisma, entry);
  } catch (err) {
    log.error({ err, calendarId: entry.calendarId }, 'Failed to flush aggregated calendar notification');
    failed?.push(calendarOf(entry));
  } finally {
    calendarInFlight.delete(entry);
  }
}

/**
 * Flushes, one at a time, the buffered entries whose window has elapsed. Each is taken out of the
 * buffer when its own send starts, so a call for the same (actorId, calendarId) arriving meanwhile
 * opens a fresh entry and window, and the shutdown flush can still take those not yet started.
 */
export async function flushDueCalendarNotifications(prisma: PrismaClient, log: Logger): Promise<void> {
  const due = (entry: CalendarBufferEntry) => Date.now() - entry.firstCallAt >= CALENDAR_BUFFER_WINDOW_MS;
  for (let entry = takeEntry(due); entry; entry = takeEntry(due)) await sendEntry(prisma, entry, log);
}

/** What the shutdown flush could not confirm sent, by calendar. */
interface CalendarFlushReport {
  /** Still in the buffer: never sent. */
  buffered: string[];
  /** Sending when the flush ended, by it or by the periodic flush: maybe written. */
  inFlight: string[];
  /** Sends of this flush that failed. */
  failed: string[];
}

/**
 * The shutdown's flush: sends every buffered entry, whatever its window, one at a time, and waits
 * for sends the periodic flush started, until `until` (by default, until all have settled). Answers
 * what it could not confirm sent at its end.
 */
export async function flushAllCalendarNotifications(
  prisma: PrismaClient,
  log: Logger,
  until = Infinity
): Promise<CalendarFlushReport> {
  const failed: string[] = [];
  let own: Promise<void> | null = null;
  while (Date.now() < until) {
    if (!own) {
      const entry = takeEntry(() => true);
      if (entry) own = sendEntry(prisma, entry, log, failed).finally(() => (own = null));
      else if (calendarInFlight.size === 0) break;
    }
    const tick = delay(FLUSH_POLL_MS, undefined, { ref: false });
    await (own ? Promise.race([own, tick]) : tick);
  }
  return {
    buffered: [...calendarBuffer.values()].map(calendarOf),
    inFlight: [...calendarInFlight].map(calendarOf),
    failed,
  };
}

// ─── Dedup helper for periodic scheduler notifications ────────────────────────

export const SYSTEM_FAILURE_DEDUP_MS = 6 * 60 * 60 * 1000;

/**
 * Runs `send()` only if `windowMs` has elapsed since the last successful send for `key`.
 * The dedup ledger is persisted in `NotificationDedupKey` (not in-memory) so it survives
 * process restarts — otherwise every redeploy/restart would reset the window and re-fire
 * recurring notifications (e.g. sync failures, deadline notices) regardless of how
 * recently one was already sent.
 *
 * The window is claimed before the send, by a conditional write (rule 3): a `create` when the key
 * has no row (a unique violation means another caller holds it), or an `updateMany` on the
 * `lastSentAt` read (no row updated means another caller claimed it). So concurrent callers send
 * once. A send that reports no delivery (`false`, every recipient muted) or throws releases the
 * claim, under the same condition, so the next call retries instead of being silently suppressed
 * for the full window; a throw is rethrown.
 */
export async function notifyDeduped(
  prisma: PrismaClient,
  key: string,
  windowMs: number,
  send: () => Promise<boolean>
): Promise<void> {
  const existing = await prisma.notificationDedupKey.findUnique({ where: { key } });
  if (existing && Date.now() - existing.lastSentAt.getTime() < windowMs) return;

  const claimedAt = new Date();
  if (existing) {
    const { count } = await prisma.notificationDedupKey.updateMany({
      where: { key, lastSentAt: existing.lastSentAt },
      data: { lastSentAt: claimedAt },
    });
    if (count === 0) return;
  } else {
    try {
      await prisma.notificationDedupKey.create({ data: { key, lastSentAt: claimedAt } });
    } catch (err) {
      if (isUniqueViolation(err, 'notification_dedup_keys_pkey')) return;
      throw err;
    }
  }

  // ponytail: a crash between the claim and the send suppresses this notice for one window;
  // accepted, a lease column would close it.
  const release = () =>
    existing
      ? prisma.notificationDedupKey.updateMany({ where: { key, lastSentAt: claimedAt }, data: { lastSentAt: existing.lastSentAt } })
      : prisma.notificationDedupKey.deleteMany({ where: { key, lastSentAt: claimedAt } });

  let delivered = false;
  try {
    delivered = await send();
  } finally {
    if (!delivered) await release();
  }
}

/**
 * Broadcasts a notification to all active admin users in a single `createMany` call.
 * Respects per-user notification preferences (disabled entries are excluded).
 * Sends an SSE ping to each notified admin's active connections.
 *
 * @param exceptUserId - An admin left out, e.g. the one whose action the notice reports.
 * @returns Whether any admin received it.
 */
export async function notifyAdmins(
  prisma: PrismaClient,
  params: Omit<NotificationRow, 'userId'>,
  exceptUserId?: string
): Promise<boolean> {
  const admins = await prisma.user.findMany({
    where: { ...APPROVED_ADMIN_WHERE, id: { not: exceptUserId } },
    select: { id: true },
  });
  return bulkNotify(prisma, admins.map(a => a.id), params);
}

/**
 * Broadcasts a notification to every active, approved user (all roles) in a single `createMany` call.
 * Respects per-user notification preferences (disabled entries are excluded).
 * Sends an SSE ping to each notified user's active connections.
 */
export async function notifyAllUsers(
  prisma: PrismaClient,
  params: Omit<NotificationRow, 'userId'>
): Promise<void> {
  const users = await prisma.user.findMany({
    where: APPROVED_USER_WHERE,
    select: { id: true },
  });
  await bulkNotify(prisma, users.map(u => u.id), params);
}
