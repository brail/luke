import { describe, it, expect, beforeEach, vi } from 'vitest';

import { createEvent, deleteEvent, googleEventIdFor, listEvents, updateEvent } from '../events.js';

import type { EventInput } from '../events.js';

const { events, calendars } = vi.hoisted(() => ({
  events: {
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    list: vi.fn(),
  },
  calendars: { get: vi.fn() },
}));

vi.mock('../client.js', () => ({
  getClient: () => ({ events, calendars }),
  getWorkspaceDomain: () => 'example.com',
}));

function makeInput(overrides: Partial<EventInput> = {}): EventInput {
  return {
    title: 'Consegna campionario',
    description: 'Descrizione',
    startAt: new Date('2099-03-01T09:00:00.000Z'),
    endAt: new Date('2099-03-01T18:00:00.000Z'),
    allDay: false,
    status: 'confirmed',
    labels: { lukeOwner: 'tag-1', lukeEvent: 'm1', lukeFunction: 'fn-a', lukeHash: 'hash-1' },
    ...overrides,
  };
}

/** Extracts the body sent to the API from the call recorded on the mock. */
function insertedBody() {
  return events.insert.mock.calls[0]![0].requestBody;
}

beforeEach(() => {
  vi.clearAllMocks();
  events.insert.mockResolvedValue({ data: { id: 'gev-1' } });
  events.update.mockResolvedValue({});
  events.delete.mockResolvedValue({});
});

describe('createEvent', () => {
  it('sends the id the caller chose and the labels as private properties', async () => {
    await createEvent('cal-1', 'gev-chosen', makeInput());

    expect(insertedBody()).toMatchObject({
      id: 'gev-chosen',
      extendedProperties: { private: { lukeOwner: 'tag-1', lukeEvent: 'm1', lukeFunction: 'fn-a', lukeHash: 'hash-1' } },
    });
  });

  it('uses dateTime with a UTC timezone for timed events', async () => {
    await createEvent('cal-1', 'gev-1', makeInput({ allDay: false }));

    expect(insertedBody().start).toEqual({
      dateTime: '2099-03-01T09:00:00.000Z',
      timeZone: 'UTC',
    });
    expect(insertedBody().end).toEqual({
      dateTime: '2099-03-01T18:00:00.000Z',
      timeZone: 'UTC',
    });
  });

  it('uses a plain date for all-day events', async () => {
    // An all-day event sent as dateTime would be shown by Google as a timed event in the
    // reader's timezone, shifting by a day for anyone outside UTC.
    await createEvent('cal-1', 'gev-1', makeInput({ allDay: true }));

    expect(insertedBody().start).toEqual({ date: '2099-03-01' });
    // Google's end date is exclusive: a one-day event ends the next day.
    expect(insertedBody().end).toEqual({ date: '2099-03-02' });
  });

  it('ends a multi-day all-day event the day after its last day', async () => {
    await createEvent('cal-1', 'gev-1',
      makeInput({ allDay: true, startAt: new Date('2099-03-01T00:00:00.000Z'), endAt: new Date('2099-03-03T00:00:00.000Z') }),
    );

    expect(insertedBody().start).toEqual({ date: '2099-03-01' });
    expect(insertedBody().end).toEqual({ date: '2099-03-04' });
  });

  it('uses startAt as the end when endAt is missing', async () => {
    await createEvent('cal-1', 'gev-1', makeInput({ endAt: undefined }));

    expect(insertedBody().end).toEqual({
      dateTime: '2099-03-01T09:00:00.000Z',
      timeZone: 'UTC',
    });
  });

  it('passes on title, description and status', async () => {
    await createEvent('cal-1', 'gev-1', makeInput({ status: 'cancelled' }));

    expect(insertedBody()).toMatchObject({
      summary: 'Consegna campionario',
      description: 'Descrizione',
      status: 'cancelled',
    });
  });
});

describe('googleEventIdFor', () => {
  it('is stable, distinct per generation, and inside Google\'s id alphabet', () => {
    const id = googleEventIdFor('tag-1', 'm1', 'fn-a', 0);

    expect(googleEventIdFor('tag-1', 'm1', 'fn-a', 0)).toBe(id);
    expect(googleEventIdFor('tag-1', 'm1', 'fn-a', 1)).not.toBe(id);
    expect(googleEventIdFor('tag-2', 'm1', 'fn-a', 0)).not.toBe(id);
    // base32hex: 0-9 and a-v, 5 to 1024 characters.
    expect(id).toMatch(/^[0-9a-v]{5,1024}$/);
  });
});

