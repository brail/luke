/**
 * Centralised error handling and response formatting for Luke API.
 * Registers Fastify's global error handler and exposes the tRPC error formatter.
 */

import { TRPCError } from '@trpc/server';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import { ZodError } from 'zod';

import { isProduction, toErrorMessage, type RestoreOutcome, type ServiceUnavailableReason } from '@luke/core';
import { Prisma } from '@luke/db';

import { isRateLimitExceededCause, type RateLimitExceededCause } from './rateLimitError';

import type { Context } from './context';
import type { TRPCDefaultErrorShape, TRPCErrorFormatter } from '@trpc/server';
import type {
  FastifyBaseLogger,
  FastifyInstance,
  FastifyError,
  FastifyRequest,
  FastifyReply,
} from 'fastify';

const isProd = isProduction();

/** One way to read a caught value's message (`@luke/core`), re-exported for the API's modules. */
export { toErrorMessage };

/** Extracts a stable error code for audit logging: tRPC code, Prisma error code, or 'UNKNOWN'. */
export function toErrorCode(err: unknown): string {
  if (err instanceof TRPCError) return err.code;
  if (err instanceof Prisma.PrismaClientKnownRequestError) return err.code;
  return 'UNKNOWN';
}

/** What the PostgreSQL driver adapter reports under `meta.driverAdapterError.cause`: the parts read here. */
interface AdapterCause {
  constraint?: { index?: string };
  /** The database's own error code: the SQLSTATE for PostgreSQL. */
  originalCode?: string;
}

function adapterCause(err: Prisma.PrismaClientKnownRequestError): AdapterCause | undefined {
  // `meta` is typed as an open record.
  return (err.meta?.driverAdapterError as { cause?: AdapterCause } | undefined)?.cause;
}

/**
 * Whether `err` is the Prisma refusal `code` on one of `constraints`. With the PostgreSQL driver
 * adapter the constraint is reported under `meta.driverAdapterError.cause.constraint.index`, not the
 * legacy `meta.target` (`constraintViolation.integration.spec.ts` reads it from a real refusal).
 */
function violates(err: unknown, code: string, constraints: readonly string[]): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== code) return false;
  const constraint = adapterCause(err)?.constraint?.index;
  return constraint !== undefined && constraints.includes(constraint);
}

/** The foreign keys the code answers a refusal of, so that a rename is one edit and a typo does not compile. */
export const FOREIGN_KEYS = {
  calendarBrand: 'season_calendars_brandId_fkey',
  calendarSeason: 'season_calendars_seasonId_fkey',
  closureSeason: 'vendor_closure_periods_seasonId_fkey',
  closureVendor: 'vendor_closure_periods_vendorId_fkey',
  eventNoteEvent: 'calendar_event_personal_notes_eventId_fkey',
  eventPlanningGroup: 'calendar_events_planningGroupId_fkey',
  googleBindingCalendar: 'google_calendar_bindings_seasonCalendarId_fkey',
  googleBindingFunction: 'google_calendar_bindings_companyFunctionId_fkey',
  googleMappingEvent: 'google_event_mappings_eventId_fkey',
  layoutBrand: 'collection_layouts_brandId_fkey',
  layoutRevisionAuthor: 'collection_layout_revisions_createdByUserId_fkey',
  layoutSeason: 'collection_layouts_seasonId_fkey',
  merchPlanBrand: 'merchandising_plans_brandId_fkey',
  merchPlanSeason: 'merchandising_plans_seasonId_fkey',
  merchRowParameterSet: 'merchandising_plan_rows_pricingParameterSetId_fkey',
  parameterSetBrand: 'pricing_parameter_sets_brandId_fkey',
  parameterSetSeason: 'pricing_parameter_sets_seasonId_fkey',
  quotationParameterSet: 'collection_row_quotations_pricingParameterSetId_fkey',
  rowPlanningGroup: 'collection_layout_rows_planningGroupId_fkey',
  rowVendor: 'collection_layout_rows_vendorId_fkey',
  specsheetImageSpecsheet: 'merchandising_images_specsheetId_fkey',
} as const;
export type ForeignKey = (typeof FOREIGN_KEYS)[keyof typeof FOREIGN_KEYS];

