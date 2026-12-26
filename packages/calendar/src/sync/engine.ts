import { initials } from '@luke/core';

import { calendarReachable } from '../google/calendars.js';
import {
  createEvent,
  deleteEvent,
  GOOGLE_EVENT_ID_GENERATIONS,
  googleEventIdFor,
  isEventGone,
  updateEvent,
  type EventInput,
} from '../google/events.js';
import { googleErrorStatus, withRetry } from '../google/retry.js';

import { computeContentHash } from './hash.js';

import type { GoogleEventMappingRecord, MilestoneForSync, SyncContext } from './types.js';

/** Every generation of one (event, function) pair's id was refused: reported, not retried in place. */
export class GoogleEventIdsExhaustedError extends Error {}

/**
 * A calendar itself answered 404 to a write — deleted, or not visible to this identity — checked with
 * `calendarReachable`. Carries each such calendar and, from `syncMilestone`, its function, so the
 * caller leaves those pairs alone without asking Google again (ADR-055).
 */
export class GoogleCalendarUnreachableError extends Error {
  constructor(readonly calendars: { googleCalendarId: string; functionId?: string }[], options?: { cause?: unknown }) {
    super(`Google calendar ${calendars.map(c => c.googleCalendarId).join(', ')} answers 404`, options);
  }
}

function milestoneStatusToGoogle(cancelled: boolean): 'confirmed' | 'cancelled' {
  return cancelled ? 'cancelled' : 'confirmed';
}

/** Updates the event, or reports that Google no longer has it (`isEventGone`); any other failure throws. */
async function updateUnlessGone(googleCalendarId: string, googleEventId: string, input: EventInput): Promise<boolean> {
  try {
    await withRetry(() => updateEvent(googleCalendarId, googleEventId, input));
    return true;
  } catch (err) {
    if (await withRetry(() => isEventGone(googleCalendarId, err))) return false;
    throw googleErrorStatus(err) === 404 ? new GoogleCalendarUnreachableError([{ googleCalendarId }], { cause: err }) : err;
  }
}

/**
 * Writes the event under the pair's id series, from generation `from`: insert; a 409 `duplicate`
 * means the id exists — a copy an earlier run wrote, whose answer may have been lost — so update
 * it; an id Google refuses yet no longer has moves to the next generation. The insert may be
 * retried: a lost answer comes back as 409 and becomes an update.
 *
 * @returns The id written.
 * @throws {GoogleEventIdsExhaustedError} Past the last generation.
 */
async function writeFrom(
  googleCalendarId: string,
  idFor: (generation: number) => string,
  from: number,
  input: EventInput
): Promise<string> {
  for (let generation = from; generation < GOOGLE_EVENT_ID_GENERATIONS; generation++) {
    const googleEventId = idFor(generation);
    try {
      await withRetry(() => createEvent(googleCalendarId, googleEventId, input));
      return googleEventId;
    } catch (err) {
      // An insert answered 404 is about the calendar, if it does not answer either.
      if (googleErrorStatus(err) === 404 && !(await withRetry(() => calendarReachable(googleCalendarId)))) {
        throw new GoogleCalendarUnreachableError([{ googleCalendarId }], { cause: err });
      }
      if (googleErrorStatus(err) !== 409) throw err;
    }
    if (await updateUnlessGone(googleCalendarId, googleEventId, input)) return googleEventId;
  }
  throw new GoogleEventIdsExhaustedError(`Every Google event id generation is used for ${input.labels.lukeEvent}/${input.labels.lukeFunction}`);
}

/** The functions whose calendars should show `milestone`: none unless it is published externally. */
export function desiredFunctionIds(milestone: MilestoneForSync): string[] {
  return milestone.publishExternally ? milestone.visibilityFunctionIds : [];
}

/**
 * The mappings of `milestone` whose copy no Google calendar should show any more: unpublished, or
 * a function that left its visibility. Deleting them is the caller's (one choke point for every
 * deletion a diff decides); `syncMilestone` only writes.
 */
export function undesiredMappings(
  milestone: MilestoneForSync,
  mappings: GoogleEventMappingRecord[]
): GoogleEventMappingRecord[] {
  const desired = new Set(desiredFunctionIds(milestone));
  return mappings.filter(m => !desired.has(m.companyFunctionId));
}

/**
 * The functions `syncMilestone` has something to write for, decided without Google: a desired pair
 * with no provisioned binding (`boundCalendarIds` misses it) or no mapping (unless cancelled), a
 * mapping in another calendar than the binding (stale), or a recorded hash that differs.
 */
export function functionsToWrite(
  milestone: MilestoneForSync,
  mappings: GoogleEventMappingRecord[],
  boundCalendarIds: ReadonlyMap<string, string>
): string[] {
  const contentHash = computeContentHash(milestone);
  const mappingByFunctionId = new Map(mappings.map(m => [m.companyFunctionId, m]));
  return desiredFunctionIds(milestone).filter(functionId =>
    pairNeedsWrite(mappingByFunctionId.get(functionId), boundCalendarIds.get(functionId), contentHash, milestone.cancelled)
  );
}

/**
 * The one decision `functionsToWrite` and `syncMilestone` share, for one (milestone, function) pair: a
 * pair with no copy is written unless cancelled; one with a copy, when the copy sits in another
 * calendar than the pair's binding (`undefined`: none yet) or carries another content hash.
 */
function pairNeedsWrite(
  existing: GoogleEventMappingRecord | undefined,
  boundCalendarId: string | undefined,
  contentHash: string,
  cancelled: boolean
): boolean {
  if (!existing) return !cancelled;
  return existing.googleCalendarId !== boundCalendarId || existing.contentHash !== contentHash;
}

