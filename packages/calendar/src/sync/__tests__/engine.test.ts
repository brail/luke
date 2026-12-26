import { describe, it, expect, beforeEach, vi } from 'vitest';

// `vi.mock` is hoisted above the imports: the mocks are already active when
// `engine.js` loads, so the static import is safe.
import { GOOGLE_EVENT_ID_GENERATIONS, googleEventIdFor } from '../../google/events.js';
import { functionsToWrite, GoogleCalendarUnreachableError, GoogleEventIdsExhaustedError, syncMilestone, undesiredMappings } from '../engine.js';
import { computeContentHash } from '../hash.js';

import { makeMilestone as makeSharedMilestone } from './fixtures.js';

import type {
  GoogleEventMappingRecord,
  MilestoneForSync,
  SyncContext,
} from '../types.js';

/**
 * `syncMilestone` is the only place that decides what happens on the Google calendars.
 * Every wrong branch is invisible on the Luke side and visible only to end users: an event
 * that does not disappear when it should, or that reappears where it must not.
 */
const google = vi.hoisted(() => ({
  createEvent: vi.fn(),
  updateEvent: vi.fn(),
  deleteEvent: vi.fn(),
  isEventGone: vi.fn(),
  calendarReachable: vi.fn(),
}));

vi.mock('../../google/calendars.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../google/calendars.js')>()),
  calendarReachable: google.calendarReachable,
}));

vi.mock('../../google/events.js', async importOriginal => ({
  // The id series and its length are the real ones: the engine's probe is measured against them.
  ...(await importOriginal<typeof import('../../google/events.js')>()),
  createEvent: google.createEvent,
  updateEvent: google.updateEvent,
  deleteEvent: google.deleteEvent,
  isEventGone: google.isEventGone,
}));

/** A Google API error with its HTTP status, as gaxios shapes it. */
const googleError = (code: number) => Object.assign(new Error(`Google ${code}`), { code });

const OWNER_TAG = 'tag-1';
/** Generation `n` of the id series of milestone `m1` on function `fn-a`. */
const idOf = (n: number, functionId = 'fn-a') => googleEventIdFor(OWNER_TAG, 'm1', functionId, n);

/**
 * Milestone visible to **a single** function.
 *
 * `syncMilestone` fans out per function: with the shared fixture, which has two, every
 * count of Google calls would double and the tests on the individual branches would
 * measure the fan-out instead of the branch. A test that wants the fan-out asks for it
 * explicitly, as the dedicated test does.
 */
function makeMilestone(
  overrides: Partial<MilestoneForSync> = {}
): MilestoneForSync {
  return makeSharedMilestone({ visibilityFunctionIds: ['fn-a'], ...overrides });
}

function makeMapping(
  overrides: Partial<GoogleEventMappingRecord> = {}
): GoogleEventMappingRecord {
  return {
    eventId: 'm1',
    companyFunctionId: 'fn-a',
    googleEventId: 'gev-1',
    // The calendar `makeContext` binds `fn-a` to: a mapping elsewhere is stale.
    googleCalendarId: 'gcal-fn-a',
    contentHash: 'hash-vecchio',
    lastSyncedAt: new Date(),
    ...overrides,
  };
}

function makeContext(mappings: GoogleEventMappingRecord[] = []): SyncContext {
  return {
    seasonCalendarId: 'sc-1',
    brandCode: 'ACME',
    seasonCode: 'FW25',
    ownerTag: OWNER_TAG,
    logger: { warn: vi.fn() },
    getOrCreateBinding: vi.fn(async (companyFunctionId: string) => ({
      id: `bind-${companyFunctionId}`,
      seasonCalendarId: 'sc-1',
      companyFunctionId,
      googleCalendarId: `gcal-${companyFunctionId}`,
      isProvisioned: true,
    })),
    getMappings: vi.fn(async () => mappings),
    upsertMapping: vi.fn(async () => true),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  google.createEvent.mockResolvedValue(undefined);
  google.updateEvent.mockResolvedValue(undefined);
  google.deleteEvent.mockResolvedValue(undefined);
  google.calendarReachable.mockResolvedValue(true);
  // `isEventGone`'s own cases are in events.test.ts: here, a 404 or 410 is a gone event.
  google.isEventGone.mockImplementation(async (_calendarId: string, err: { code?: number }) =>
    err.code === 404 || err.code === 410
  );
});

