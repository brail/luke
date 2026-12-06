/**
 * Google delete fan-outs (#110 K1a1a, G10): the copies of deleted events and the calendars of a
 * purged season calendar are deleted at most five at a time, each through `withRetry`, so a large
 * purge neither floods Google's rate limit nor loses a copy to one transient failure.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setGoogleFetchImplementation } from '@luke/calendar';
import type { PrismaClient } from '@luke/db';

import { saveConfigs } from '../src/lib/configManager';
import { deleteGoogleCalendars, deleteGoogleCopies } from '../src/services/googleCalendarSync.service';

import { setupTestDb } from './helpers';
import { createFakeGoogle, testServiceAccountKey, type FakeGoogle } from './helpers/fakeGoogle';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

let prisma: PrismaClient;
let google: FakeGoogle;

beforeEach(async () => {
  prisma = await setupTestDb();
  google = createFakeGoogle({ latencyMs: 20 });
  setGoogleFetchImplementation(google.fetch);
  await saveConfigs(prisma, [
    { key: 'integrations.google.authMode', value: 'service_account' },
    { key: 'integrations.google.domain', value: 'example.com' },
    { key: 'integrations.google.calendarSync.enabled', value: 'true' },
    { key: 'integrations.google.serviceEmail', value: google.identity },
    { key: 'integrations.google.serviceKey', value: testServiceAccountKey(), encrypt: true },
  ]);
});

afterEach(() => setGoogleFetchImplementation(undefined));

describe('Google delete fan-outs', () => {
  it('deletes the copies of deleted events five at a time, retrying a transient failure', async () => {
    const calendar = google.addCalendar({ summary: 'Luke' });
    const copies = Array.from({ length: 12 }, (_, i) => {
      const googleEventId = `event${i}`;
      calendar.events.set(googleEventId, { id: googleEventId, etag: '"1"', body: { status: 'confirmed' } });
      return { googleCalendarId: calendar.id, googleEventId };
    });
    google.fail('DELETE', /\/events\/event3$/, { status: 503 });

    await deleteGoogleCopies(copies, prisma, logger);

    expect([...calendar.events.values()].every(e => e.body.status === 'cancelled')).toBe(true);
    expect(google.maxInFlight()).toBeLessThanOrEqual(5);
    expect(google.maxInFlight()).toBeGreaterThan(1);
  });

  it('deletes the calendars of a purged season calendar five at a time, retrying a transient failure', async () => {
    const ids = Array.from({ length: 8 }, () => google.addCalendar({ summary: 'Luke' }).id);
    google.fail('DELETE', new RegExp(`/calendars/${encodeURIComponent(ids[2])}$`), { status: 429, reason: 'rateLimitExceeded' });

    await deleteGoogleCalendars(ids, prisma, logger);

    expect(ids.filter(id => google.calendars.has(id))).toEqual([]);
    expect(google.maxInFlight()).toBeLessThanOrEqual(5);
    expect(google.maxInFlight()).toBeGreaterThan(1);
  });
});
