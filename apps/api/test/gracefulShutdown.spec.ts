/**
 * The shutdown (#347): SIGTERM runs it, `onClose` hooks included, even with `instrument.ts` preloaded
 * and telemetry off (#87). `closeAll` closes the server, then waits — within its drain budget,
 * 3.5 s — for what still runs: claimed work, requests and procedures in flight, NAV pool users, a
 * write-back retry. It exits clean only when everything drained in time; at the deadline it names
 * what was left. It never disconnects Prisma nor closes the NAV pool: the exit ends the connections.
 */

import { spawn } from 'child_process';
import { Agent } from 'http';
import { join } from 'path';
import { setTimeout as delay } from 'timers/promises';

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PrismaClient } from '@luke/db';
import * as nav from '@luke/nav';

import { runInBackground } from '../src/lib/backgroundWork';
import { claimRestore, tryClaimBackupWork, tryClaimWork } from '../src/lib/backup/exclusion';
import { registerCalendarNotificationBuffer } from '../src/lib/calendarNotificationBuffer';
import { beginShutdown, closeAll, resetShutdownForTests, stillRunning } from '../src/lib/gracefulShutdown';
import { countRequests } from '../src/lib/inFlightWrites';
import {
  DEFAULT_STATE,
  WRITE_BACK_RETRY_MS,
  guardMaintenance,
  holdRestoreLockdown,
  writeBackRestoreLockdown,
} from '../src/lib/maintenanceMode';
import { runOnNavPool } from '../src/lib/navPoolGate';
import { registerNavSyncScheduler } from '../src/lib/navSyncScheduler';
import { dropCalendarNotificationBuffer } from '../src/lib/notifications';
import { registerRetentionScheduler } from '../src/lib/retentionScheduler';
import { settledWithin } from '../src/lib/settledWithin';

import { heldApp, holdPoints, logTo, send } from './helpers/heldRequests';
import { createSilentLogger } from './helpers/logger';
import { noticePrisma, notify } from './helpers/noticePrisma';

const API_DIR = join(__dirname, '..');
/** The drain budget from the start of the shutdown; past it, the deadline exit. */
const DRAIN_MS = 3_500;
/** The notice flush's end, from the start of the shutdown. */
const FLUSH_MS = 4_500;
/** What a drained exit takes at most here: well before the deadline. */
const DRAINED_WELL_BEFORE_MS = 2_000;

const disconnect = vi.fn(async () => {});
const apps: FastifyInstance[] = [];
const releases: (() => void)[] = [];

/**
 * The shutdown's dependencies, by default with a Prisma whose `$disconnect` is watched: the shutdown
 * must never call it.
 */
function deps(
  fastify: FastifyInstance,
  prisma = { $disconnect: disconnect } as unknown as PrismaClient // only `$disconnect` is watched
) {
  return { fastify, shutdownTelemetry: async () => {}, prisma };
}

/** A bare server, closed after the test if the test did not. */
function bareApp(logLines?: string[]) {
  const app = Fastify({ logger: logTo(logLines) });
  apps.push(app);
  return app;
}

/** A claim on `kind`, released after `ms` (and after the test, whatever happened). */
function claimFor(kind: Parameters<typeof tryClaimWork>[0], ms: number) {
  const release = tryClaimWork(kind);
  if (typeof release === 'string') throw new Error(`claim refused: ${release}`);
  releases.push(release);
  setTimeout(release, ms);
  return release;
}

/** Calls `closeAll`; `elapsed` counts from `started` (by default, the call). */
async function timedClose(fastify: FastifyInstance, started = Date.now()) {
  const clean = await closeAll(deps(fastify));
  return { clean, elapsed: Date.now() - started };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  releases.splice(0).forEach(release => release());
  await Promise.all(apps.splice(0).map(app => app.close()));
  disconnect.mockClear();
  dropCalendarNotificationBuffer();
  resetShutdownForTests();
});

