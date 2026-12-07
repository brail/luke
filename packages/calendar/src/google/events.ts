import { createHash } from 'node:crypto';

import { addCalendarDays, calendarDateOf } from '@luke/core';

import { getClient } from './client.js';
import { googleErrorStatus } from './retry.js';

import type { calendar_v3 } from 'googleapis';

/**
 * How many ids one (event, function) pair can take on Google (`googleEventIdFor`). A generation is
 * spent only when Google has forgotten a deleted event yet still refuses its id.
 */
export const GOOGLE_EVENT_ID_GENERATIONS = 8;

/**
 * The Google event id of a Luke event's copy for one function, generation `generation`: hex
 * SHA-256, inside Google's id alphabet (base32hex). The same inputs give the same id on every run,
 * so a create whose answer was lost is found again by its id instead of making a second event.
 */
export function googleEventIdFor(ownerTag: string, eventId: string, functionId: string, generation: number): string {
  return createHash('sha256').update(`${ownerTag}:${eventId}:${functionId}:${generation}`).digest('hex');
}

/** Private extended properties every event Luke writes carries: whose it is, and what it copies. */
export type EventLabels = {
  lukeOwner: string;
  lukeEvent: string;
  lukeFunction: string;
  lukeHash: string;
};

/**
 * Properties required to create or update a Google Calendar event.
 */
export interface EventInput {
  title: string;
  description?: string;
  startAt: Date;
  endAt?: Date;
  allDay: boolean;
  status: 'confirmed' | 'cancelled';
  labels: EventLabels;
}

/** Google's exclusive `end.date` for an all-day event's last day (see `dayAfter`). */
export function exclusiveEndDate(lastDay: Date): string {
  return addCalendarDays(calendarDateOf(lastDay), 1);
}

function buildEventBody(input: EventInput): calendar_v3.Schema$Event {
  const start: calendar_v3.Schema$EventDateTime = input.allDay
    ? { date: calendarDateOf(input.startAt) }
    : { dateTime: input.startAt.toISOString(), timeZone: 'UTC' };

  const end: calendar_v3.Schema$EventDateTime = input.allDay
    ? { date: exclusiveEndDate(input.endAt ?? input.startAt) }
    : { dateTime: (input.endAt ?? input.startAt).toISOString(), timeZone: 'UTC' };

  return {
    summary: input.title,
    description: input.description,
    start,
    end,
    status: input.status,
    extendedProperties: { private: input.labels },
  };
}

/**
 * Creates an event with the id the caller chose (`googleEventIdFor`). Google answers 409
 * `duplicate` when the id is taken, a deleted event's included.
 */
export async function createEvent(
  googleCalendarId: string,
  googleEventId: string,
  input: EventInput
): Promise<void> {
  await getClient().events.insert({
    calendarId: googleCalendarId,
    requestBody: { ...buildEventBody(input), id: googleEventId },
  });
}

/**
 * Replaces all fields of an existing Google Calendar event with the values in `input`.
 */
export async function updateEvent(
  googleCalendarId: string,
  googleEventId: string,
  input: EventInput
): Promise<void> {
  const client = getClient();
  await client.events.update({
    calendarId: googleCalendarId,
    eventId: googleEventId,
    requestBody: buildEventBody(input),
  });
}

/**
 * Whether `err`, from a call on one event, means the event is gone from Google (deleted by hand,
 * for example): a 410, or a 404 while its calendar still answers. Google also answers 404 for a
 * calendar the caller can no longer reach (another identity owns it); the event may then still be
 * there, visible to that calendar's readers, so the answer is `false`. Any other failure of the
 * calendar check is thrown, so `withRetry` can retry it.
 */
export async function isEventGone(googleCalendarId: string, err: unknown): Promise<boolean> {
  const status = googleErrorStatus(err);
  if (status === 410) return true;
  if (status !== 404) return false;
  try {
    await getClient().calendars.get({ calendarId: googleCalendarId });
    return true;
  } catch (checkErr: unknown) {
    if (googleErrorStatus(checkErr) === 404) return false;
    throw checkErr;
  }
}

/** A live event as `listEvents` returns it: its id, its etag and whatever labels it carries. */
export interface ListedEvent {
  id: string;
  etag: string;
  labels: Partial<EventLabels>;
}

/** Every live (not cancelled) event of a calendar, all pages: what the event audit compares with Luke. */
export async function listEvents(googleCalendarId: string): Promise<ListedEvent[]> {
  const client = getClient();
  const events: ListedEvent[] = [];
  let pageToken: string | undefined;
  do {
    const { data } = await client.events.list({
      calendarId: googleCalendarId,
      maxResults: 2500,
      pageToken,
      fields: 'items(id,etag,status,extendedProperties/private),nextPageToken',
    });
    for (const e of data.items ?? []) {
      if (!e.id || !e.etag || e.status === 'cancelled') continue;
      events.push({ id: e.id, etag: e.etag, labels: e.extendedProperties?.private ?? {} });
    }
    pageToken = data.nextPageToken ?? undefined;
  } while (pageToken);
  return events;
}

/**
 * Deletes a Google Calendar event; with `etag`, only while it is still that version (`If-Match`):
 * one changed since is kept, and the answer is `false`.
 * Idempotent: silently succeeds if the event is already gone (`isEventGone`). An event in a
 * calendar the caller can no longer reach is reported as not deleted, instead of being dropped
 * from Luke while it stays visible on Google.
 */
export async function deleteEvent(googleCalendarId: string, googleEventId: string, etag?: string): Promise<boolean> {
  try {
    await getClient().events.delete(
      { calendarId: googleCalendarId, eventId: googleEventId },
      etag === undefined ? undefined : { headers: { 'If-Match': etag } }
    );
    return true;
  } catch (err: unknown) {
    if (etag !== undefined && googleErrorStatus(err) === 412) return false;
    if (!(await isEventGone(googleCalendarId, err))) throw err;
    return true;
  }
}
