/**
 * Google Workspace integration config, in the two mutually exclusive auth modes.
 *
 * Shared by `integrations.google.saveConfig` and the settings page, so the two cannot disagree on
 * what counts as filled in.
 */

import { z } from 'zod';

/** Server-to-server auth: a service account key, optionally impersonating a Workspace user. */
const googleServiceAccountConfigSchema = z.object({
  authMode: z.literal('service_account'),
  serviceEmail: z.email('Email service account non valida'),
  /** Write-only: absent means "keep the stored key", never "clear it". */
  serviceKey: z.string().optional(),
  impersonateEmail: z.email('Email non valida').or(z.literal('')).optional(),
  domain: z.string().min(1, 'Workspace domain obbligatorio'),
  calendarSyncEnabled: z.boolean(),
});

/** Delegated auth: an OAuth client the user connects their own Google account through. */
const googleOauthConfigSchema = z.object({
  authMode: z.literal('oauth_user'),
  oauthClientId: z.string().min(1, 'Client ID obbligatorio'),
  /** Write-only, same rule as `serviceKey`. */
  oauthClientSecret: z.string().optional(),
  domain: z.string().min(1, 'Workspace domain obbligatorio'),
  calendarSyncEnabled: z.boolean(),
});

/** What `integrations.google.saveConfig` accepts. */
export const googleWorkspaceConfigSchema = z.discriminatedUnion('authMode', [
  googleServiceAccountConfigSchema,
  googleOauthConfigSchema,
]);
export type GoogleWorkspaceConfig = z.infer<typeof googleWorkspaceConfigSchema>;

/** The held unit of the calendar GC's deletions: one for every Google calendar (ADR-054). */
export const GOOGLE_CALENDARS_UNIT = 'calendars';

/** The held unit of the calendar GC's rebinds: the bindings whose Google calendar is gone (ADR-055). */
export const GOOGLE_REBIND_UNIT = 'rebind';

/**
 * What `integrations.google.confirmCleanup` accepts: the held deletion sets an administrator
 * releases, each named by its unit — a season calendar's event copies, `GOOGLE_CALENDARS_UNIT` or
 * `GOOGLE_REBIND_UNIT` —
 * and the digest of the set shown to them.
 */
export const googleCleanupConfirmInputSchema = z.object({
  units: z
    .array(z.object({
      unit: z.union([z.uuid(), z.literal(GOOGLE_CALENDARS_UNIT), z.literal(GOOGLE_REBIND_UNIT)]),
      digest: z.string().regex(/^[0-9a-f]{64}$/),
    }))
    .min(1)
    .max(100)
    .refine(units => new Set(units.map(u => u.unit)).size === units.length, 'Unità ripetuta'),
});
export type GoogleCleanupConfirmInput = z.infer<typeof googleCleanupConfirmInputSchema>;