describe('graceful shutdown (process)', () => {
  /** Starts the fixture, sends it SIGTERM once it is ready, and answers its output and exit code. */
  async function runChild(env: Record<string, string> = {}) {
    // Node itself with tsx's loader, not the tsx CLI: the CLI relays a signal to a child process and
    // kills it outright if that child does not acknowledge the signal within 30 ms, which a busy
    // test run can exceed. Production runs `node` directly.
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--import', './src/instrument.ts', 'test/fixtures/shutdownChild.ts'],
      // nosemgrep: luke-no-direct-env -- the child inherits the environment (PATH); only OTel is switched off
      { cwd: API_DIR, env: { ...process.env, OTEL_ENABLED: 'false', ...env } }
    );
    let stdout = '';
    let signalled = false;
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (!signalled && stdout.includes('ready\n')) {
        signalled = true;
        child.kill('SIGTERM');
      }
    });
    const code = await new Promise<number | null>(resolve => child.on('exit', resolve));
    return { stdout, code };
  }

  it('runs the onClose hooks on SIGTERM and exits 0', async () => {
    const { stdout, code } = await runChild();

    expect(stdout).toContain('onClose ran');
    expect(code).toBe(0);
  }, 30_000);

  it('a fatal error during a signal shutdown runs one shutdown, still drains, and exits 1', async () => {
    const { stdout, code } = await runChild({ SHUTDOWN_CHILD_FATAL_DURING_DRAIN: '1' });

    expect(stdout.match(/onClose ran/g)).toHaveLength(1);
    expect(stdout).toContain('work ended');
    expect(code).toBe(1);
  }, 30_000);
});

describe('closeAll: claimed work', () => {
  it('waits for a held claim, then exits drained', async () => {
    const started = Date.now();
    claimFor('feedback-sync', 300);

    const { clean, elapsed } = await timedClose(bareApp(), started);

    expect(clean).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(DRAINED_WELL_BEFORE_MS);
  });

  it('waits for backup work held then released', async () => {
    const release = tryClaimBackupWork();
    if (typeof release === 'string') throw new Error(release);
    releases.push(release);
    const started = Date.now();
    setTimeout(release, 300);

    const { clean, elapsed } = await timedClose(bareApp(), started);

    expect(clean).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(250);
  });

  it('waits for work that running work starts during the wait', async () => {
    const started = Date.now();
    const first = tryClaimWork('feedback-sync');
    if (typeof first === 'string') throw new Error(first);
    releases.push(first);
    setTimeout(() => {
      claimFor('calendar-notifications', 300);
      first();
    }, 200);

    const { clean, elapsed } = await timedClose(bareApp(), started);

    expect(clean).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(450);
  });

  it('takes the deadline exit for a claim still held at the drain budget, and names it', async () => {
    const logLines: string[] = [];
    claimFor('feedback-sync', DRAIN_MS + 2_000);

    const { clean, elapsed } = await timedClose(bareApp(logLines));

    expect(clean).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(DRAIN_MS - 100);
    expect(elapsed).toBeLessThan(DRAIN_MS + 1_000);
    expect(logLines.filter(line => line.includes('feedback-sync'))).toHaveLength(1);
  });

  it('waits for a tick suspended in its maintenance read', async () => {
    // The first maintenance read of this file: nothing cached yet, so the guard reads.
    let finishRead!: () => void;
    const read = new Promise<null>(resolve => (finishRead = () => resolve(null)));
    const prisma = { appConfig: { findUnique: vi.fn(() => read) } } as unknown as PrismaClient; // the guard reads only this
    const tick = vi.fn(async () => {});
    const ticking = guardMaintenance(prisma, 'feedback-sync', tick)();
    await vi.waitFor(() => expect(prisma.appConfig.findUnique).toHaveBeenCalled());

    const closing = closeAll(deps(bareApp()));
    await delay(300);
    expect(await settledWithin(closing, 0)).toBe(false);

    finishRead();
    await ticking;
    expect(tick).toHaveBeenCalled();
    await expect(closing).resolves.toBe(true);
  });

  it('waits for an active NAV pool user', async () => {
    let finish!: () => void;
    const job = runOnNavPool(() => new Promise<void>(resolve => (finish = resolve)));
    releases.push(() => finish());

    const closing = closeAll(deps(bareApp()));
    await delay(300);
    expect(await settledWithin(closing, 0)).toBe(false);

    finish();
    await job;
    await expect(closing).resolves.toBe(true);
  });
});

describe('closeAll: the server close', () => {
  it('a close that never resolves ends at the drain budget, unclean', async () => {
    const app = bareApp();
    vi.spyOn(app, 'close').mockReturnValue(new Promise(() => {}) as never); // a close that hangs

    const { clean, elapsed } = await timedClose(app);

    expect(clean).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(DRAIN_MS - 100);
    expect(elapsed).toBeLessThan(DRAIN_MS + 1_000);
  });

  it('a close that rejects waits to the drain budget, unclean', async () => {
    const app = bareApp();
    vi.spyOn(app, 'close').mockRejectedValue(new Error('close failed') as never); // a close that fails

    const { clean, elapsed } = await timedClose(app);

    expect(clean).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(DRAIN_MS - 100);
  });

  it('runs one shutdown when called twice', async () => {
    const app = bareApp();
    const close = vi.spyOn(app, 'close');

    const [first, second] = await Promise.all([closeAll(deps(app)), closeAll(deps(app))]);

    expect(close).toHaveBeenCalledTimes(1);
    expect([first, second]).toEqual([true, true]);
  });

  it('neither disconnects Prisma nor closes the NAV pool', async () => {
    const closePool = vi.spyOn(nav, 'closePool').mockResolvedValue(undefined);
    const app = bareApp();
    const prisma = { appConfig: { findUnique: vi.fn(async () => null) } } as unknown as PrismaClient; // NAV not configured
    registerNavSyncScheduler(app, prisma);

    await expect(closeAll(deps(app))).resolves.toBe(true);

    expect(disconnect).not.toHaveBeenCalled();
    expect(closePool).not.toHaveBeenCalled();
  });
});

