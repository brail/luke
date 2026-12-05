/**
 * NAV as a user-facing read sees it: one configuration reader and one query-failure answer for the
 * NAV settings page and every procedure that queries NAV directly, so they answer a broken
 * configuration or an unanswered query the same way (#193, #213).
 */

import { TRPCError } from '@trpc/server';

import type { PrismaClient } from '@luke/db';
import { getNavDbConfig, NavConfigIncompleteError, type NavDbConfig, type NavValidatedKey } from '@luke/nav';

import { getConfig, rethrowUnreadable } from './configManager';
import { externalCheckFailed } from './error';
import { NAV_POOL_CLOSED, runOnNavPool } from './navPoolGate';

import type { FastifyBaseLogger } from 'fastify';

/** What an admin is told when a stored NAV value fails its schema: one message per such key. */
const INVALID_STORED_VALUE: Record<NavValidatedKey, string> = {
  'integrations.nav.port': 'La porta NAV salvata non è valida: inseriscila di nuovo e salva.',
  'integrations.nav.readOnly': 'L\'impostazione "sola lettura" NAV salvata non è valida: salvala di nuovo.',
};

/**
 * The saved connection, or the answer an admin can act on: PRECONDITION_FAILED for an incomplete
 * configuration or an invalid stored value, a request to enter again a value that does not decrypt.
 */
export function readNavConfig(prisma: PrismaClient): Promise<NavDbConfig> {
  return getNavDbConfig(prisma, getConfig).catch((error: unknown) => {
    if (error instanceof NavConfigIncompleteError) {
      throw externalCheckFailed(
        error.invalidKey
          ? INVALID_STORED_VALUE[error.invalidKey]
          : 'Configurazione NAV incompleta. Salva tutti i campi (host, porta, database, utente, password, company).'
      );
    }
    return rethrowUnreadable(error);
  });
}

/** Logs a NAV query a user-facing read could not complete; `read` names which one. */
export function logNavQueryFailure(logger: FastifyBaseLogger, err: unknown, read: string): void {
  logger.warn({ err, read }, 'NAV query failed');
}

/**
 * What a user-facing NAV read answers when SQL Server does not answer it:
 * `externalCheckFailed`, with the driver's error in the log only.
 */
export function navQueryFailed(logger: FastifyBaseLogger, err: unknown, read: string): TRPCError {
  logNavQueryFailure(logger, err, read);
  return externalCheckFailed('Query NAV non riuscita: verifica connessione e company');
}

/**
 * Runs a user-facing NAV read or manual sync through the pool gate (`navPoolGate.ts`), from reading
 * the settings to its last query, so a settings change never closes the pool under it and it never
 * reopens the pool with the old settings. While a change holds the gate it answers CONFLICT.
 */
export async function onNavPool<T>(job: () => Promise<T>): Promise<T> {
  const result = await runOnNavPool(job);
  if (result === NAV_POOL_CLOSED) {
    throw new TRPCError({ code: 'CONFLICT', message: 'Configurazione NAV in aggiornamento: riprova tra poco' });
  }
  return result;
}