describe('syncMilestone — creation', () => {
  it('creates the event and saves the mapping when none exists', async () => {
    const ctx = makeContext();
    const milestone = makeMilestone();

    // `true`: Google was called, so the caller records a success (#223).
    expect(await syncMilestone(milestone, ctx)).toBe(true);

    expect(google.createEvent).toHaveBeenCalledTimes(1);
    expect(google.createEvent).toHaveBeenCalledWith('gcal-fn-a', idOf(0), {
      title: '[LU] Consegna campionario',
      description: 'Descrizione',
      startAt: milestone.startAt,
      endAt: milestone.endAt,
      allDay: false,
      status: 'confirmed',
      labels: { lukeOwner: OWNER_TAG, lukeEvent: 'm1', lukeFunction: 'fn-a', lukeHash: computeContentHash(milestone) },
    });

    expect(ctx.upsertMapping).toHaveBeenCalledWith({
      eventId: 'm1',
      companyFunctionId: 'fn-a',
      googleEventId: idOf(0),
      googleCalendarId: 'gcal-fn-a',
      contentHash: computeContentHash(milestone),
    });
  });

  it('creates an event for every visible function', async () => {
    const ctx = makeContext();

    await syncMilestone(
      makeMilestone({ visibilityFunctionIds: ['fn-a', 'fn-b'] }),
      ctx
    );

    expect(google.createEvent).toHaveBeenCalledTimes(2);
    expect(ctx.upsertMapping).toHaveBeenCalledTimes(2);
  });

  it('maps cancelled onto the Google status', async () => {
    await syncMilestone(makeMilestone({ cancelled: true }), makeContext([makeMapping()]));

    expect(google.updateEvent).toHaveBeenCalledWith('gcal-fn-a', 'gev-1', expect.objectContaining({ status: 'cancelled' }));
  });

  it('does not write a cancelled event that has no copy on Google', async () => {
    const ctx = makeContext();

    expect(await syncMilestone(makeMilestone({ cancelled: true }), ctx)).toBe(false);

    expect(ctx.getOrCreateBinding).not.toHaveBeenCalled();
    expect(google.createEvent).not.toHaveBeenCalled();
  });

  it('updates the event a lost create made: the id answers 409 duplicate', async () => {
    google.createEvent.mockRejectedValue(googleError(409));
    const ctx = makeContext();

    await syncMilestone(makeMilestone(), ctx);

    expect(google.createEvent).toHaveBeenCalledTimes(1);
    expect(google.updateEvent).toHaveBeenCalledWith('gcal-fn-a', idOf(0), expect.anything());
    expect(ctx.upsertMapping).toHaveBeenCalledWith(expect.objectContaining({ googleEventId: idOf(0) }));
  });

  it('moves to the next generation when an id is refused but gone', async () => {
    google.createEvent.mockRejectedValueOnce(googleError(409));
    google.updateEvent.mockRejectedValueOnce(googleError(404));
    const ctx = makeContext();

    await syncMilestone(makeMilestone(), ctx);

    expect(google.createEvent).toHaveBeenLastCalledWith('gcal-fn-a', idOf(1), expect.anything());
    expect(ctx.upsertMapping).toHaveBeenCalledWith(expect.objectContaining({ googleEventId: idOf(1) }));
  });

  it('fails permanently past the last generation', async () => {
    google.createEvent.mockRejectedValue(googleError(409));
    google.updateEvent.mockRejectedValue(googleError(404));
    const ctx = makeContext();

    await expect(syncMilestone(makeMilestone(), ctx)).rejects.toBeInstanceOf(GoogleEventIdsExhaustedError);
    expect(google.createEvent).toHaveBeenCalledTimes(GOOGLE_EVENT_ID_GENERATIONS);
    expect(ctx.upsertMapping).not.toHaveBeenCalled();
  });

  it('deletes the copy it wrote when the Luke event was deleted meanwhile, and stops there', async () => {
    const ctx = makeContext();
    vi.mocked(ctx.upsertMapping).mockResolvedValue(false);

    await syncMilestone(makeMilestone({ visibilityFunctionIds: ['fn-a', 'fn-b'] }), ctx);

    expect(google.deleteEvent).toHaveBeenCalledWith('gcal-fn-a', idOf(0));
    expect(ctx.getOrCreateBinding).not.toHaveBeenCalledWith('fn-b');
  });
});

