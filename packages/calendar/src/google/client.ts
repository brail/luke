import { isDeepStrictEqual } from 'node:util';

import { google } from 'googleapis';

import { assertOutboundAllowed } from '@luke/core/server';

import { withRetry } from './retry.js';

import type { calendar_v3 } from 'googleapis';

/**
 * Authentication configuration for the Google Calendar client.
 * Supports two modes: a Google Workspace service account (with optional
 * impersonation) or a user OAuth 2.0 refresh token.
 */
export type CalendarConfig =
  | {
      mode: 'service_account';
      serviceAccountEmail: string;
      serviceAccountPrivateKey: string;
      workspaceDomain: string;
      impersonateEmail?: string;
    }
  | {
      mode: 'oauth_user';
      clientId: string;
      clientSecret: string;
      refreshToken: string;
      workspaceDomain: string;
    };

/**
 * Type alias for the googleapis `calendar_v3.Calendar` client instance.
 */
export type GoogleCalendarClient = calendar_v3.Calendar;

let _client: GoogleCalendarClient | null = null;
let _config: CalendarConfig | null = null;
/** Luke's Google identity for the active client (`getGoogleIdentity`), read once per client build. */
let _identity: Promise<string> | null = null;
/** Test seam (`setGoogleFetchImplementation`): the fetch every Google request goes through. */
let _fetchImplementation: typeof fetch | undefined;

const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar';

/**
 * Upper bound of one Google request, token requests included: a request that hangs fails and
 * `withRetry` decides what follows, instead of holding its caller forever.
 */
const GOOGLE_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Transport options of the auth clients: bounded, and no retry of their own — `withRetry` is the
 * only retry layer, so one call's attempts stay countable. They cover every request, not only the
 * token ones: googleapis sends each API request through its auth client's transporter
 * (`authClient.request`), whose defaults these are.
 */
function authTransporterOptions() {
  return {
    timeout: GOOGLE_REQUEST_TIMEOUT_MS,
    retryConfig: { retry: 0 },
    fetchImplementation: _fetchImplementation,
  };
}

function normalizeKey(key: string): string {
  return key.replace(/\\n/g, '\n');
}

/**
 * The Google boundary (#309) is every builder of an auth client or API client below: each checks the
 * family first, since every Google request goes through one of them.
 */
function newOAuth2Client(clientId: string, clientSecret: string, redirectUri?: string) {
  assertOutboundAllowed('google');
  return new google.auth.OAuth2({ clientId, clientSecret, redirectUri, transporterOptions: authTransporterOptions() });
}

function authFor(config: CalendarConfig) {
  assertOutboundAllowed('google');
  if (config.mode === 'service_account') {
    return new google.auth.GoogleAuth({
      credentials: {
        client_email: config.serviceAccountEmail,
        private_key: normalizeKey(config.serviceAccountPrivateKey),
      },
      scopes: [CALENDAR_SCOPE],
      clientOptions: { subject: config.impersonateEmail, transporterOptions: authTransporterOptions() },
    });
  }
  const oauth2Client = newOAuth2Client(config.clientId, config.clientSecret);
  oauth2Client.setCredentials({ refresh_token: config.refreshToken });
  return oauth2Client;
}

function buildCalendarClientFromConfig(config: CalendarConfig): GoogleCalendarClient {
  assertOutboundAllowed('google');
  return google.calendar({ version: 'v3', auth: authFor(config) });
}

/**
 * Initialises the singleton Google Calendar client with the given configuration.
 * Must be called before any other function in this module that invokes `getClient()`.
 *
 * The active client is kept while the configuration is unchanged, so its access token is reused
 * across syncs; a different configuration replaces it.
 *
 * @returns The active `GoogleCalendarClient` instance
 */
export function createGoogleCalendarClient(config: CalendarConfig): GoogleCalendarClient {
  if (!_config || !isDeepStrictEqual(_config, config)) {
    _config = config;
    _client = null;
    _identity = null;
  }
  return getClient();
}

/**
 * Test seam: routes every Google request — API and token — through `fetchImplementation`, or back
 * through the default transport with `undefined`. The request bounds stay as in production. The
 * next `getClient()` builds a new client.
 */
