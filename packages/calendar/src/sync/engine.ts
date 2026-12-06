import { initials } from '@luke/core';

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

function milestoneStatusToGoogle(cancelled: boolean): 'confirmed' | 'cancelled' {
  return cancelled ? 'cancelled' : 'confirmed';
}

/** Updates the event, or reports that Google no longer has it (`isEventGone`); any other failure throws. */
async function updateUnlessGone(googleCalendarId: string, googleEventId: string, input: EventInput): Promise<boolean> {
  try {
    await withRetry(() => updateEvent(googleCalendarId, googleEventId, input));
    return true;
  } catch (err) {
    if (!(await withRetry(() => isEventGone(googleCalendarId, err)))) throw err;
    return false;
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
      if (googleErrorStatus(err) !== 409) throw err;
    }
    if (await updateUnlessGone(googleCalendarId, googleEventId, input)) return googleEventId;
  }
  throw new GoogleEventIdsExhaustedError(`Every Google event id generation is used for ${input.labels.lukeEvent}/${input.labels.lukeFunction}`);
}

/**
 * Syncs a single milestone to all Google Calendars it should appear in.
 *
 * For each company function in `milestone.visibilityFunctionIds`:
 * - If `publishExternally` is `false`: deletes the existing Google event and mapping if present.
 * - A cancelled milestone with no mapping is not written: nobody needs to see it.
 * - A mapping in another calendar than the pair's binding (stale) is moved: the old copy is
 *   deleted, best effort, and the event written in the bound calendar, whatever the hash says.
 * - If the existing content hash matches: skips (no-op).
 * - A mapping in the bound calendar is updated in place; gone from Google, the event is written
 *   again from the mapping's generation (`writeFrom`). No mapping: written from generation 0.
 * - The mapping is stored after Google. If the Luke event was deleted meanwhile, the copy just
 *   written is deleted and the sync stops there.
 *
 * Also removes mappings for company functions that are no longer in the visibility list.
 * All Google API calls go through `withRetry` (network errors and timeouts, 408, 5xx and rate limits).
 *
 * @param milestone - Milestone data and its target function ids
 * @param ctx - Database I/O context (bindings, mappings, brand/season metadata, owner tag)
 * @returns Whether an event was created, updated or deleted on Google: a sync with nothing to
 *   change calls no Google API, so it says nothing about whether Google accepts Luke's requests
 */
export async function syncMilestone(milestone: MilestoneForSync, ctx: SyncContext): Promise<boolean> {
  const contentHash = computeContentHash(milestone);
  // A binding is created only right before an event call, so the event calls are enough to tell.
  let calledGoogle = false;
  const existingMappings = await ctx.getMappings(milestone.id);
  const mappingByFunctionId = new Map(existingMappings.map(m => [m.companyFunctionId, m]));

  for (const companyFunctionId of milestone.visibilityFunctionIds) {
    const existing = mappingByFunctionId.get(companyFunctionId);
    if (!milestone.publishExternally) {
      if (existing) {
        await withRetry(() => deleteEvent(existing.googleCalendarId, existing.googleEventId));
        calledGoogle = true;
        await ctx.deleteMapping(milestone.id, companyFunctionId);
      }
      continue;
    }
    if (!existing && milestone.cancelled) continue;

    const binding = await ctx.getOrCreateBinding(companyFunctionId);
    const stale = existing !== undefined && existing.googleCalendarId !== binding.googleCalendarId;
    if (existing && !stale && existing.contentHash === contentHash) continue;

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
    let googleEventId: string | undefined;
    let from = 0;
    if (existing && stale) {
      await deleteStaleCopy(existing, ctx);
    } else if (existing) {
      if (await updateUnlessGone(binding.googleCalendarId, existing.googleEventId, eventInput)) googleEventId = existing.googleEventId;
      else from = generationOf(existing, idFor);
    }
    googleEventId ??= await writeFrom(binding.googleCalendarId, idFor, from, eventInput);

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

  // Remove mappings for functions no longer in visibilityFunctionIds
  const visibleSet = new Set(milestone.visibilityFunctionIds);
  for (const [companyFunctionId, mapping] of mappingByFunctionId) {
    if (!visibleSet.has(companyFunctionId)) {
      await withRetry(() => deleteEvent(mapping.googleCalendarId, mapping.googleEventId));
      calledGoogle = true;
      await ctx.deleteMapping(milestone.id, companyFunctionId);
    }
  }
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