describe('syncMilestone — update and skip', () => {
  it('skips when the hash matches', async () => {
    const milestone = makeMilestone();
    const ctx = makeContext([
      makeMapping({ contentHash: computeContentHash(milestone) }),
    ]);

    // `false`: nothing reached Google, so nothing is recorded as a success.
    expect(await syncMilestone(milestone, ctx)).toBe(false);

    // The very point of the hash: no Google call for an unchanged event. If this test
    // breaks, every sync rewrites everything.
    expect(google.createEvent).not.toHaveBeenCalled();
    expect(google.updateEvent).not.toHaveBeenCalled();
    expect(ctx.upsertMapping).not.toHaveBeenCalled();
  });

  it('updates in place when the hash differs', async () => {
    const milestone = makeMilestone();
    const ctx = makeContext([makeMapping({ contentHash: 'obsoleto' })]);

    expect(await syncMilestone(milestone, ctx)).toBe(true);

    expect(google.updateEvent).toHaveBeenCalledWith(
      'gcal-fn-a',
      'gev-1',
      expect.objectContaining({ title: '[LU] Consegna campionario' })
    );
    // Reuses the existing event instead of creating another one: creating a second
    // event would leave an orphan duplicate on the user's calendar.
    expect(google.createEvent).not.toHaveBeenCalled();
    expect(ctx.upsertMapping).toHaveBeenCalledWith(
      expect.objectContaining({
        googleEventId: 'gev-1',
        contentHash: computeContentHash(milestone),
      })
    );
  });

  it.each([404, 410])('recreates an event deleted on Google (the update answers %i)', async code => {
    // Luke is the source of truth for what it publishes (#110): an event deleted by hand
    // on Google comes back at the next change.
    google.updateEvent.mockRejectedValue(googleError(code));
    const milestone = makeMilestone();
    const ctx = makeContext([makeMapping({ contentHash: 'obsoleto' })]);

    expect(await syncMilestone(milestone, ctx)).toBe(true);

    expect(google.isEventGone).toHaveBeenCalledWith('gcal-fn-a', expect.objectContaining({ code }));
    // A legacy id (not in the series) restarts the series at generation 0.
    expect(google.createEvent).toHaveBeenCalledWith(
      'gcal-fn-a',
      idOf(0),
      expect.objectContaining({ title: '[LU] Consegna campionario' })
    );
    expect(ctx.upsertMapping).toHaveBeenCalledWith(
      expect.objectContaining({
        googleEventId: idOf(0),
        googleCalendarId: 'gcal-fn-a',
        contentHash: computeContentHash(milestone),
      })
    );
  });

  it.each([
    ['any other update error', 403, false],
    ['a 404 from a calendar Luke can no longer reach', 404, true],
  ])('does not recreate on %s: the mapping stays', async (_label, code, unreachable) => {
    google.updateEvent.mockRejectedValue(googleError(code));
    if (unreachable) google.isEventGone.mockResolvedValue(false);
    const ctx = makeContext([makeMapping({ contentHash: 'obsoleto' })]);

    // The calendar's own 404 names the calendar, for the caller to leave its pairs alone (ADR-055).
    await expect(syncMilestone(makeMilestone(), ctx)).rejects.toThrow(unreachable ? GoogleCalendarUnreachableError : `Google ${code}`);
    expect(google.createEvent).not.toHaveBeenCalled();
    expect(ctx.upsertMapping).not.toHaveBeenCalled();
  });

  it('reports an insert answered 404 by a calendar that does not answer either as the calendar gone, with its function', async () => {
    google.createEvent.mockRejectedValue(googleError(404));
    google.calendarReachable.mockResolvedValue(false);

    const err = await syncMilestone(makeMilestone(), makeContext([])).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GoogleCalendarUnreachableError);
    expect((err as GoogleCalendarUnreachableError).calendars).toEqual([{ googleCalendarId: 'gcal-fn-a', functionId: 'fn-a' }]);
  });

  it('rethrows an insert answered 404 by a calendar that still answers', async () => {
    google.createEvent.mockRejectedValue(googleError(404));

    await expect(syncMilestone(makeMilestone(), makeContext([]))).rejects.toThrow('Google 404');
  });

  it('still writes the event\'s other functions when one calendar is gone, then says which', async () => {
    google.createEvent.mockImplementation(async (calendarId: string) => {
      if (calendarId === 'gcal-fn-a') throw googleError(404);
    });
    google.calendarReachable.mockImplementation(async (calendarId: string) => calendarId !== 'gcal-fn-a');
    const ctx = makeContext([]);

    const err = await syncMilestone(makeMilestone({ visibilityFunctionIds: ['fn-a', 'fn-b'] }), ctx).catch((e: unknown) => e);

    expect((err as GoogleCalendarUnreachableError).calendars).toEqual([{ googleCalendarId: 'gcal-fn-a', functionId: 'fn-a' }]);
    expect(ctx.upsertMapping).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ companyFunctionId: 'fn-b' }));
  });
});