/**
 * `true` when `err` is Prisma's foreign-key violation (P2003) on one of the named constraints — and
 * only on those, so a failure on another relation keeps its own answer.
 */
export function isForeignKeyViolation(err: unknown, ...constraints: [ForeignKey, ...ForeignKey[]]): boolean {
  return violates(err, 'P2003', constraints);
}

/**
 * Runs a write whose precondition a foreign key holds until it commits (CLAUDE.md, Development
 * Patterns rule 3): the key's refusal gets the check's answer, not a 500.
 *
 * @throws What `answer` builds, on a violation of `constraint`; anything else as it is.
 */
export async function refuseOnForeignKey<T>(
  constraint: ForeignKey,
  answer: () => Error,
  write: () => Promise<T>
): Promise<T> {
  try {
    return await write();
  } catch (err) {
    if (isForeignKeyViolation(err, constraint)) throw answer();
    throw err;
  }
}

/**
 * `true` when `err` is Prisma's unique violation (P2002) on one of the named constraints — and only
 * on those, so a duplicate on another key keeps its own answer instead of reading as these.
 */
export function isUniqueViolation(err: unknown, ...constraints: [string, ...string[]]): boolean {
  return violates(err, 'P2002', constraints);
}

/**
 * `true` when `err` is Prisma's "record to update or delete does not exist" (P2025): the row is gone,
 * or a conditional `where` no longer matches it. Callers map it to their own answer (NOT_FOUND, or
 * CONFLICT for a stale condition), never a 500.
 */
export function isRecordNotFound(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025';
}

/**
 * Whether `err` is one of Luke's own trigger refusals, by its SQLSTATE. Prisma reports it as P2039 on
 * a model write and P2010 on a raw one, both with the SQLSTATE under
 * `meta.driverAdapterError.cause.originalCode`.
 */
function isTriggerRefusal(err: unknown, sqlState: 'LK001' | 'LK002'): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && adapterCause(err)?.originalCode === sqlState;
}

/** Runs `write`; a refusal `matches` recognises reads `code` with `message`, its cause kept. */
async function refuseOn<T>(
  matches: (err: unknown) => boolean,
  message: string,
  write: () => Promise<T>,
  code: 'PRECONDITION_FAILED' | 'CONFLICT' = 'PRECONDITION_FAILED'
): Promise<T> {
  try {
    return await write();
  } catch (err) {
    if (matches(err)) throw new TRPCError({ code, message, cause: err });
    throw err;
  }
}

/**
 * `true` when `err` is the database's refusal of an inactive company function on an active event or
 * a template item: SQLSTATE `LK001`, raised by the triggers of migration
 * `20261111120000_company_function_active_triggers` (#242).
 */
export function isInactiveFunctionRefusal(err: unknown): boolean {
  return isTriggerRefusal(err, 'LK001');
}

/**
 * Runs a write the inactive-function triggers guard: their refusal reads PRECONDITION_FAILED with
 * `message`, keeping the database error as its cause; anything else is rethrown as it is.
 */
export function refuseOnInactiveFunction<T>(message: string, write: () => Promise<T>): Promise<T> {
  return refuseOn(isInactiveFunctionRefusal, message, write);
}

/**
 * `true` when `err` is the database's refusal of a retired phase (#251): a row, an active event or a
 * template item newly put on it, a row reopened or an event uncancelled on it, or the retirement of a
 * phase still in use. SQLSTATE `LK002`, raised by the triggers of migration
 * `20261203000000_phase_active_triggers`.
 */
export function isRetiredPhaseRefusal(err: unknown): boolean {
  return isTriggerRefusal(err, 'LK002');
}

/** What a row, an event or a template item saved with a retired phase answers. */
export const RETIRED_PHASE_CHOSEN = 'La fase scelta è stata ritirata. Scegline una attiva.';

