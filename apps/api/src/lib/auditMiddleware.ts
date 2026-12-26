/**
 * tRPC middleware for centralised audit logging.
 * Automatically records SUCCESS or FAILURE for every mutation that uses it.
 */

import { isProduction } from '@luke/core';

import { logAudit } from './auditLog';
import { toErrorCode, toErrorMessage } from './error';
import { t, type Context } from './trpc';

/** Best-effort extraction of a string `id` field from a value of unknown shape. */
function extractId(value: unknown): string | undefined {
  if (value && typeof value === 'object' && 'id' in value) {
    const id = (value as { id: unknown }).id;
    if (typeof id === 'string') return id;
  }
  return undefined;
}

/**
 * Reports a SUCCESS row about to be stored without its target (#129): the procedure names its record
 * by something other than `id`, so filtering the log by target would miss the row. Outside production
 * it throws, so a test run catches the procedure; in production the mutation has already happened, so
 * the row is written and the miss logged.
 */
function reportMissingTarget(ctx: Context, action: string): void {
  const message = `Audit: ${action} succeeded with no targetId: neither its result nor its input carries a string 'id'`;
  if (!isProduction()) throw new Error(message);
  ctx.logger.error({ traceId: ctx.traceId, action }, message);
}

/**
 * Creates a tRPC middleware that automatically logs audit events for mutations.
 * Query procedures are passed through without any audit entry.
 * On success the `targetId` is extracted from the result or input, and a miss is
 * reported (`reportMissingTarget`); on failure only the error code and a truncated
 * message are recorded (no PII).
 *
 * @param action - Action identifier in SCREAMING_SNAKE_CASE (e.g. 'USER_CREATE').
 * @param targetType - Domain entity type affected (e.g. 'User', 'Config').
 * @returns tRPC middleware.
 */
export function withAuditLog(action: string, targetType: string) {
  return t.middleware(async ({ ctx, next, type, input }) => {
    // Mutations only (queries don't need audit)
    if (type !== 'mutation') {
      return next();
    }

    // A procedure error reaches a middleware as a resolved `{ ok: false }`, not as a throw (tRPC
    // 11, whatever the adapter): a `try/catch` around `next()` never saw one, and every failed
    // mutation was logged as SUCCESS.
    const result = await next();

    if (!result.ok) {
      // FAILURE: error code and a truncated message, no PII
      await logAudit(ctx, {
        action,
        targetType,
        targetId: extractId(input),
        result: 'FAILURE',
        metadata: {
          errorCode: toErrorCode(result.error),
          errorMessage: toErrorMessage(result.error).substring(0, 100),
        },
      });
      return result;
    }

    // SUCCESS: extract targetId if present in result or input
    const resultData = result.data;
    const targetId = extractId(resultData) || extractId(input);
    if (!targetId) reportMissingTarget(ctx, action);

    await logAudit(ctx, {
      action,
      targetType,
      targetId,
      result: 'SUCCESS',
      // The mutation's input and output under two container keys, written out so
      // `AuditMetadata` checks them; their children are dynamic by design and are checked at
      // runtime by `sanitizeMetadata`. That split is the contract.
      //
      // There is deliberately no field list here. This used to keep a second, hand-maintained
      // allowlist of 9 input and 7 result fields, which failed twice over: most mutations have
      // none of those fields, so the row was stored as `{}`, and the `input_`/`result_` prefixes
      // it added were not on `SAFE_KEY_LIST`, so whatever it did capture was redacted anyway
      // (`USER_UPDATE` rows read `{"input_role": "[REDACTED]"}`). `sanitizeMetadata` is the one
      // allowlist; nesting keeps `input.role` and `result.role` distinguishable without prefixes.
      //
      // `resultData`, not `result`: the latter is tRPC's middleware envelope, which carries
      // `ctx` (Prisma client, Fastify request) and is circular — persisting it fails the
      // Prisma insert, and `logAudit` swallows that for non-critical actions, so the audit
      // row silently disappears instead of being merely incomplete.
      metadata: {
        input: input && typeof input === 'object' ? input : undefined,
        result: resultData && typeof resultData === 'object' ? resultData : undefined,
      },
    });

    return result;
  });
}