describe('syncMilestone — generations and stale mappings', () => {
  it('writes a gone event again from its mapping\'s generation', async () => {
    google.updateEvent.mockRejectedValueOnce(googleError(410));
    const ctx = makeContext([makeMapping({ googleEventId: idOf(2), contentHash: 'obsoleto' })]);

    await syncMilestone(makeMilestone(), ctx);

    expect(google.createEvent).toHaveBeenCalledWith('gcal-fn-a', idOf(2), expect.anything());
  });

  it('moves a mapping in another calendar to the bound one, even with an equal hash', async () => {
    const milestone = makeMilestone();
    const ctx = makeContext([makeMapping({ googleCalendarId: 'gcal-old', contentHash: computeContentHash(milestone) })]);

    expect(await syncMilestone(milestone, ctx)).toBe(true);

    expect(google.deleteEvent).toHaveBeenCalledWith('gcal-old', 'gev-1');
    expect(google.updateEvent).not.toHaveBeenCalled();
    expect(google.createEvent).toHaveBeenCalledWith('gcal-fn-a', idOf(0), expect.anything());
    expect(ctx.upsertMapping).toHaveBeenCalledWith(expect.objectContaining({ googleCalendarId: 'gcal-fn-a', googleEventId: idOf(0) }));
  });

  it('moves a stale mapping even when its old copy cannot be deleted, and warns', async () => {
    google.deleteEvent.mockRejectedValue(googleError(403));
    const ctx = makeContext([makeMapping({ googleCalendarId: 'gcal-old' })]);

    await syncMilestone(makeMilestone(), ctx);

    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.objectContaining({ googleCalendarId: 'gcal-old' }), expect.any(String));
    expect(ctx.upsertMapping).toHaveBeenCalledWith(expect.objectContaining({ googleCalendarId: 'gcal-fn-a' }));
  });
});

