/**
 * The NAV pool gate (#107): a change of the NAV settings waits for every user of the shared pool
 * before it closes the pool, refuses new users meanwhile, and gives up, writing nothing, when the
 * running ones outlast its bound.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { PrismaClient } from '@luke/db';
import * as nav from '@luke/nav';

import * as configManager from '../src/lib/configManager';
import { getConfig, saveConfig, type BatchConfigKey } from '../src/lib/configManager';
import * as gate from '../src/lib/navPoolGate';
import * as schedulerLock from '../src/lib/schedulerLock';

import { createCallerAs, setupTestDb } from './helpers';

/** The form for the stored settings below: saving it unchanged changes nothing. */
const FORM = { host: 'h', port: 1433, database: 'D', user: 'u', company: 'C', readOnly: false, syncEnabled: true };
const STORED: [BatchConfigKey, string][] = [
  ['integrations.nav.host', 'h'],
  ['integrations.nav.port', '1433'],
  ['integrations.nav.database', 'D'],
  ['integrations.nav.user', 'u'],
  ['integrations.nav.password', 'pw'],
  ['integrations.nav.company', 'C'],
  ['integrations.nav.readOnly', 'false'],
];

let prisma: PrismaClient;
let closePool: MockInstance<typeof nav.closePool>;

beforeEach(async () => {
  prisma = await setupTestDb();
  for (const [key, value] of STORED) await saveConfig(prisma, key, value);
  closePool = vi.spyOn(nav, 'closePool').mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  held.splice(0).forEach(release => release());
  gate.resumeNavPool();
});

/** Releases every held user after each test, so a failed test leaves none behind for the next. */
const held: (() => void)[] = [];

/** A user of the pool that runs until `release()`. */
function holdPool() {
  let release!: () => void;
  const done = gate.runOnNavPool(() => new Promise<void>(resolve => { release = resolve; }));
  held.push(release);
  return { release, done };
}

/** Resolves once a settings change holds the gate. */
async function gateClosed() {
  await vi.waitFor(async () => expect(await gate.runOnNavPool(async () => 'ran')).toBe(gate.NAV_POOL_CLOSED), {
    timeout: 5_000,
  });
}

const gateOpen = async () => expect(await gate.runOnNavPool(async () => 'ran')).toBe('ran');

