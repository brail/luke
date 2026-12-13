/**
 * @luke/core/net - URL utilities for API communication
 *
 * Centralized URL construction and management for API calls.
 * Provides consistent URL handling across client and server contexts.
 *
 * @version 0.1.0
 * @author Luke Team
 */

import { getApiBaseUrl } from '../runtime/env.js';
import { getProxyUrl } from '../storage/contracts.js';

import type { AuditLogExportFormat } from '../schemas/auditLog.js';

/**
 * Builds a complete API URL from a path
 *
 * @param path - API endpoint path (e.g., '/trpc/auth.login')
 * @returns Complete API URL
 *
 * @example
 * // Basic usage
 * buildApiUrl('/trpc/auth.login')
 * // → '/trpc/auth.login'
 */
export function buildApiUrl(path: string): string {
  const baseUrl = getApiBaseUrl();

  // Ensure path starts with /
  const cleanPath = path.startsWith('/') ? path : `/${path}`;

  // Remove trailing slash from baseUrl to avoid double slashes
  const cleanBaseUrl = baseUrl.replace(/\/$/, '');

  return `${cleanBaseUrl}${cleanPath}`;
}

/**
 * Builds URL for brand logo upload
 *
 * @param brandId - Brand identifier
 * @returns Upload URL for brand logo
 *
 * @example
 * buildBrandLogoUploadUrl('brand-123')
 * // → '/upload/brand-logo/brand-123'
 */
export function buildBrandLogoUploadUrl(brandId: string): string {
  return buildApiUrl(`/upload/brand-logo/${brandId}`);
}

/**
 * Builds URL for temporary brand logo upload
 *
 * @returns Upload URL for temporary brand logo
 *
 * @example
 * buildTempBrandLogoUploadUrl()
 * // → '/upload/brand-logo/temp'
 */
export function buildTempBrandLogoUploadUrl(): string {
  return buildApiUrl('/upload/brand-logo/temp');
}

/**
 * Builds the upload URL for a collection row picture.
 *
 * @param rowId - UUID of the collection row
 */
export function buildCollectionRowPictureUploadUrl(rowId: string): string {
  return buildApiUrl(`/upload/collection-row-picture/${rowId}`);
}

/**
 * Builds the upload URL for a temporary (pre-commit) collection row picture.
 * The file is later committed to a permanent key when the row is saved.
 */
export function buildTempCollectionRowPictureUploadUrl(): string {
  return buildApiUrl('/upload/collection-row-picture/temp');
}

/**
 * Builds the upload URL for the company logo. No ID is needed because the company profile is a singleton.
 */
export function buildCompanyLogoUploadUrl(): string {
  return buildApiUrl('/upload/company-logo');
}

/**
 * Builds the proxy URL for serving the company logo through the Next.js `/api/uploads` route.
 *
 * @param logoKey - Storage key of the logo file
 */
export function buildCompanyLogoUrl(logoKey: string): string {
  return getProxyUrl('company-assets', logoKey);
}

/**
 * Builds the upload URL for a merchandising specsheet image.
 *
 * @param specsheetId - UUID of the specsheet
 */
export function buildSpecsheetImageUploadUrl(specsheetId: string): string {
  return buildApiUrl(`/upload/specsheet-image/${specsheetId}`);
}

// Raw (non-tRPC) endpoints the *browser* calls directly must live under `/download/` (streamed
// GET) or `/upload/` (streamed POST). In production the browser can only reach Next.js (apps/api
// publishes no port — see docker-compose.prod.yml), so such a path is reachable only if
// apps/web forwards it: `next.config.js` rewrites `/download/` wholesale, and
// `app/upload/[...path]/route.ts` streams `/upload/` (a rewrite keeps only the first 10 MB of a body).
// A path outside them resolves to a Next.js page route instead: no error, just Next's own 404
// HTML delivered under the requested filename — exactly how backup downloads shipped 24KB of 404
// page in place of the backup. Enforced by `apps/api/test/rawRouteProxy.spec.ts`.
/**
 * Builds the download URL for a passphrase-protected, instance-portable backup export package.
 *
 * @param id - Backup UUID
 * @param token - Signed export token minted by `maintenance.backup.prepareExport`
 */
export function buildBackupExportDownloadUrl(
  id: string,
  token: string
): string {
  return buildApiUrl(`/download/backup/${id}/export?token=${encodeURIComponent(token)}`);
}

/**
 * Builds the upload URL for importing a passphrase-protected backup export package.
 */
export function buildBackupImportUrl(): string {
  return buildApiUrl('/upload/backup-import');
}

/**
 * Builds the export download URL for the audit log.
 *
 * @param format - `csv` or `xlsx`
 * @param token - Signed export token minted by `auditLog.getExportLink`, encoding the applied filters
 */
export function buildAuditLogExportUrl(format: AuditLogExportFormat, token: string): string {
  return buildApiUrl(`/download/audit-log?format=${format}&token=${encodeURIComponent(token)}`);
}