export function setGoogleFetchImplementation(fetchImplementation: typeof fetch | undefined): void {
  _fetchImplementation = fetchImplementation;
  _client = null;
  _identity = null;
}

/**
 * Returns the singleton Google Calendar client, building it lazily from the active config.
 *
 * @throws {Error} If `createGoogleCalendarClient` has not been called yet
 */
export function getClient(): GoogleCalendarClient {
  if (_client) return _client;
  if (!_config) throw new Error('GoogleCalendarClient not initialised — call createGoogleCalendarClient first');
  _client = buildCalendarClientFromConfig(_config);
  return _client;
}

/**
 * Luke's Google identity: the id of the active client's primary calendar, lower-cased — what Google
 * reports as `dataOwner` of every calendar this identity creates (K1a0, P5). Read once per client
 * build, through `withRetry`; a failed read is not kept, so the next call reads again.
 *
 * @throws When Google does not answer with an id: nothing may be treated as Luke's then.
 */
export function getGoogleIdentity(): Promise<string> {
  const client = getClient();
  _identity ??= withRetry(() => client.calendars.get({ calendarId: 'primary' }))
    .then(({ data }) => {
      if (!data.id) throw new Error('Google returned no id for the primary calendar');
      return data.id.toLowerCase();
    })
    .catch((err: unknown) => {
      _identity = null;
      throw err;
    });
  return _identity;
}

/**
 * Returns the Google Workspace domain of the active configuration.
 *
 * @throws {Error} If `createGoogleCalendarClient` has not been called yet
 */
export function getWorkspaceDomain(): string {
  if (!_config) throw new Error('GoogleCalendarClient not initialised');
  return _config.workspaceDomain;
}

/**
 * Generates a Google OAuth 2.0 authorization URL that requests offline access
 * and forces the consent screen to always appear (ensuring a refresh token is returned).
 *
 * @param state - The flow's `state`, which Google sends back with the code (RFC 6749 §10.12)
 * @returns The URL to redirect the user to for Google authorization
 */
export function generateOAuthUrl(clientId: string, clientSecret: string, redirectUri: string, state: string): string {
  const oauth2Client = newOAuth2Client(clientId, clientSecret, redirectUri);
  return oauth2Client.generateAuthUrl({
    access_type: 'offline',
    scope: [CALENDAR_SCOPE],
    prompt: 'consent',
    state,
  });
}

/** Google answered the code exchange without a refresh token: the account has to be authorized again. */
export class MissingRefreshTokenError extends Error {}

/**
 * Exchanges a Google OAuth 2.0 authorization code for a refresh token and
 * retrieves the authenticated user's email address.
 *
 * @throws {MissingRefreshTokenError} When Google does not return a refresh token (prompt=consent must be enabled)
 * @returns The permanent refresh token and the user's Google account email, or `null` when
 *   Google's answer carries none (only the calendar scope is requested)
 */
export async function exchangeOAuthCode(
  clientId: string,
  clientSecret: string,
  redirectUri: string,
  code: string
): Promise<{ refreshToken: string; userEmail: string | null }> {
  assertOutboundAllowed('google');
  const oauth2Client = newOAuth2Client(clientId, clientSecret, redirectUri);
  const { tokens } = await oauth2Client.getToken(code);
  if (!tokens.refresh_token) {
    throw new MissingRefreshTokenError('No refresh_token received — prompt=consent must be enabled');
  }
  oauth2Client.setCredentials(tokens);
  const oauth2 = google.oauth2({ version: 'v2', auth: oauth2Client });
  const { data } = await oauth2.userinfo.get();
  return { refreshToken: tokens.refresh_token, userEmail: data.email || null };
}

/**
 * Validates a Google Calendar configuration by attempting to list calendars.
 * Uses a temporary client so it does not affect the active singleton.
 *
 * @throws Google's or the network's error, unchanged: the caller decides what a user may read of it.
 */
export async function testGoogleConnection(config: CalendarConfig): Promise<void> {
  const cal = buildCalendarClientFromConfig(config);
  await withRetry(() => cal.calendarList.list({ maxResults: 1 }));
}
