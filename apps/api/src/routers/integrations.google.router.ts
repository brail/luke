import { randomBytes, timingSafeEqual } from 'crypto';

import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import {
  testGoogleConnection,
  generateOAuthUrl,
  exchangeOAuthCode,
  MissingRefreshTokenError,
  type CalendarConfig,
} from '@luke/calendar';
import { type AppConfigKey, GOOGLE_CALENDARS_UNIT, GOOGLE_REBIND_UNIT, googleCleanupConfirmInputSchema, googleWorkspaceConfigSchema, httpUrl } from '@luke/core';

import { logAudit } from '../lib/auditLog';
import { getConfig, getConfigForForm, getConfigOrDefault, rethrowUnreadable, saveConfigs } from '../lib/configManager';
import { externalCheckFailed } from '../lib/error';
import { requirePermission } from '../lib/permissions';
import { withRateLimit } from '../lib/ratelimit';
import { router, protectedProcedure } from '../lib/trpc';
import {
  confirmHeldDeletions,
  getGoogleCleanupReport,
  getGoogleSyncStatus,
  listHeldDeletions,
  toGoogleCalendarConfig,
} from '../services/googleCalendarSync.service';

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

/** A setting the Google test needs and does not have: the same answer as a refused connection. */
function missingSetting(message: string): TRPCError {
  return new TRPCError({ code: 'PRECONDITION_FAILED', message });
}

/**
 * The fixed text of a failed Google test (#255), told apart by the OAuth error a refused token
 * request carries (RFC 6749 §5.2, in the reply body); a Calendar API error has an object there.
 */
function googleTestFailureMessage(err: unknown, authMode: string | null): string {
  // Only the OAuth error code of Google's reply is read.
  const oauthError = (err as { response?: { data?: { error?: unknown } } } | null)?.response?.data?.error;
  switch (oauthError) {
    case 'invalid_client':
      return 'Client OAuth rifiutato: verifica Client ID e Client Secret';
    case 'invalid_grant':
      return authMode === 'oauth_user'
        ? "Autorizzazione Google scaduta o revocata: connetti di nuovo l'account"
        : 'Chiave del service account rifiutata: verifica chiave e utente da impersonare';
    case 'unauthorized_client':
      return authMode === 'oauth_user'
        ? 'Client OAuth non autorizzato a questo accesso: verifica il client nella console Google Cloud'
        : 'Delega a livello di dominio mancante: autorizza il service account nella console Admin';
    default:
      return 'Test Google non riuscito: verifica dominio e credenziali';
  }
}

/**
 * The pending OAuth flow of each user: the `state` its authorization URL carries. A code is
 * exchanged only with it, so a code from a flow somebody else started — a link that lands an admin
 * on the settings page with an attacker's code — binds nothing (#143). A new URL replaces the
 * pending flow.
 */
// ponytail: per-process store, fine for the single API instance (ADR-011); a shared store if the
// API ever scales out. A restart in the middle of a flow only means connecting again.
const pendingOAuthStates = new Map<string, { state: string; expiresAt: number }>();

/**
 * Whether `state` is the user's pending one; a match consumes it. Synchronous from the read to the
 * delete, so two concurrent exchanges of one state cannot both pass. A mismatch leaves the pending
 * flow in place: a stale tab must not end the current one.
 */
function consumeOAuthState(userId: string, state: string): boolean {
  const pending = pendingOAuthStates.get(userId);
  if (!pending) return false;
  if (pending.expiresAt <= Date.now()) {
    pendingOAuthStates.delete(userId);
    return false;
  }
  const expected = Buffer.from(pending.state);
  const received = Buffer.from(state);
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) return false;
  pendingOAuthStates.delete(userId);
  return true;
}