describe('a NAV settings save', () => {
  it('closes the pool only once the running users have settled, then opens the gate', async () => {
    const replica = holdPool();
    const caller = await createCallerAs('admin');

    const save = caller.integrations.nav.saveConfig({ ...FORM, host: 'new-host' });
    await gateClosed();
    expect(closePool).not.toHaveBeenCalled();
    expect(await getConfig(prisma, 'integrations.nav.host')).toBe('h');

    replica.release();
    await expect(save).resolves.toMatchObject({ connectionChanged: true });
    expect(closePool).toHaveBeenCalledOnce();
    await gateOpen();
  });

  it('waits for a NAV read started before it', async () => {
    let failPool!: (error: Error) => void;
    vi.spyOn(nav, 'getPool').mockImplementation(() => new Promise((_resolve, reject) => { failPool = reject; }));
    const caller = await createCallerAs('admin');

    const read = caller.integrations.nav.sync.preview({ entity: 'brand' });
    await vi.waitFor(() => expect(failPool).toBeDefined());
    const save = caller.integrations.nav.saveConfig({ ...FORM, host: 'new-host' });
    await gateClosed();
    expect(closePool).not.toHaveBeenCalled();

    failPool(new Error('ECONNREFUSED'));
    await expect(read).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await save;
    expect(closePool).toHaveBeenCalledOnce();
  });

  it('turns away NAV reads and manual syncs while it waits, without taking a scheduler lock', async () => {
    const runManually = vi.spyOn(schedulerLock, 'runManually');
    const replica = holdPool();
    const caller = await createCallerAs('admin');

    const save = caller.integrations.nav.saveConfig({ ...FORM, company: 'OTHER' });
    await gateClosed();
    await expect(caller.integrations.nav.sync.preview({ entity: 'brand' })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Configurazione NAV in aggiornamento: riprova tra poco',
    });
    await expect(caller.integrations.nav.sync.run({ entity: 'brand' })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Configurazione NAV in aggiornamento: riprova tra poco',
    });
    for (const trigger of [caller.sales.statistics.portafoglio.triggerSync, caller.sales.statistics.kimo.triggerSync]) {
      await expect(trigger()).rejects.toMatchObject({ code: 'CONFLICT', message: 'Configurazione NAV in aggiornamento: riprova tra poco' });
    }
    expect(runManually).not.toHaveBeenCalled(); // the gate comes before the lock

    replica.release();
    await save;
    // The turned-away request spent no attempt of the manual-sync budget.
    const now = new Date();
    const result = { entity: 'brand', upserted: 0, unlinked: 0, errors: 0, skipped: false, filterMode: 'all' };
    vi.spyOn(nav, 'runNavSync').mockResolvedValue({ startedAt: now, completedAt: now, result });
    await expect(caller.integrations.nav.sync.run({ entity: 'brand' })).resolves.toEqual({ results: [{ ...result, durationMs: 0 }] });
  });

  it('stops the pool users on a company change, but keeps the pool', async () => {
    const replica = holdPool();
    const caller = await createCallerAs('admin');

    const save = caller.integrations.nav.saveConfig({ ...FORM, company: 'OTHER' });
    await gateClosed();
    replica.release();

    await expect(save).resolves.toMatchObject({ connectionChanged: true });
    expect(closePool).not.toHaveBeenCalled();
  });

  it('writes nothing and opens the gate when the users outlast the bound', async () => {
    const pause = gate.pauseNavPool;
    vi.spyOn(gate, 'pauseNavPool').mockImplementation(() => pause(50));
    const replica = holdPool();
    const caller = await createCallerAs('admin');

    await expect(caller.integrations.nav.saveConfig({ ...FORM, host: 'new-host' })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Sincronizzazione NAV in corso: riprova al termine',
    });
    expect(await getConfig(prisma, 'integrations.nav.host')).toBe('h');
    expect(closePool).not.toHaveBeenCalled();
    await gateOpen();

    replica.release();
    await replica.done;
    await expect(caller.integrations.nav.saveConfig({ ...FORM, host: 'new-host' })).resolves.toMatchObject({
      connectionChanged: true,
    });
  });

  it.each(['write', 'pool close'])('opens the gate after a failed %s, and the next save works', async step => {
    if (step === 'write') vi.spyOn(configManager, 'saveConfigs').mockRejectedValueOnce(new Error('database down'));
    else closePool.mockRejectedValueOnce(new Error('socket closed'));
    const caller = await createCallerAs('admin');

    const first = caller.integrations.nav.saveConfig({ ...FORM, host: 'new-host' });
    if (step === 'write') await expect(first).rejects.toThrow();
    else await expect(first).resolves.toMatchObject({ connectionChanged: true });
    await gateOpen();

    await expect(caller.integrations.nav.saveConfig({ ...FORM, host: 'other-host' })).resolves.toMatchObject({
      connectionChanged: true,
    });
  });

  it('repairs an incomplete stored connection without the password, keeping the stored one', async () => {
    await prisma.appConfig.delete({ where: { key: 'integrations.nav.database' } });
    const caller = await createCallerAs('admin');

    await expect(caller.integrations.nav.saveConfig(FORM)).resolves.toMatchObject({ connectionChanged: true });
    expect(closePool).toHaveBeenCalledOnce();
    expect(await getConfig(prisma, 'integrations.nav.password')).toBe('pw');
  });

  it('closes the pool on a new password alone', async () => {
    const caller = await createCallerAs('admin');

    await expect(caller.integrations.nav.saveConfig({ ...FORM, password: 'new-pw' })).resolves.toMatchObject({
      connectionChanged: true,
    });
    expect(closePool).toHaveBeenCalledOnce();
  });

  it('replaces a stored password that does not decrypt', async () => {
    await prisma.appConfig.update({
      where: { key: 'integrations.nav.password' },
      data: { value: 'not-a-ciphertext', isEncrypted: true },
    });
    const caller = await createCallerAs('admin');

    await expect(caller.integrations.nav.saveConfig({ ...FORM, password: 'new-pw' })).resolves.toMatchObject({
      connectionChanged: true,
    });
    expect(closePool).toHaveBeenCalledOnce();
    expect(await getConfig(prisma, 'integrations.nav.password')).toBe('new-pw');
  });

  it('keeps the pool and the gate when nothing changes', async () => {
    const pause = vi.spyOn(gate, 'pauseNavPool');
    const caller = await createCallerAs('admin');

    await expect(caller.integrations.nav.saveConfig(FORM)).resolves.toMatchObject({ connectionChanged: false });
    expect(pause).not.toHaveBeenCalled();
    expect(closePool).not.toHaveBeenCalled();
  });
});