/**
 * Runs a write the retired-phase triggers guard: their refusal reads `code` (PRECONDITION_FAILED
 * unless said otherwise) with `message`, keeping the database error as its cause; anything else is
 * rethrown as it is.
 */
export function refuseOnRetiredPhase<T>(
  message: string,
  write: () => Promise<T>,
  code?: 'PRECONDITION_FAILED' | 'CONFLICT'
): Promise<T> {
  return refuseOn(isRetiredPhaseRefusal, message, write, code);
}

/**
 * What a settings test, a live read or a send (the verification email, #255) answers when the
 * external system refuses it (#193):
 * PRECONDITION_FAILED, as for a stored configuration that does not let the operation succeed, with a
 * fixed text the admin can act on. A 4xx keeps its message in production, where a 5xx is masked. The
 * system's own error stays out of it and the caller logs it; a database or internal failure never
 * comes here.
 */
export function externalCheckFailed(message: string): TRPCError {
  return new TRPCError({ code: 'PRECONDITION_FAILED', message });
}

/**
 * Extracts the trace ID from the `x-luke-trace-id` request header,
 * falling back to the Fastify-assigned request ID.
 */
export function getTraceId(req: FastifyRequest): string | undefined {
  const header = req.headers['x-luke-trace-id'];
  return (Array.isArray(header) ? header[0] : header) || req.id;
}

/** A tRPC error's status as tRPC's own adapter answers it; any other error's `statusCode`, or 500. */
function mapHttpStatus(err: unknown): number {
  if (err instanceof TRPCError) return getHTTPStatusCodeFromError(err);
  const statusCode =
    err && typeof err === 'object' && 'statusCode' in err && typeof err.statusCode === 'number'
      ? err.statusCode
      : 500;
  if (statusCode >= 400 && statusCode <= 599) return statusCode;
  return 500;
}

/**
 * In production a 4xx tRPC error keeps its message — written for the caller, as the tRPC formatter
 * keeps it — and everything else reads `Internal server error`: a 5xx can carry internals, and a
 * Fastify error's text (a body parser's, say) was never written for the caller.
 */
function safeMessage(err: unknown, status: number): string {
  if (!isProd) return toErrorMessage(err);
  if (err instanceof TRPCError && status < 500) return err.message || 'Richiesta non valida';
  return 'Internal server error';
}

/**
 * Whether a Fastify-level error is the global limiter's refusal: tRPC procedures handle their own
 * rate-limit errors, so only the `onRequest` limiter's reaches this handler with that cause.
 */
function isGlobalRateLimitRefusal(err: unknown): err is TRPCError & { cause: RateLimitExceededCause } {
  return err instanceof TRPCError && isRateLimitExceededCause(err.cause);
}

function toResponseBody(err: unknown, status: number, traceId?: string) {
  const base: Record<string, unknown> = {
    error: true,
    message: safeMessage(err, status),
    code: err instanceof TRPCError ? err.code : 'INTERNAL_SERVER_ERROR',
    // The global limiter's refusal (`globalRateLimit.ts`): the seconds of its `Retry-After` header.
    retryAfterSeconds: isGlobalRateLimitRefusal(err) ? err.cause.retryAfterSeconds : undefined,
    traceId,
  };
  if (!isProd) {
    base.stack = err instanceof Error ? err.stack : undefined;
  }
  return base;
}

/**
 * Registers the global Fastify error handler. Maps tRPC and HTTP errors to status codes, logs the
 * failure once through the root logger (`lib/logger.ts`) — its `err` serializer keeps message, stack
 * and cause, its `redact` drops credentials — and keeps the stack out of production responses.
 */
export function setGlobalErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler(
    (err: FastifyError, req: FastifyRequest, reply: FastifyReply) => {
      const traceId = getTraceId(req);
      const status = mapHttpStatus(err);
      // A global rate-limit refusal is logged once, at warn, by the limiter's `onExceeded`.
      if (!isGlobalRateLimitRefusal(err)) {
        req.log.error({ err, traceId, method: req.method, url: req.url, ip: req.ip }, 'request failed');
      }
      if (reply.sent) return;
      reply
        .code(status)
        .type('application/json')
        .send(toResponseBody(err, status, traceId));
    }
  );
}

