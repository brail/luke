/**
 * NAV as a user-facing read sees it: one configuration reader and one query-failure answer for the
 * NAV settings page and every procedure that queries NAV directly, so they answer a broken
 * configuration or an unanswered query the same way (#193, #213).
 *
 * Also the check that lets a scheduled NAV run start (`navReadyForScheduledRun`, #364), shared by the
 * master-data, portfolio and KIMO schedulers.
 */

import { TRPCError } from '@trpc/server';

import type { PrismaClient } from '@luke/db';
import { getNavDbConfig, NavConfigIncompleteError, type NavDbConfig, type NavValidatedKey } from '@luke/nav';

import { getConfig, rethrowUnreadable } from './configManager';
import { externalCheckFailed } from './error';
import { NAV_POOL_CLOSED, runOnNavPool } from './navPoolGate';
import { notifyAdmins, notifyDeduped, SYSTEM_FAILURE_DEDUP_MS } from './notifications';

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

/** Schedulers already told the NAV configuration is incomplete: told again only after it was complete. */
const warnedIncomplete = new Set<string>();

/** Tests only: forgets which schedulers were told, so each test starts from a fresh process. */
export function resetScheduledNavWarningsForTests(): void {
  warnedIncomplete.clear();
}

/**
 * Whether a scheduled NAV run may start: not while a connection field is missing (`getNavDbConfig`
 * refuses it), a setting to finish rather than a failed sync, so the run records no failure (#364). The
 * first skip warns and tells the admins once that the scheduled syncs are suspended (owner, 2026-12-21),
 * then nothing until the configuration is complete again; the notice is deduped across schedulers and
 * restarts. A stored value its schema refuses (`invalidKey`) or one that does not decrypt is a broken
 * setting, not an unfinished one: left to the run, which records and reports it.
 */
export async function navReadyForScheduledRun(prisma: PrismaClient, scheduler: string, log: FastifyBaseLogger): Promise<boolean> {
  try {
    await getNavDbConfig(prisma, getConfig);
  } catch (error) {
    if (!(error instanceof NavConfigIncompleteError) || error.invalidKey) return true;
    if (!warnedIncomplete.has(scheduler)) {
      warnedIncomplete.add(scheduler);
      log.warn({ err: error }, `${scheduler}: NAV configuration incomplete, scheduled sync skipped`);
      await notifyDeduped(prisma, 'nav-config:incomplete', SYSTEM_FAILURE_DEDUP_MS, () => notifyAdmins(prisma, {
        category: 'SYSTEM',
        title: 'Sincronizzazioni NAV sospese',
        message: 'Configurazione NAV incompleta: le sincronizzazioni automatiche riprendono quando tutti i campi delle impostazioni NAV sono salvati.',
        data: { type: 'nav_config_incomplete' },
      })).catch((err: unknown) => {
        // Not sent: the next skip tries again.
        warnedIncomplete.delete(scheduler);
        log.error({ err }, 'Failed to notify admins of the incomplete NAV configuration');
      });
    }
    return false;
  }
  warnedIncomplete.delete(scheduler);
  return true;
}

/**
 * What a user-facing NAV read answers when SQL Server does not answer it:
 * `externalCheckFailed`, with the driver's error in the log only; `read` names which read.
 */
export function navQueryFailed(logger: FastifyBaseLogger, err: unknown, read: string): TRPCError {
  logger.warn({ err, read }, 'NAV query failed');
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