describe('beginShutdown', () => {
  it('refuses backup work and a restore, and still admits other work', async () => {
    beginShutdown();

    expect(typeof tryClaimBackupWork()).toBe('string');
    await expect(claimRestore()).rejects.toMatchObject({ code: 'CONFLICT' });
    const other = tryClaimWork('feedback-sync');
    expect(typeof other).toBe('function');
    if (typeof other === 'function') other();
  });

  describe('a restore whose write-back failed', () => {
    /** A Prisma whose first write fails and whose `$transaction` answers the save's shape afterwards. */
    function failingOnce(next: () => Promise<unknown> = async () => [false]) {
      const $transaction = vi.fn()
        .mockRejectedValueOnce(new Error('database down'))
        .mockImplementationOnce(next)
        .mockResolvedValue([false]);
      return { $transaction } as unknown as PrismaClient; // the write-back only opens transactions
    }

    it('clears the retry timer', async () => {
      const prisma = failingOnce();
      holdRestoreLockdown({ ...DEFAULT_STATE, status: 'ACTIVE' });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      expect(await writeBackRestoreLockdown(prisma, createSilentLogger())).toBe(false);

      beginShutdown();
      await vi.advanceTimersByTimeAsync(WRITE_BACK_RETRY_MS);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
      // Ends the lockdown for the next tests.
      expect(await writeBackRestoreLockdown(prisma, createSilentLogger())).toBe(true);
    });

    it('a retry already running is waited for', async () => {
      let finishRetry!: () => void;
      const prisma = failingOnce(() => new Promise(resolve => (finishRetry = () => resolve([false]))));
      holdRestoreLockdown({ ...DEFAULT_STATE, status: 'ACTIVE' });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      expect(await writeBackRestoreLockdown(prisma, createSilentLogger())).toBe(false);
      await vi.advanceTimersByTimeAsync(WRITE_BACK_RETRY_MS);
      vi.useRealTimers();
      await vi.waitFor(() => expect(finishRetry).toBeDefined());

      const closing = closeAll(deps(bareApp()));
      await delay(300);
      expect(await settledWithin(closing, 0)).toBe(false);

      finishRetry();
      await expect(closing).resolves.toBe(true);
    });
  });
});

