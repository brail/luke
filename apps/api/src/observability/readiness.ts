/**
 * Extensible readiness check system.
 *
 * Provides modular checks (database, secrets, LDAP) that are run in parallel
 * and aggregated into a single status response. New checks can be added to
 * `getReadinessChecks` without modifying the runner or HTTP route.
 */


import { deriveSecret, OutboundRefusedError, validateMasterKey } from '@luke/core/server';
import type { PrismaClient } from '@luke/db';

import { getLdapConfig, isLdapEnabled } from '../lib/configManager';
import { toErrorMessage } from '../lib/error';
import { createLdapClient } from '../lib/ldapTls';

import type { FastifyBaseLogger } from 'fastify';


/** Describes a single readiness check with a name and an async probe function. */
export interface ReadinessCheck {
  name: string;
  check: () => Promise<{ ok: boolean; message?: string }>;
}

/**
 * Probes the database connection by executing `SELECT 1`.
 *
 * @returns `{ ok: true }` on success, or `{ ok: false, message }` on failure.
 */
export async function checkDatabase(
  prisma: PrismaClient
): Promise<{ ok: boolean; message?: string }> {
  try {
    // Raw SQL exemption (CLAUDE.md Stack Constraints): health-probe query.
    await prisma.$queryRaw`SELECT 1`;
    return { ok: true };
  } catch (error: unknown) {
    return { ok: false, message: toErrorMessage(error) };
  }
}

/**
 * Verifies that HKDF secret derivation is operational by performing a test derivation.
 *
 * @returns `{ ok: true }` on success, or `{ ok: false, message }` if derivation fails.
 */
export async function checkSecrets(): Promise<{
  ok: boolean;
  message?: string;
}> {
  try {
    deriveSecret('api.jwt'); // Derivation probe
    return { ok: true };
  } catch {
    return { ok: false, message: 'Secret derivation failed' };
  }
}

/**
 * Probes the LDAP server with a bind/unbind cycle if LDAP is enabled in AppConfig.
 *
 * Skips and returns `ok: true` when LDAP is disabled, or when this instance may not call LDAP (#309).
 * Uses a 2-second connect/operation timeout.
 *
 * @returns `{ ok: true }` on success, or `{ ok: false, message }` if the bind fails.
 */
export async function checkLdap(
  prisma: PrismaClient
): Promise<{ ok: boolean; message?: string }> {
  try {
    if (!(await isLdapEnabled(prisma))) {
      return { ok: true, message: 'LDAP disabled, skipped' };
    }

    const config = await getLdapConfig(prisma);

    // Ping LDAP with a short timeout (ldapts: lazy connection on first bind)
    const client = createLdapClient(config, { timeout: 2000, connectTimeout: 2000 });

    try {
      await client.bind(config.bindDN, config.bindPassword);
      return { ok: true };
    } catch (err: unknown) {
      return { ok: false, message: `LDAP bind failed: ${toErrorMessage(err)}` };
    } finally {
      try {
        await client.unbind();
      } catch {
        // ignore
      }
    }
  } catch (error: unknown) {
    // A policy refusal is not an outage (#309): this instance may not call LDAP at all. A policy
    // never set is a wiring fault, reported as a failure below.
    if (error instanceof OutboundRefusedError && error.reason === 'not-allowed') {
      return { ok: true, message: 'LDAP outbound refused on this instance, skipped' };
    }
    // The runner publishes only ok/failed and logs this message, so it may name the broken key.
    return { ok: false, message: toErrorMessage(error) };
  }
}

/**
 * Returns the list of all registered readiness checks.
 *
 * Add new entries here to extend the `/readyz` probe with additional integrations
 * (e.g. SAP, external APIs) without modifying the runner or the HTTP route.
 */
export function getReadinessChecks(prisma: PrismaClient): ReadinessCheck[] {
  return [
    { name: 'database', check: () => checkDatabase(prisma) },
    { name: 'secrets', check: () => checkSecrets() },
    { name: 'ldap', check: () => checkLdap(prisma) },
    // Future: { name: 'sap', check: () => checkSap(prisma) }
    // Future: { name: 'external-api', check: () => checkExternalApi(prisma) }
  ];
}

/**
 * Runs all registered readiness checks in parallel and aggregates the results.
 *
 * The returned status map holds only `ok` or `failed` per check: a failing check's
 * message is logged, never returned.
 *
 * @returns An object with `allOk` (true if every check passed), a per-check status map,
 *          and the current ISO timestamp.
 */
export async function runReadinessChecks(
  prisma: PrismaClient,
  logger: Pick<FastifyBaseLogger, 'warn'>
): Promise<{
  allOk: boolean;
  checks: Record<string, 'ok' | 'failed'>;
  timestamp: string;
}> {
  const checks = getReadinessChecks(prisma);
  const results = await Promise.allSettled(checks.map(c => c.check()));

  const checksStatus: Record<string, 'ok' | 'failed'> = {};
  const failures: Record<string, string> = {};

  results.forEach((result, i) => {
    const { name } = checks[i];
    if (result.status === 'fulfilled' && result.value.ok) {
      checksStatus[name] = 'ok';
      return;
    }
    checksStatus[name] = 'failed';
    failures[name] =
      result.status === 'fulfilled'
        ? (result.value.message ?? 'no message')
        : toErrorMessage(result.reason);
  });

  const allOk = Object.keys(failures).length === 0;
  if (!allOk) logger.warn({ checks: failures }, 'Readiness check failed');

  return {
    allOk,
    checks: checksStatus,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Performs fail-fast checks that must pass before the server accepts traffic.
 *
 * Verifies: database connectivity, master key availability, and JWT secret derivation.
 * Throws a detailed error if any check fails, allowing the boot sequence to exit cleanly.
 */
export async function checkBootstrapDependencies(
  prisma: PrismaClient,
  logger: FastifyBaseLogger
): Promise<void> {
  try {
    // Test database connection
    await prisma.$connect();
    logger.info('Database connection established');

    // Test master key availability
    if (!validateMasterKey()) {
      throw new Error('Master key unavailable or invalid');
    }

    // Test secret derivation
    try {
      deriveSecret('api.jwt');
      logger.info('JWT secrets derived successfully');
    } catch (error: unknown) {
      throw new Error('Failed to derive JWT secrets', { cause: error });
    }
  } catch (error: unknown) {
    // The caller (`start` in server.ts) logs it once, whole. Each wrapper's message carries only its
    // own text: pino's serializer appends the cause chain (`… failed: Failed to derive JWT secrets: …`).
    throw new Error('Bootstrap dependency check failed', { cause: error });
  }
}