describe('updateEvent', () => {
  it('replaces the event, addressing the right calendar and event', async () => {
    await updateEvent('cal-1', 'gev-1', makeInput({ title: 'New title' }));

    expect(events.update).toHaveBeenCalledWith({
      calendarId: 'cal-1',
      eventId: 'gev-1',
      requestBody: expect.objectContaining({ summary: 'New title' }),
    });
  });
});

describe('deleteEvent', () => {
  it('is idempotent: a 410 is not an error', async () => {
    // 410 means "already deleted", i.e. the desired state.
    events.delete.mockRejectedValue(
      Object.assign(new Error('Gone'), { code: 410 })
    );

    await expect(deleteEvent('cal-1', 'gev-1')).resolves.toBe(true);
    expect(calendars.get).not.toHaveBeenCalled();
  });

  it('a 404 is done when the calendar still answers: only the event is gone', async () => {
    events.delete.mockRejectedValue(Object.assign(new Error('Not Found'), { code: 404 }));
    calendars.get.mockResolvedValue({ data: { id: 'cal-1' } });

    await expect(deleteEvent('cal-1', 'gev-1')).resolves.toBe(true);
    expect(calendars.get).toHaveBeenCalledWith({ calendarId: 'cal-1' });
  });

  it('a 404 is a failure when the calendar does not answer either: access may be lost', async () => {
    // Google answers 404 for a calendar the caller cannot reach too: counting that as done
    // would drop the mapping and leave the event visible on Google.
    events.delete.mockRejectedValue(Object.assign(new Error('Not Found'), { code: 404 }));
    calendars.get.mockRejectedValue(Object.assign(new Error('Calendar not found'), { code: 404 }));

    await expect(deleteEvent('cal-1', 'gev-1')).rejects.toThrow('Not Found');
  });

  it('a failing calendar check is thrown as it is, for the caller to retry', async () => {
    events.delete.mockRejectedValue(Object.assign(new Error('Not Found'), { code: 404 }));
    calendars.get.mockRejectedValue(Object.assign(new Error('Backend Error'), { code: 503 }));

    await expect(deleteEvent('cal-1', 'gev-1')).rejects.toThrow('Backend Error');
  });

  it('propagates errors other than 404 and 410', async () => {
    events.delete.mockRejectedValue(
      Object.assign(new Error('Boom'), { code: 500 })
    );

    await expect(deleteEvent('cal-1', 'gev-1')).rejects.toThrow('Boom');
  });
});

describe('listEvents', () => {
  it('reads every page and keeps live events with an id and an etag, labels or none', async () => {
    events.list
      .mockResolvedValueOnce({ data: {
        items: [
          { id: 'a', etag: '"1"', status: 'confirmed', extendedProperties: { private: { lukeOwner: 'tag-1' } } },
          { id: 'b', etag: '"2"', status: 'cancelled' },
        ],
        nextPageToken: 'p2',
      } })
      .mockResolvedValueOnce({ data: { items: [{ id: 'c', etag: '"3"', status: 'confirmed' }, { etag: '"4"' }] } });

    expect(await listEvents('cal-1')).toEqual([
      { id: 'a', etag: '"1"', labels: { lukeOwner: 'tag-1' } },
      { id: 'c', etag: '"3"', labels: {} },
    ]);
    expect(events.list.mock.calls[1]![0]).toMatchObject({ calendarId: 'cal-1', pageToken: 'p2' });
  });
});

describe('deleteEvent with an etag', () => {
  it('deletes only the version the etag names', async () => {
    expect(await deleteEvent('cal-1', 'gev-1', '"7"')).toBe(true);

    expect(events.delete).toHaveBeenCalledWith({ calendarId: 'cal-1', eventId: 'gev-1' }, { headers: { 'If-Match': '"7"' } });
  });

  it('keeps an event changed since it was listed: 412 answers false', async () => {
    events.delete.mockRejectedValue(Object.assign(new Error('conditionNotMet'), { code: 412 }));

    expect(await deleteEvent('cal-1', 'gev-1', '"7"')).toBe(false);
  });

  it('counts an event already gone as deleted', async () => {
    events.delete.mockRejectedValue(Object.assign(new Error('deleted'), { code: 410 }));

    expect(await deleteEvent('cal-1', 'gev-1', '"7"')).toBe(true);
  });
});
