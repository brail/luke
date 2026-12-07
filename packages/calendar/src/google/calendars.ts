import { getClient } from './client.js';
import { googleErrorStatus, isGoneError } from './retry.js';

import type { calendar_v3 } from 'googleapis';

/**
 * Minimal metadata returned after creating a Google Calendar.
 */
export interface CalendarMeta {
  id: string;
  summary: string;
}

/**
 * Creates a new Google Calendar and returns its id and summary.
 *
 * @throws {Error} When the Google API returns no calendar id.
 */
export async function createCalendar(summary: string, description?: string): Promise<CalendarMeta> {
  const client = getClient();
  const res = await client.calendars.insert({
    requestBody: { summary, description },
  });
  if (!res.data.id) throw new Error('Google Calendar creation returned no id');
  return { id: res.data.id, summary };
}

/** What names a calendar as Luke's copy of one (season calendar, function) pair, under one owner tag. */
export interface CalendarToken {
  ownerTag: string;
  seasonCalendarId: string;
  functionId: string;
}

const TOKEN_PATTERN = /luke:([^:\s]+):([^:\s]+):([^:\s]+)$/;

/**
 * The description of a calendar Luke provisions: a note for people, then the token
 * `luke:<ownerTag>:<seasonCalendarId>:<functionId>` that lets a later run find it again.
 */
export function calendarToken({ ownerTag, seasonCalendarId, functionId }: CalendarToken): string {
  return `Gestito da Luke — non modificare · luke:${ownerTag}:${seasonCalendarId}:${functionId}`;
}

/** The token at the end of a calendar's description, or `null` when there is none. */
export function parseCalendarToken(description: string | null | undefined): CalendarToken | null {
  const match = description?.trim().match(TOKEN_PATTERN);
  return match ? { ownerTag: match[1], seasonCalendarId: match[2], functionId: match[3] } : null;
}

/** The fields of a calendar list entry that decide whether it is Luke's. */
export type OwnedCalendarEntry = Pick<calendar_v3.Schema$CalendarListEntry, 'id' | 'summary' | 'description' | 'dataOwner'>;

/**
 * Whether a calendar is Luke's to adopt or delete: its token carries `ownerTag` **and** Google
 * reports `identity` as its data owner. A token alone is text anyone with write access could copy;
 * the data owner is Google's. Anything missing — no token, no `dataOwner` — is not Luke's.
 */
export function ownedByLuke(entry: OwnedCalendarEntry, identity: string, ownerTag: string): boolean {
  return parseCalendarToken(entry.description)?.ownerTag === ownerTag && entry.dataOwner?.toLowerCase() === identity;
}

/**
 * Every calendar Luke's identity owns in its calendar list, hidden ones included, all pages.
 * Not filtered by `ownedByLuke`: the caller decides what it looks for.
 */
export async function listOwnedCalendars(): Promise<OwnedCalendarEntry[]> {
  const client = getClient();
  const entries: OwnedCalendarEntry[] = [];
  let pageToken: string | undefined;
  do {
    const { data } = await client.calendarList.list({ minAccessRole: 'owner', showHidden: true, maxResults: 250, pageToken });
    entries.push(...(data.items ?? []));
    pageToken = data.nextPageToken ?? undefined;
  } while (pageToken);
  return entries;
}

/** Replaces a calendar's title, description or both: how a bound calendar gets back the ones Luke would give it today. */
export async function patchCalendar(googleCalendarId: string, fields: { summary?: string; description?: string }): Promise<void> {
  await getClient().calendars.patch({ calendarId: googleCalendarId, requestBody: fields });
}

/**
 * Whether the calendar answers the active identity: `false` on 404 — deleted, or never visible to this identity
 * (another identity's calendar answers the same) — and any other failure thrown, for the caller to decide nothing.
 */
export async function calendarReachable(googleCalendarId: string): Promise<boolean> {
  try {
    await getClient().calendars.get({ calendarId: googleCalendarId });
    return true;
  } catch (err: unknown) {
    if (googleErrorStatus(err) === 404) return false;
    throw err;
  }
}

/**
 * Permanently deletes a Google Calendar.
 * Idempotent: silently succeeds if the calendar is already gone (404 or 410).
 */
export async function deleteCalendar(googleCalendarId: string): Promise<void> {
  const client = getClient();
  try {
    await client.calendars.delete({ calendarId: googleCalendarId });
  } catch (err: unknown) {
    if (!isGoneError(err)) throw err;
  }
}

/**
 * Builds the display name for a Luke Google Calendar.
 *
 * @returns A string in the format `Luke • {brandCode} • {seasonCode} • {sectionLabel}`
 */
export function buildCalendarSummary(
  brandCode: string,
  seasonCode: string,
  sectionLabel: string
): string {
  return `Luke • ${brandCode} • ${seasonCode} • ${sectionLabel}`;
}
