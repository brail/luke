/**
 * Google transport bounds (#110 K1a1a, G10): every request — API and token, both auth modes and the
 * OAuth code exchange — carries an abort signal (the 30-s bound), the clients do not retry on their
 * own (`withRetry` is the only retry layer, 408 included), and one configuration keeps one client
 * and its token across syncs. Google is the in-memory fake, below the real googleapis client.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  createGoogleCalendarClient,
  deleteEvent,
  exchangeOAuthCode,
  setGoogleFetchImplementation,
  testGoogleConnection,
  type CalendarConfig,
} from '@luke/calendar';

import { createFakeGoogle, testServiceAccountKey, type FakeGoogle } from './helpers/fakeGoogle';

const serviceAccount: CalendarConfig = {
  mode: 'service_account',
  serviceAccountEmail: 'luke-sa@luke-test.iam.gserviceaccount.com',
  serviceAccountPrivateKey: testServiceAccountKey(),
  workspaceDomain: 'example.com',
};
const oauthUser: CalendarConfig = {
  mode: 'oauth_user',
  clientId: 'client-id',
  clientSecret: 'client-secret',
  refreshToken: 'refresh-token',
  workspaceDomain: 'example.com',
};

let google: FakeGoogle;

beforeEach(() => {
  google = createFakeGoogle();
  setGoogleFetchImplementation(google.fetch);
});

afterEach(() => setGoogleFetchImplementation(undefined));

describe('Google transport', () => {
  it.each([
    ['service account', serviceAccount],
    ['OAuth user', oauthUser],
  ])('bounds every API and token request (%s)', async (_mode, config) => {
    await testGoogleConnection(config);
    createGoogleCalendarClient(config);
    const calendar = google.addCalendar({ summary: 'Luke' });
    await deleteEvent(calendar.id, 'missing-event').catch(() => undefined);

    expect(google.tokenRequests()).toBeGreaterThan(0);
    expect(google.requests.length).toBeGreaterThan(google.tokenRequests());
    expect(google.requests.filter(r => !r.hasSignal)).toEqual([]);
  });

  it('bounds the OAuth code exchange and its user info request', async () => {
    await exchangeOAuthCode('client-id', 'client-secret', 'https://luke.example.com/callback', 'code');

    expect(google.requests.map(r => r.host)).toEqual(['oauth2.googleapis.com', 'www.googleapis.com']);
    expect(google.requests.every(r => r.hasSignal)).toBe(true);
  });

  it('retries a 408 through withRetry', async () => {
    google.fail('GET', /calendarList$/, { status: 408, reason: 'requestTimeout' });

    await testGoogleConnection(serviceAccount);

    expect(google.apiRequests('GET', /calendarList$/)).toHaveLength(2);
  });

  it('fails a request that keeps timing out after withRetry\'s three attempts, with no retry below it', async () => {
    google.timeOut('GET', /calendarList$/, 3);

    await expect(testGoogleConnection(serviceAccount)).rejects.toThrow(/timeout/i);

    expect(google.apiRequests('GET', /calendarList$/)).toHaveLength(3);
  });

  it('does not retry a failing API request inside the client: three 5xx are three requests and a failure', async () => {
    google.fail('GET', /calendarList$/, { status: 503, times: 3 });

    await expect(testGoogleConnection(serviceAccount)).rejects.toThrow();

    expect(google.apiRequests('GET', /calendarList$/)).toHaveLength(3);
  });

  it('does not retry a failing token request inside the auth client', async () => {
    google.fail('POST', /\/token$/, { status: 503, times: 3 });

    await expect(testGoogleConnection(oauthUser)).rejects.toThrow();

    expect(google.tokenRequests()).toBe(3);
    expect(google.apiRequests()).toHaveLength(0);
  });

  it('keeps one client, and its token, while the configuration is unchanged', async () => {
    const calendar = google.addCalendar({ summary: 'Luke' });
    createGoogleCalendarClient({ ...serviceAccount });
    await deleteEvent(calendar.id, 'a').catch(() => undefined);
    createGoogleCalendarClient({ ...serviceAccount });
    await deleteEvent(calendar.id, 'b').catch(() => undefined);
    expect(google.tokenRequests()).toBe(1);

    createGoogleCalendarClient({ ...serviceAccount, impersonateEmail: 'luke@example.com' });
    await deleteEvent(calendar.id, 'c').catch(() => undefined);
    expect(google.tokenRequests()).toBe(2);
  });
});