export const googleRouter = router({
  /**
   * Returns the current Google Workspace integration configuration: each secret as flags, never its value.
   *
   * @auth {config:read}
   * @input {none}
   * @output {{ authMode, domain, calendarSyncEnabled, serviceEmail, hasServiceKey, serviceKeyUnreadable, oauthClientId, hasOauthToken, oauthTokenUnreadable, ... }}
   */
  getConfig: protectedProcedure
    .use(requirePermission('config:read'))
    .query(async ({ ctx }) => {
      const [
        authMode,
        domain,
        calendarSyncEnabled,
        // service account
        serviceEmail,
        serviceKey,
        impersonateEmail,
        // oauth
        oauthClientId,
        oauthClientSecret,
        oauthToken,
        oauthUserEmail,
      ] = await Promise.all([
        getConfig(ctx.prisma, 'integrations.google.authMode'),
        getConfig(ctx.prisma, 'integrations.google.domain'),
        getConfigOrDefault(ctx.prisma, 'integrations.google.calendarSync.enabled'),
        getConfig(ctx.prisma, 'integrations.google.serviceEmail'),
        // The three credentials are write-only: decrypted only to tell a stored one from one that
        // must be entered again. The page learns which, never the value.
        getConfigForForm(ctx.prisma, 'integrations.google.serviceKey'),
        getConfig(ctx.prisma, 'integrations.google.impersonateEmail'),
        getConfig(ctx.prisma, 'integrations.google.oauth.clientId'),
        getConfigForForm(ctx.prisma, 'integrations.google.oauth.clientSecret'),
        getConfigForForm(ctx.prisma, 'integrations.google.oauth.refreshToken'),
        getConfig(ctx.prisma, 'integrations.google.oauth.userEmail'),
      ]);

      return {
        authMode: (authMode ?? 'service_account') as 'service_account' | 'oauth_user',
        domain: domain ?? '',
        calendarSyncEnabled,
        // service account
        serviceEmail: serviceEmail ?? '',
        hasServiceKey: !!serviceKey.value,
        serviceKeyUnreadable: serviceKey.unreadable,
        impersonateEmail: impersonateEmail ?? '',
        // oauth
        oauthClientId: oauthClientId ?? '',
        hasOauthClientSecret: !!oauthClientSecret.value,
        oauthClientSecretUnreadable: oauthClientSecret.unreadable,
        hasOauthToken: !!oauthToken.value,
        oauthTokenUnreadable: oauthToken.unreadable,
        oauthUserEmail: oauthUserEmail ?? '',
      };
    }),

  /**
   * Saves the Google Workspace integration configuration (service account or OAuth mode).
   *
   * @auth {config:update}
   * @input {googleWorkspaceConfigSchema} — discriminated union on authMode: service_account or oauth_user fields.
   * @output {{ success: true }}
   */
  saveConfig: protectedProcedure
    .use(requirePermission('config:update'))
    .input(googleWorkspaceConfigSchema)
    .mutation(async ({ input, ctx }) => {
      // One change: a failure leaves the stored Google settings as they were. A blank secret keeps
      // the stored one.
      const common = [
        { key: 'integrations.google.authMode' as const, value: input.authMode },
        { key: 'integrations.google.domain' as const, value: input.domain },
        { key: 'integrations.google.calendarSync.enabled' as const, value: String(input.calendarSyncEnabled) },
      ];
      if (input.authMode === 'service_account') {
        await saveConfigs(ctx.prisma, [
          ...common,
          { key: 'integrations.google.serviceEmail', value: input.serviceEmail },
          // An empty field means "no impersonation", which is the absence of the key, not an empty
          // email stored under it: `getConfig` already returns `null` for an absent key and every
          // reader of this one collapses both to `undefined`. Writing `''` would have been a second
          // spelling of the same state that the registry schema (`z.email()`) cannot describe.
          { key: 'integrations.google.impersonateEmail', value: input.impersonateEmail || null },
          ...(input.serviceKey?.trim()
            ? [{ key: 'integrations.google.serviceKey' as const, value: input.serviceKey, encrypt: true }]
            : []),
        ]);
      } else {
        await saveConfigs(ctx.prisma, [
          ...common,
          { key: 'integrations.google.oauth.clientId', value: input.oauthClientId },
          ...(input.oauthClientSecret?.trim()
            ? [{ key: 'integrations.google.oauth.clientSecret' as const, value: input.oauthClientSecret, encrypt: true }]
            : []),
        ]);
      }

      await logAudit(ctx, {
        action: 'CONFIG_GOOGLE_UPDATE',
        targetType: 'Config',
        result: 'SUCCESS',
        metadata: { authMode: input.authMode, domain: input.domain, calendarSyncEnabled: input.calendarSyncEnabled },
      });

      return { success: true };
    }),

  /**
   * Generates the Google OAuth2 authorization URL for the user to grant access, starting the user's
   * pending flow: the URL carries a new `state`, valid ten minutes, that the code exchange requires.
   *
   * @auth {config:update}
   * @input {{ redirectUri: string }} — OAuth redirect URI.
   * @output {{ url: string }}
   */
  getOAuthUrl: protectedProcedure
    .use(requirePermission('config:update'))
    .input(z.object({ redirectUri: httpUrl() }))
    .mutation(async ({ input, ctx }) => {
      const [clientId, clientSecret] = await Promise.all([
        getConfig(ctx.prisma, 'integrations.google.oauth.clientId'),
        getConfig(ctx.prisma, 'integrations.google.oauth.clientSecret'),
      ]).catch(rethrowUnreadable);
      if (!clientId || !clientSecret) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Client ID e Client Secret obbligatori prima di avviare OAuth',
        });
      }
      const state = randomBytes(32).toString('base64url');
      // The URL first: an instance that may not call Google refuses here (#309) and keeps no state.
      const url = generateOAuthUrl(clientId, clientSecret, input.redirectUri, state);
      pendingOAuthStates.set(ctx.session.user.id, { state, expiresAt: Date.now() + OAUTH_STATE_TTL_MS });
      return { url };
    }),

  /**
   * Exchanges the OAuth authorization code for a refresh token and stores it encrypted — only with the
   * `state` of the flow the same user started through `getOAuthUrl`, checked before any call to Google.
   *
   * @auth {config:update}
   * @input {{ code: string, state: string, redirectUri: string }}
   * @output {{ userEmail: string | null }}
   */
  exchangeOAuthCode: protectedProcedure
    .use(requirePermission('config:update'))
    // Rule 12: a random `state` needs the IP bucket. The account bucket stays because this writes
    // configuration. Both run before the check.
    .use(withRateLimit('googleOAuthExchange'))
    .use(withRateLimit('configMutations'))
    .input(z.object({ code: z.string().min(1), state: z.string().min(1).max(128), redirectUri: httpUrl() }))
    .mutation(async ({ input, ctx }) => {
      const [clientId, clientSecret] = await Promise.all([
        getConfig(ctx.prisma, 'integrations.google.oauth.clientId'),
        getConfig(ctx.prisma, 'integrations.google.oauth.clientSecret'),
      ]).catch(rethrowUnreadable);
      if (!clientId || !clientSecret) {
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Client ID e Client Secret non configurati' });
      }
      if (!consumeOAuthState(ctx.session.user.id, input.state)) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: "Autorizzazione scaduta o non valida: ricollega l'account" });
      }
      let exchanged: Awaited<ReturnType<typeof exchangeOAuthCode>>;
      try {
        exchanged = await exchangeOAuthCode(clientId, clientSecret, input.redirectUri, input.code);
      } catch (err) {
        if (err instanceof MissingRefreshTokenError) {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'Google non ha restituito un refresh token: ricollega l\'account concedendo di nuovo il consenso',
            cause: err,
          });
        }
        throw err;
      }
      const { refreshToken, userEmail } = exchanged;
      // Token and address change together. No address in Google's answer is no stored address,
      // not an empty one: the registry refuses `''`, and that refusal used to come after the new
      // token was stored, skipping the audit and leaving the previous account's address on show.
      await saveConfigs(ctx.prisma, [
        { key: 'integrations.google.oauth.refreshToken', value: refreshToken, encrypt: true },
        { key: 'integrations.google.oauth.userEmail', value: userEmail || null },
      ]);
      await logAudit(ctx, {
        action: 'CONFIG_GOOGLE_OAUTH_CONNECT',
        targetType: 'Config',
        result: 'SUCCESS',
        metadata: { userEmail },
      });
      return { userEmail };
    }),

  /**
   * Disconnects the Google OAuth account by clearing the stored refresh token and user email.
   *
   * @auth {config:update}
   * @input {none}
   * @output {{ success: true }}
   */
  disconnectOAuth: protectedProcedure
    .use(requirePermission('config:update'))
    .mutation(async ({ ctx }) => {
      // Disconnecting removes the keys rather than blanking them — see the impersonation note above.
      await saveConfigs(ctx.prisma, [
        { key: 'integrations.google.oauth.refreshToken', value: null },
        { key: 'integrations.google.oauth.userEmail', value: null },
      ]);
      await logAudit(ctx, {
        action: 'CONFIG_GOOGLE_OAUTH_DISCONNECT',
        targetType: 'Config',
        result: 'SUCCESS',
        metadata: {
          configKeys: [
            'integrations.google.oauth.refreshToken',
            'integrations.google.oauth.userEmail',
          ],
        },
      });
      return { success: true };
    }),

  /**
   * Tests the configured Google Workspace connection using the stored credentials.
   *
   * @auth {config:read}
   * @input {none}
   * @output {{ ok: true }}
   * @throws {TRPCError} PRECONDITION_FAILED with a fixed text for a missing setting, an unreadable
   *   token, or a connection Google refuses.
   */
  testConnection: protectedProcedure
    .use(requirePermission('config:read'))
    .mutation(async ({ ctx }) => {
      const read = (key: AppConfigKey) => getConfig(ctx.prisma, key).catch(rethrowUnreadable);

      const authMode = await read('integrations.google.authMode');
      const domain = await read('integrations.google.domain');
      if (!domain) throw missingSetting('Workspace domain non configurato');

      let config: CalendarConfig | null;
      if (authMode === 'oauth_user') {
        const [clientId, clientSecret, refreshToken] = await Promise.all([
          read('integrations.google.oauth.clientId'),
          read('integrations.google.oauth.clientSecret'),
          getConfigForForm(ctx.prisma, 'integrations.google.oauth.refreshToken'),
        ]);
        // No field to enter it again in: connecting the account is what writes it.
        if (refreshToken.unreadable) {
          throw missingSetting("Il token salvato non è leggibile: connetti di nuovo l'account.");
        }
        config = toGoogleCalendarConfig(domain, { authMode: 'oauth_user', clientId, clientSecret, refreshToken: refreshToken.value });
        if (!config) throw missingSetting('Account OAuth non connesso');
      } else {
        const [serviceEmail, serviceKey, impersonateEmail] = await Promise.all([
          read('integrations.google.serviceEmail'),
          read('integrations.google.serviceKey'),
          read('integrations.google.impersonateEmail'),
        ]);
        config = toGoogleCalendarConfig(domain, { authMode: 'service_account', serviceEmail, serviceKey, impersonateEmail });
        if (!config) throw missingSetting('Credenziali service account non configurate');
      }

      try {
        await testGoogleConnection(config);
      } catch (err: unknown) {
        // The client sees a fixed text; Google's reply goes to this log only (#255).
        ctx.logger.warn({ err }, 'Google Workspace test connection failed');
        throw externalCheckFailed(googleTestFailureMessage(err, authMode));
      }
      return { ok: true as const };
    }),

  /**
   * The last success and the last failure of each Google Calendar operation (event sync, readers,
   * deletes, calendar GC) that has reached Google, for the settings page (#223). Apart from `getConfig`, so a
   * refresh does not reset the form.
   *
   * @auth {config:read}
   * @input {none}
   * @output {{ operation: 'events' | 'readers' | 'delete' | 'cleanup', lastSuccessAt, lastErrorAt, lastError }[]}
   */
  getSyncStatus: protectedProcedure
    .use(requirePermission('config:read'))
    .query(({ ctx }) => getGoogleSyncStatus(ctx.prisma)),

  /**
   * Lists the sets the brake holds — each season calendar's copies, the calendar GC's deletions and its
   * rebinds — for the settings page (ADR-054, ADR-055, #110): a status every settings reader sees; releasing one is `confirmCleanup`'s.
   *
   * @auth {config:read}
   * @input {none}
   * @output {{ unit: seasonCalendarId | 'calendars' | 'rebind', label, count, digest, heldAt }[]}
   */
  getHeldDeletions: protectedProcedure
    .use(requirePermission('config:read'))
    .query(({ ctx }) => listHeldDeletions(ctx.prisma)),

  /**
   * What the last calendar GC found and left unchanged (ADR-054, #110): forged tokens, bound calendars
   * Luke does not own, bindings whose calendar is not listed, calendars copies point at with no
   * binding, calendars made before tokens. `null` before this process's first GC.
   *
   * @auth {config:read}
   * @input {none}
   * @output {{ checkedAt, forgedTokens, boundNotOwned, bindingsNotListed, bindingsGone, mappedUnbound, legacyOrphans } | null}
   */
  getCleanupReport: protectedProcedure
    .use(requirePermission('config:read'))
    .query(() => getGoogleCleanupReport()),

  /**
   * `Conferma eliminazioni` (ADR-054, #110): releases held deletion sets, each by the digest shown, and asks
   * for a pass that deletes them. Deleting from Google what Luke decided alone is an
   * administrator's call (ADR-029 (superseded by ADR-049), ADR-042 (superseded by ADR-049)): `*:*`.
   *
   * @auth {*:*}
   * @input {{ units: { unit: seasonCalendarId | 'calendars' | 'rebind', digest }[] }}
   * @output {{ confirmed: number }}
   * @throws {TRPCError} CONFLICT when a set changed since it was shown; nothing is confirmed.
   * Audited `GOOGLE_CLEANUP_CONFIRMED` (deletions) or `GOOGLE_REBIND_CONFIRMED` (rebinds).
   */
  confirmCleanup: protectedProcedure
    .use(requirePermission('*:*'))
    .use(withRateLimit('configMutations'))
    .input(googleCleanupConfirmInputSchema)
    .mutation(async ({ input, ctx }) => {
      const confirmed = await confirmHeldDeletions(ctx.prisma, ctx.logger, input.units, ({ unit, count }) =>
        logAudit(ctx, unit === GOOGLE_REBIND_UNIT
          ? { action: 'GOOGLE_REBIND_CONFIRMED', targetType: 'GoogleCalendar', result: 'SUCCESS', metadata: { count } }
          : unit === GOOGLE_CALENDARS_UNIT
            ? { action: 'GOOGLE_CLEANUP_CONFIRMED', targetType: 'GoogleCalendar', result: 'SUCCESS', metadata: { count } }
            : { action: 'GOOGLE_CLEANUP_CONFIRMED', targetType: 'SeasonCalendar', targetId: unit, result: 'SUCCESS', metadata: { count } },
        { required: true })
      );
      return { confirmed };
    }),
});