/**
 * Logs a failed tRPC call once. An `INTERNAL_SERVER_ERROR` is a fault to diagnose: the error goes
 * whole, so the root logger's serializer keeps its stack and its cause chain — many carry a `cause`
 * precisely so the real failure reaches this line. Any other code is an answer — a 4xx the caller
 * earned, or an expected 5xx such as maintenance's `SERVICE_UNAVAILABLE` on every call: its code
 * and message under the same `err` key, without a stack.
 */
export function logTrpcError(
  log: FastifyBaseLogger,
  { path, error, traceId }: { path?: string; error: TRPCError; traceId?: string }
): void {
  if (error.code === 'INTERNAL_SERVER_ERROR') {
    // tRPC wraps an exception no procedure caught in an error with its message and stack: the
    // wrapper would print both twice, so the exception itself goes.
    log.error({ path, err: error.cause?.message === error.message ? error.cause : error, traceId }, 'tRPC error');
    return;
  }
  // A cause is worth a field only when it says more than the message: tRPC copies a Zod cause's
  // text into the message, and wraps a rate limit's `{ retryAfterSeconds }` in a cause with none.
  const cause = error.cause?.message && error.cause.message !== error.message ? error.cause.message : undefined;
  log.error({ path, err: { code: error.code, message: error.message }, cause, traceId }, 'tRPC error');
}

/**
 * One issue of a failed input parse. `path` is the full dotted path (`data.retailMultiplier`), not
 * its first segment: most mutations nest their fields, so `z.flattenError`'s first-segment
 * grouping filed every issue under `data`. `''` for an issue on the input itself.
 */
export interface ZodIssueData {
  path: string;
  message: string;
}

/**
 * A `SERVICE_UNAVAILABLE` that says why (#259): the formatter sends `reason` as
 * `data.unavailableReason`, which survives production's masking of every 5xx message, and the web
 * shows that reason's text (`SERVICE_UNAVAILABLE_MESSAGES`). The message is for the logs only.
 */
export class ServiceUnavailableError extends TRPCError {
  readonly reason: ServiceUnavailableReason;

  constructor(
    reason: ServiceUnavailableReason,
    { message = `Service unavailable: ${reason}`, cause }: { message?: string; cause?: unknown } = {}
  ) {
    super({ code: 'SERVICE_UNAVAILABLE', message, cause });
    this.reason = reason;
  }
}

/**
 * A restore that failed after closing the instance (#311): a server fault (500, masked in production),
 * with where it left the instance in `data.restoreOutcome` — closed either way.
 */
export class RestoreFailedError extends TRPCError {
  constructor(readonly outcome: RestoreOutcome, { message, cause }: { message: string; cause?: unknown }) {
    super({ code: 'INTERNAL_SERVER_ERROR', message, cause });
  }
}

/**
 * An `UNAUTHORIZED` that means the caller's session is over: a bearer that no longer authenticates
 * (revoked, expired, its user gone or inactive). The formatter sends `data.sessionEnded: true`, the
 * web's only sign-out signal (ADR-052); every other `UNAUTHORIZED` — a wrong current password, a
 * refused sign-in, a request that carried no bearer — leaves the session alone.
 */
export class SessionEndedError extends TRPCError {
  constructor(message = 'Sessione non più valida') {
    super({ code: 'UNAUTHORIZED', message });
  }
}

/**
 * A `CONFLICT` from the idempotency layer (`withIdempotency`, #248), not from the procedure: the key's
 * first request is still running (`inFlight`), or the key was used with other data (`conflict`).
 * The formatter sends `data.idempotency`, so the web keeps the action's key: neither answer means
 * the request ran and stored nothing, as a refusal by the procedure itself does.
 */