describe('syncMilestone — writes only', () => {
  it('neither writes nor deletes an unpublished milestone: its copies are the caller\'s to delete', async () => {
    const ctx = makeContext([makeMapping()]);

    expect(await syncMilestone(makeMilestone({ publishExternally: false }), ctx)).toBe(false);

    expect(google.deleteEvent).not.toHaveBeenCalled();
    expect(google.createEvent).not.toHaveBeenCalled();
    expect(google.updateEvent).not.toHaveBeenCalled();
  });

  it('leaves the copy of a function no longer visible to the caller', async () => {
    const milestone = makeMilestone({ visibilityFunctionIds: ['fn-a'] });
    const ctx = makeContext([
      makeMapping({ companyFunctionId: 'fn-a', contentHash: computeContentHash(milestone) }),
      makeMapping({ companyFunctionId: 'fn-rimossa', googleEventId: 'gev-2', googleCalendarId: 'gcal-2' }),
    ]);

    expect(await syncMilestone(milestone, ctx)).toBe(false);

    expect(google.deleteEvent).not.toHaveBeenCalled();
  });
});

describe('undesiredMappings', () => {
  const mappings = [
    makeMapping({ companyFunctionId: 'fn-a' }),
    makeMapping({ companyFunctionId: 'fn-rimossa', googleEventId: 'gev-2' }),
  ];

  it('names the mappings of functions no longer visible', () => {
    // Removing a function from the visibility must make the event disappear from its calendar:
    // otherwise it stays visible to people no longer entitled.
    expect(undesiredMappings(makeMilestone({ visibilityFunctionIds: ['fn-a'] }), mappings).map(m => m.companyFunctionId))
      .toEqual(['fn-rimossa']);
  });

  it('names every mapping of an unpublished milestone', () => {
    expect(undesiredMappings(makeMilestone({ publishExternally: false, visibilityFunctionIds: ['fn-a'] }), mappings))
      .toHaveLength(2);
  });
});

describe('functionsToWrite', () => {
  const bound = new Map([['fn-a', 'gcal-fn-a']]);

  it('is empty when every desired pair is bound, mapped there and unchanged', () => {
    const milestone = makeMilestone();
    expect(functionsToWrite(milestone, [makeMapping({ contentHash: computeContentHash(milestone) })], bound)).toEqual([]);
  });

  it('names the function for a changed hash, a stale calendar, an unbound pair or a missing mapping', () => {
    const milestone = makeMilestone();
    const hash = computeContentHash(milestone);
    expect(functionsToWrite(milestone, [makeMapping({ contentHash: 'obsoleto' })], bound)).toEqual(['fn-a']);
    expect(functionsToWrite(milestone, [makeMapping({ contentHash: hash, googleCalendarId: 'gcal-old' })], bound)).toEqual(['fn-a']);
    expect(functionsToWrite(milestone, [makeMapping({ contentHash: hash })], new Map())).toEqual(['fn-a']);
    expect(functionsToWrite(milestone, [], bound)).toEqual(['fn-a']);
  });

  it('is empty for a cancelled milestone with no mapping, and for an unpublished one', () => {
    expect(functionsToWrite(makeMilestone({ cancelled: true }), [], bound)).toEqual([]);
    expect(functionsToWrite(makeMilestone({ publishExternally: false }), [], bound)).toEqual([]);
  });
});

describe('syncMilestone — retry policy', () => {
  it('retries transient errors and succeeds', async () => {
    google.createEvent
      .mockRejectedValueOnce(Object.assign(new Error('503'), { code: 503 }))
      .mockResolvedValueOnce(undefined);

    await syncMilestone(makeMilestone(), makeContext());

    expect(google.createEvent).toHaveBeenCalledTimes(2);
  });

  it('does not retry 4xx', async () => {
    // A malformed or unauthorized request does not get better by retrying: insisting
    // would waste API quota and delay the real error.
    google.createEvent.mockRejectedValue(
      Object.assign(new Error('400'), { code: 400 })
    );

    await expect(syncMilestone(makeMilestone(), makeContext())).rejects.toThrow(
      '400'
    );
    expect(google.createEvent).toHaveBeenCalledTimes(1);
  });

  it('retries the 429, which is transient despite being a 4xx', async () => {
    google.createEvent
      .mockRejectedValueOnce(Object.assign(new Error('429'), { code: 429 }))
      .mockResolvedValueOnce(undefined);

    await syncMilestone(makeMilestone(), makeContext());

    expect(google.createEvent).toHaveBeenCalledTimes(2);
  });
});