/**
 * Writes a single milestone to every Google Calendar it should appear in (`desiredFunctionIds`).
 * Copies no calendar should show any more are left to the caller (`undesiredMappings`).
 *
 * For each desired function:
 * - A cancelled milestone with no mapping is not written: nobody needs to see it.
 * - A mapping in another calendar than the pair's binding (stale) is moved: the old copy is
 *   deleted, best effort, and the event written in the bound calendar, whatever the hash says.
 * - If the existing content hash matches: skips (no-op).
 * - A mapping in the bound calendar is updated in place; gone from Google, the event is written
 *   again from the mapping's generation (`writeFrom`). No mapping: written from generation 0.
 * - The mapping is stored after Google. If the Luke event was deleted meanwhile, the copy just
 *   written is deleted and the sync stops there.
 *
 * All Google API calls go through `withRetry` (network errors and timeouts, 408, 5xx and rate limits).
 *
 * @param milestone - Milestone data and its target function ids
 * @param ctx - Database I/O context (bindings, mappings, brand/season metadata, owner tag)
 * @returns Whether an event was written on Google (or a copy just written deleted again): a sync
 *   with nothing to change calls no Google API, so it says nothing about whether Google accepts
 *   Luke's requests
 */
export async function syncMilestone(milestone: MilestoneForSync, ctx: SyncContext): Promise<boolean> {
  const contentHash = computeContentHash(milestone);
  // A binding is created only right before an event call, so the event calls are enough to tell.
  let calledGoogle = false;
  const existingMappings = await ctx.getMappings(milestone.id);
  const mappingByFunctionId = new Map(existingMappings.map(m => [m.companyFunctionId, m]));
  /** The event's functions whose calendar is gone: the others are still written, and the caller hears of these at the end. */
  const unreachable: { googleCalendarId: string; functionId: string }[] = [];

  for (const companyFunctionId of desiredFunctionIds(milestone)) {
    const existing = mappingByFunctionId.get(companyFunctionId);
    if (!existing && milestone.cancelled) continue;

    const binding = await ctx.getOrCreateBinding(companyFunctionId);
    if (!pairNeedsWrite(existing, binding.googleCalendarId, contentHash, milestone.cancelled)) continue;
    const stale = existing !== undefined && existing.googleCalendarId !== binding.googleCalendarId;

    const idFor = (generation: number) => googleEventIdFor(ctx.ownerTag, milestone.id, companyFunctionId, generation);
    const eventInput: EventInput = {
      title: `[${initials(milestone.planningGroupName)}] ${milestone.title}`,
      description: milestone.description ?? undefined,
      startAt: milestone.startAt,
      endAt: milestone.endAt ?? undefined,
      allDay: milestone.allDay,
      status: milestoneStatusToGoogle(milestone.cancelled),
      labels: { lukeOwner: ctx.ownerTag, lukeEvent: milestone.id, lukeFunction: companyFunctionId, lukeHash: contentHash },
    };

    calledGoogle = true;
    let googleEventId: string;
    try {
      let updated: string | undefined;
      let from = 0;
      if (existing && stale) {
        await deleteStaleCopy(existing, ctx);
      } else if (existing) {
        if (await updateUnlessGone(binding.googleCalendarId, existing.googleEventId, eventInput)) updated = existing.googleEventId;
        else from = generationOf(existing, idFor);
      }
      googleEventId = updated ?? (await writeFrom(binding.googleCalendarId, idFor, from, eventInput));
    } catch (err) {
      if (!(err instanceof GoogleCalendarUnreachableError)) throw err;
      unreachable.push({ googleCalendarId: binding.googleCalendarId, functionId: companyFunctionId });
      continue;
    }

    const mapped = await ctx.upsertMapping({
      eventId: milestone.id, companyFunctionId, googleEventId, googleCalendarId: binding.googleCalendarId, contentHash,
    });
    // Deleted in Luke while Google was written: the copy has no event left to follow, and no
    // other function needs one (or a calendar provisioned for it).
    if (!mapped) {
      await withRetry(() => deleteEvent(binding.googleCalendarId, googleEventId));
      return true;
    }
  }
  if (unreachable.length > 0) throw new GoogleCalendarUnreachableError(unreachable);
  return calledGoogle;
}

/** The generation of a mapped id within the pair's series; an id from before the series (legacy) is 0. */
function generationOf(mapping: GoogleEventMappingRecord, idFor: (generation: number) => string): number {
  for (let generation = 0; generation < GOOGLE_EVENT_ID_GENERATIONS; generation++) {
    if (idFor(generation) === mapping.googleEventId) return generation;
  }
  return 0;
}

/**
 * Deletes the copy a stale mapping points at, in a calendar the pair is no longer bound to. Best
 * effort: one that cannot be deleted (a calendar Luke can no longer reach) is warned and left; the
 * mapping moves to the bound calendar anyway.
 */
async function deleteStaleCopy(mapping: GoogleEventMappingRecord, ctx: SyncContext): Promise<void> {
  try {
    await withRetry(() => deleteEvent(mapping.googleCalendarId, mapping.googleEventId));
  } catch (err) {
    ctx.logger.warn(
      { err, eventId: mapping.eventId, companyFunctionId: mapping.companyFunctionId, googleCalendarId: mapping.googleCalendarId },
      'Google Calendar: copy in a calendar the pair is no longer bound to not deleted; the mapping moves anyway'
    );
  }
}