export class IdempotencyRefusedError extends TRPCError {
  constructor(
    readonly refusal: 'inFlight' | 'conflict',
    message: string
  ) {
    super({ code: 'CONFLICT', message });
  }
}

/**
 * Error shape returned to tRPC clients: `TRPCDefaultErrorShape` plus, on `data`:
 * - `retryAfterSeconds`, populated for rate-limit errors (not every `TOO_MANY_REQUESTS`) so
 *   clients can render an upper-bound `Retry-After` (the whole window) without recomputing it
 *   (the global limiter's 429, outside tRPC, carries the time left: `toResponseBody`);
 * - `zodIssues`, for a 4xx whose cause is a `ZodError`: the message keeps only the first issue,
 *   and this keeps every issue with the field it belongs to;
 * - `unavailableReason`, for a `ServiceUnavailableError`: why the service is unavailable;
 * - `sessionEnded`, for a `SessionEndedError`: the session is over, sign out;
 * - `idempotency`, for an `IdempotencyRefusedError`: which refusal of the idempotency layer;
 * - `restoreOutcome`, for a `RestoreFailedError`: where the failed restore left the instance.
 */
export interface LukeErrorShape extends TRPCDefaultErrorShape {
  data: TRPCDefaultErrorShape['data'] & {
    retryAfterSeconds?: number;
    zodIssues?: ZodIssueData[];
    unavailableReason?: ServiceUnavailableReason;
    sessionEnded?: true;
    idempotency?: IdempotencyRefusedError['refusal'];
    restoreOutcome?: RestoreOutcome;
  };
}

/**
 * A 4xx is the caller's to fix, and its message is written for them, so it passes in every
 * environment. A 5xx can carry internals (driver errors, hosts, paths), so production replaces
 * it; the original still reaches the `tRPC error` log line (`logTrpcError`).
 * A failed input parse carries `ZodError`'s JSON dump of every issue as its message; the first
 * issue's own message replaces it, which is what a form bound to the same schema would show.
 */
function clientMessage(shape: TRPCDefaultErrorShape, error: TRPCError): string {
  if (shape.data.httpStatus >= 500) return isProd ? 'Internal server error' : shape.message;
  if (error.cause instanceof ZodError && error.message === error.cause.message) {
    return error.cause.issues[0]?.message ?? shape.message;
  }
  return shape.message;
}

/**
 * tRPC error formatter compatible with `initTRPC.create({ errorFormatter })`.
 * Decides which message reaches the client (see `clientMessage`) and surfaces
 * `retryAfterSeconds` for rate-limit errors (see `rateLimitError.ts`), `unavailableReason` for a
 * `ServiceUnavailableError`, `sessionEnded` for a `SessionEndedError` and `idempotency` for an
 * `IdempotencyRefusedError`.
 */
export const trpcErrorFormatter: TRPCErrorFormatter<Context, LukeErrorShape> = ({ shape, error }) => {
  const retryAfterSeconds = isRateLimitExceededCause(error.cause)
    ? error.cause.retryAfterSeconds
    : undefined;
  // A 4xx only: an output that breaks its schema is a 500 with a ZodError cause too, and its
  // paths describe the server's schema, not anything the caller sent.
  const zodIssues: ZodIssueData[] | undefined =
    shape.data.httpStatus < 500 && error.cause instanceof ZodError
      ? error.cause.issues.map(issue => ({ path: issue.path.map(String).join('.'), message: issue.message }))
      : undefined;

  return {
    ...shape,
    message: clientMessage(shape, error),
    data: {
      ...shape.data,
      ...(retryAfterSeconds !== undefined && { retryAfterSeconds }),
      ...(zodIssues !== undefined && { zodIssues }),
      ...(error instanceof ServiceUnavailableError && { unavailableReason: error.reason }),
      ...(error instanceof SessionEndedError && { sessionEnded: true as const }),
      ...(error instanceof IdempotencyRefusedError && { idempotency: error.refusal }),
      ...(error instanceof RestoreFailedError && { restoreOutcome: error.outcome }),
    },
  };
};