/**
 * Builds URL for tRPC endpoint
 *
 * @param procedure - tRPC procedure path (e.g., 'auth.login')
 * @returns Complete tRPC URL
 *
 * @example
 * buildTrpcUrl('auth.login')
 * // → '/trpc/auth.login'
 */
export function buildTrpcUrl(procedure: string): string {
  // Remove leading slash if present
  const cleanProcedure = procedure.startsWith('/')
    ? procedure.slice(1)
    : procedure;

  return buildApiUrl(`/trpc/${cleanProcedure}`);
}

/**
 * The most calls one tRPC batch request may carry. Each call in a batch runs its own procedure, so
 * an unbounded batch lets one request start any number of them. The API refuses a larger batch
 * (`maxBatchSize`) and every client link splits at it (`maxItems`): a busy page sends a second
 * request instead of being refused.
 */
export const TRPC_MAX_BATCH_SIZE = 20;

/**
 * Procedures that must keep working when a user's other traffic is past its limit: the profile, the
 * token refresh and the sign-out. The API counts them in their own per-user lane, and the web sends
 * them unbatched so a batch never mixes them with other calls.
 */
export const ESSENTIAL_PROCEDURES = ['me.get', 'auth.refreshToken', 'auth.logout'] as const;

/** Procedures the web calls on its own timers (presence, SSE ticket), counted in their own lane. */
export const BACKGROUND_PROCEDURES = ['users.heartbeat', 'notifications.getSseTicket'] as const;

const LANE_PROCEDURES = { essential: ESSENTIAL_PROCEDURES, background: BACKGROUND_PROCEDURES } as const;

/**
 * Procedures a request carries alone (#311): the restore waits for the writes other requests have
 * in flight, so it must not share its own request with one. The web sends them unbatched and the API
 * refuses a batch that carries one.
 */
export const SOLE_REQUEST_PROCEDURES = ['maintenance.backup.restore'] as const;

/** Whether a procedure (dotted path) is one a request carries alone. */
export function isSoleRequestProcedure(procedure: string): boolean {
  const soleRequest: readonly string[] = SOLE_REQUEST_PROCEDURES;
  return soleRequest.includes(procedure);
}

/** The procedures a request URL names, in order, its query string ignored; none outside `/trpc/`. */
export function trpcProceduresOf(url: string): string[] {
  const pathname = url.split('?', 1)[0] ?? '';
  return pathname.startsWith('/trpc/') ? pathname.slice('/trpc/'.length).split(',') : [];
}

/** The request-limit lane of a signed-in user's request: a listed lane, or `normal` for the rest. */
export type TrpcLane = keyof typeof LANE_PROCEDURES | 'normal';

/**
 * The lane of a request path (no query string): a `/trpc/` path whose procedures all belong to one
 * lane's list is in that lane; anything else — a batch mixing lanes, an unknown or empty name, an
 * encoded separator, a path outside tRPC — is `normal`, so an odd path never reaches a reserve.
 */
export function trpcLaneOf(pathname: string): TrpcLane {
  if (!pathname.startsWith('/trpc/')) return 'normal';
  const procedures = trpcProceduresOf(pathname);
  for (const lane of ['essential', 'background'] as const) {
    const names: readonly string[] = LANE_PROCEDURES[lane];
    if (procedures.every(name => names.includes(name))) return lane;
  }
  return 'normal';
}

/**
 * Whether a client sends a procedure (dotted path) alone: one in a listed lane, so a batch never
 * mixes it with calls the API counts in the normal lane, or one a request carries alone.
 */
export function sendsUnbatched(procedure: string): boolean {
  return trpcLaneOf(`/trpc/${procedure}`) !== 'normal' || isSoleRequestProcedure(procedure);
}

/**
 * Builds the export download URL for a season calendar.
 *
 * Authenticated with a Bearer token by the caller (`fetch`), not a signed query token — these
 * generate their payload from the database on the fly rather than serving a stored file.
 *
 * @param format - `ical` (.ics), `pdf`, or `xlsx`
 * @param params - Season and brand scope; `view`/`viewDate` select the PDF layout and are
 *                 ignored by the other two formats
 */
export function buildSeasonCalendarExportUrl(
  format: 'ical' | 'pdf' | 'xlsx',
  params: {
    seasonId: string;
    brandIds: string[];
    view?: 'list' | 'week' | 'month' | 'gantt' | 'day';
    /** The `YYYY-MM-DD` calendar date the viewer is looking at — a date, never an instant. */
    viewDate?: string;
  }
): string {
  const query = new URLSearchParams({
    seasonId: params.seasonId,
    brandIds: params.brandIds.join(','),
  });
  if (format === 'pdf') {
    if (params.view) query.set('view', params.view);
    if (params.viewDate) query.set('viewDate', params.viewDate);
  }
  return buildApiUrl(`/download/season-calendar/${format}?${query.toString()}`);
}
