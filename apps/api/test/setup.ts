/**
 * Global setup for Vitest tests.
 *
 * `DATABASE_URL` is aligned to `TEST_DATABASE_URL` when present: in Prisma 7
 * the constructor no longer accepts a URL, so every `new PrismaClient()` without
 * an explicit adapter reads from here. Without this alignment, an integration
 * test would end up on the development database.
 *
 * No hardcoded default: if `TEST_DATABASE_URL` is missing, integration suites
 * must fail explicitly, not fall back to an arbitrary database.
 */

import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterAll, afterEach, beforeEach } from 'vitest';

import { resetOutboundPolicyForTests } from '@luke/core/server';

import { setLukeDirForTests } from '../src/lib/backup/workDirs';
import { initInstance } from '../src/lib/instanceRole';

process.env.NODE_ENV = 'test';

// The role and outbound policy a production boot sets, through the server's own helper (#309).
// Reset first: `@luke/core/server` can be shared across test files in one worker.
resetOutboundPolicyForTests();
initInstance({ role: undefined, outboundAllow: undefined });

// This file's restore marker and backup work directories, never the real `~/.luke` (#311): a marker
// left there would close the developer's own API at its next start, and files running in parallel
// would share it, and sweep each other's work directories.
const lukeDir = mkdtempSync(join(tmpdir(), 'luke-data-'));
setLukeDirForTests(lukeDir);
afterAll(() => rmSync(lukeDir, { recursive: true, force: true }));

if (process.env.TEST_DATABASE_URL) {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
}

/**
 * In-memory stores of production modules, zeroed before every test.
 *
 * They're module-level singletons: they survive across tests and, within a
 * file, across specs too. The cleanup used to be re-derived in five places
 * (`brand`, `brandLogo.service` ×2, `pricing`, `ratelimit.integration`,
 * `idempotency.integration`), each with its own comment re-explaining why:
 * a new spec touching a rate-limited mutation would fail obscurely and would
 * have to rediscover the convention.
 *
 * Here and not in a global `beforeEach(resetTestData)`: truncating the
 * database before every test would wipe out the fixtures that eight specs
 * build in `beforeAll`. Zeroing an in-memory map doesn't touch anything
 * persisted.
 *
 * It's still legitimate to call `.clear()` **inside** a test to simulate the
 * window expiring: there it's an assertion, not cleanup.
 */
beforeEach(async () => {
  const [{ rateLimitStore }, { idempotencyStore }, { setSessionsNotBefore }] = await Promise.all([
    import('../src/lib/ratelimit'),
    import('../src/lib/idempotency'),
    import('../src/lib/sessionsFloor'),
  ]);
  rateLimitStore.clear();
  idempotencyStore.clear();
  // The floor a restore sets: a test's restore must not end the next test's sessions.
  setSessionsNotBefore(null);
});

/**
 * Work a test started without waiting for it (derivatives, a replaced logo's cleanup) settles
 * before the next test, or the next file on the same worker database, begins: left running, it
 * writes into their database and storage. After each test rather than before, so the last test of
 * a file is covered too.
 */
afterEach(async () => {
  const { backgroundWorkIdle } = await import('../src/lib/backgroundWork');
  await backgroundWorkIdle();
});

// The single point where the test Prisma client gets closed: once per file.
// Disconnecting per-test is what exhausted the pool, and it's the reason the
// specs have no database teardown hook.
afterAll(async () => {
  const { disconnectTestDb } = await import('./helpers/database');
  await disconnectTestDb();
});