describe('closeAll: requests (real HTTP)', () => {
  async function app(logLines?: string[]) {
    const held = await heldApp({ logLines });
    apps.push(held.app);
    return held;
  }

  it('drains a request in flight on a keep-alive connection well before the budget', async () => {
    const { app: server, url, points } = await app();
    const agent = new Agent({ keepAlive: true });
    const gate = points.hold('route');
    const call = send(url, '/route', { agent });
    await gate.reached;
    setTimeout(gate.open, 100);

    const { clean, elapsed } = await timedClose(server);

    await expect(call.response).resolves.toMatchObject({ status: 200, body: 'ok' });
    expect(clean).toBe(true);
    expect(elapsed).toBeLessThan(DRAINED_WELL_BEFORE_MS);
    agent.destroy();
  });

  it('answers every keep-alive request in flight across the close, with no reset', async () => {
    const { app: server, url, points } = await app();
    const agent = new Agent({ keepAlive: true });
    const gates = [points.hold('route'), points.hold('route'), points.hold('route')];
    const calls = gates.map(() => send(url, '/route', { agent }));
    await Promise.all(gates.map(gate => gate.reached));
    gates.forEach((gate, i) => setTimeout(gate.open, 100 * (i + 1)));

    const { clean, elapsed } = await timedClose(server);

    const responses = await Promise.all(calls.map(call => call.response));
    expect(responses.map(response => response.status)).toEqual([200, 200, 200]);
    expect(clean).toBe(true);
    expect(elapsed).toBeLessThan(DRAINED_WELL_BEFORE_MS);
    agent.destroy();
  });

  it.each([
    { what: 'a query held in its procedure', path: '/trpc/read', point: 'procedure' as const },
    { what: 'a signed-in mutation held in its procedure', path: '/trpc/write', method: 'POST', signedIn: true, point: 'procedure' as const },
    { what: 'an anonymous mutation held in its procedure', path: '/trpc/write', method: 'POST', point: 'procedure' as const },
    { what: 'a call held in createContext', path: '/trpc/read', point: 'context' as const },
    { what: 'a call held in a hook', path: '/trpc/read', point: 'hook' as const },
  ])('waits for $what whose client left', async ({ path, method, signedIn, point }) => {
    const { app: server, url, points } = await app();
    const gate = points.hold(point);
    const call = send(url, path, {
      method,
      headers: signedIn ? { 'x-signed-in': '1' } : {},
      body: method === 'POST' ? '{}' : undefined,
    });
    await gate.reached;
    call.abort();
    await delay(100);

    const closing = closeAll(deps(server));
    await delay(300);
    expect(await settledWithin(closing, 0)).toBe(false);

    gate.open();
    await expect(closing).resolves.toBe(true);
  });

  it('stops the scheduler timers before it waits for the requests in flight', async () => {
    // Fastify's own close waits for the connections before it runs `onClose` hooks: a timer stopped
    // there would still fire during the drain. Only the scheduler's interval is faked.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const queryRaw = vi.fn(async () => []);
    const prisma = { $queryRaw: queryRaw } as unknown as PrismaClient; // the retention tick starts with its lock
    const server = Fastify({ logger: false });
    apps.push(server);
    countRequests(server);
    const points = holdPoints();
    server.get('/route', async () => {
      await points.pass('route');
      return 'ok';
    });
    registerRetentionScheduler(server, prisma);
    const url = await server.listen({ port: 0, host: '127.0.0.1' });
    const gate = points.hold('route');
    const call = send(url, '/route');
    await gate.reached;

    const closing = closeAll(deps(server));
    await delay(100);
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    gate.open();

    await expect(call.response).resolves.toMatchObject({ status: 200 });
    await expect(closing).resolves.toBe(true);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('waits for the work a GET started and left running', async () => {
    const { app: server, url, points } = await app();
    const gate = points.hold('background');
    await expect(send(url, '/derive').response).resolves.toMatchObject({ status: 200 });
    await gate.reached;

    const closing = closeAll(deps(server));
    await delay(300);
    expect(await settledWithin(closing, 0)).toBe(false);

    gate.open();
    await expect(closing).resolves.toBe(true);
  });

  it('takes the deadline exit for a download already streaming, without hanging', async () => {
    const logLines: string[] = [];
    const { app: server, url, endStreams } = await app(logLines);
    const download = send(url, '/stream', { agent: new Agent({ keepAlive: true }) });
    await download.res;

    const { clean, elapsed } = await timedClose(server);

    expect(clean).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(DRAIN_MS - 100);
    expect(elapsed).toBeLessThan(DRAIN_MS + 1_000);
    expect(stillRunning()).not.toEqual([]);
    download.abort();
    endStreams();
  });
});

describe('closeAll: calendar notices', () => {
  it('sends a notice produced during the drain', async () => {
    const { prisma, sent } = noticePrisma();
    const app = bareApp();
    registerCalendarNotificationBuffer(app, prisma);
    runInBackground('calendar-notifications', async () => {
      await delay(100);
      await notify(prisma, 'cal-late');
    });

    const clean = await closeAll(deps(app, prisma));

    expect(clean).toBe(true);
    expect(sent).toEqual(['cal-late']);
  });

  it('a send held past the flush deadline ends the shutdown unclean, named in flight in one warn', async () => {
    const logLines: string[] = [];
    const { prisma, hold } = noticePrisma();
    const app = bareApp(logLines);
    registerCalendarNotificationBuffer(app, prisma);
    await notify(prisma, 'cal-held');
    hold('cal-held');
    const started = Date.now();

    const clean = await closeAll(deps(app, prisma));

    expect(clean).toBe(false);
    expect(Date.now() - started).toBeLessThan(FLUSH_MS + 1_000);
    const named = logLines.filter(line => line.includes('cal-held'));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain('"inFlight":["cal-held"]');
  }, 10_000);

  it('sends nothing while a restore runs, and names the buffer unsent', async () => {
    const logLines: string[] = [];
    const { prisma, sent } = noticePrisma();
    const app = bareApp(logLines);
    await notify(prisma, 'cal-restored');
    releases.push(await claimRestore());

    const clean = await closeAll(deps(app, prisma));

    expect(clean).toBe(false);
    expect(sent).toEqual([]);
    expect(logLines.filter(line => line.includes('"buffered":["cal-restored"]'))).toHaveLength(1);
  });
});
