/**
 * Backup work runs alongside backup work, a restore runs alone, and a restore that could not write
 * its maintenance state back keeps the instance closed, retrying until it can (#308). Fresh modules
 * per test: the state is the process's own. The settings writer and the sign-out are stubbed: the
 * lockdown's own logic is under test, not the database.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MaintenanceModeState } from '@luke/core';

import { createSilentLogger } from './helpers/logger';

const { saveConfig, revokingTransaction } = vi.hoisted(() => ({
  saveConfig: vi.fn(async () => undefined),
  revokingTransaction: vi.fn(async () => undefined),
}));
vi.mock('../src/lib/configManager', () => ({
  UnreadableStoredConfigError: class extends Error {},
  acquireAppConfigWriteLock: vi.fn(),
  getConfig: vi.fn(),
  saveConfig,
  writeConfigsTx: vi.fn(),
}));
vi.mock('../src/lib/sessionRevocation', () => ({ revokingTransaction }));

let exclusion: typeof import('../src/lib/backup/exclusion');
let maintenance: typeof import('../src/lib/maintenanceMode');

beforeEach(async () => {
  vi.resetModules();
  saveConfig.mockReset().mockResolvedValue(undefined);
  revokingTransaction.mockReset().mockResolvedValue(undefined);
  exclusion = await import('../src/lib/backup/exclusion');
  maintenance = await import('../src/lib/maintenanceMode');
});

afterEach(() => {
  vi.useRealTimers();
});

const ACTIVE = (): MaintenanceModeState => ({
  ...maintenance.DEFAULT_STATE, status: 'ACTIVE', message: 'Ripristino database in corso',
});

describe('backup work and restores', () => {
  it('backup work runs together; a restore is refused at once while any runs', async () => {
    const first = exclusion.claimBackupWork();
    const second = exclusion.claimBackupWork();
    await expect(exclusion.claimRestore()).rejects.toThrow(exclusion.BACKUP_WORK_RUNNING);

    first();
    first(); // a second call releases nothing more
    await expect(exclusion.claimRestore()).rejects.toThrow(exclusion.BACKUP_WORK_RUNNING);
    second();
    expect(await exclusion.claimRestore()).toBeTypeOf('function');
  });

  it('while a restore runs, backup work, other work, maintenance commands and another restore are refused', async () => {
    const release = await exclusion.claimRestore();
    expect(exclusion.tryClaimBackupWork()).toBe(exclusion.RESTORE_RUNNING);
    expect(exclusion.tryClaimWork('kimo-sync')).toBe(exclusion.RESTORE_RUNNING);
    expect(() => exclusion.claimBackupWork({ id: 'bridge:a', busy: 'busy' })).toThrow(exclusion.RESTORE_RUNNING);
    expect(() => exclusion.assertNoRestore()).toThrow(exclusion.RESTORE_RUNNING);
    await expect(exclusion.claimRestore()).rejects.toThrow(exclusion.RESTORE_ALREADY_RUNNING);

    release();
    expect(() => exclusion.assertNoRestore()).not.toThrow();
    expect(exclusion.tryClaimBackupWork()).toBeTypeOf('function');
  });

  it('a key runs once; its refusal holds no share of backup work', async () => {
    const bridge = exclusion.claimBackupWork({ id: 'bridge:a', busy: 'busy' });
    expect(() => exclusion.claimBackupWork({ id: 'bridge:a', busy: 'busy' })).toThrow('busy');
    exclusion.claimBackupWork({ id: 'bridge:b', busy: 'busy' })();

    bridge();
    expect(await exclusion.claimRestore()).toBeTypeOf('function');
  });
});

describe('the restore lockdown', () => {
  it('closes the instance to roles that cannot bypass maintenance until it is released', async () => {
    const state = ACTIVE();
    maintenance.holdRestoreLockdown(state);
    // Never queried: the held state answers first.
    await expect(maintenance.getMaintenanceState({} as never)).resolves.toBe(state);
    expect(maintenance.refusedByRestoreLockdown('editor')).toBe(true);
    expect(maintenance.refusedByRestoreLockdown('admin')).toBe(false);

    maintenance.releaseRestoreLockdown();
    expect(maintenance.refusedByRestoreLockdown('editor')).toBe(false);
  });

  it('ends once the state is written back', async () => {
    maintenance.holdRestoreLockdown(ACTIVE());

    await expect(maintenance.writeBackRestoreLockdown({} as never, createSilentLogger())).resolves.toBe(true);
    expect(saveConfig).toHaveBeenCalledOnce();
    expect(revokingTransaction).toHaveBeenCalledOnce();
    expect(maintenance.refusedByRestoreLockdown('editor')).toBe(false);
  });

  it.each([
    ['the state write', () => saveConfig.mockRejectedValueOnce(new Error('database down'))],
    ['the sign-out', () => revokingTransaction.mockRejectedValueOnce(new Error('database down'))],
  ])('a failed write-back (%s) keeps everything closed and is retried until it succeeds', async (_step, failOnce) => {
    vi.useFakeTimers();
    const state = ACTIVE();
    maintenance.holdRestoreLockdown(state);
    failOnce();

    await expect(maintenance.writeBackRestoreLockdown({} as never, createSilentLogger())).resolves.toBe(false);
    maintenance.releaseRestoreLockdown();
    // Not even a new hold resets it: only a written-back state ends it.
    maintenance.holdRestoreLockdown(maintenance.DEFAULT_STATE);

    await expect(maintenance.getMaintenanceState({} as never)).resolves.toBe(state);
    expect(maintenance.refusedByRestoreLockdown('viewer')).toBe(true);
    await expect(exclusion.claimRestore()).rejects.toThrow(exclusion.RESTORE_CLOSING);
    expect(exclusion.tryClaimBackupWork()).toBe(exclusion.RESTORE_CLOSING);
    expect(() => exclusion.assertNoRestore()).toThrow(exclusion.RESTORE_CLOSING);

    await vi.advanceTimersByTimeAsync(maintenance.WRITE_BACK_RETRY_MS);

    expect(maintenance.restoreWriteBackPending()).toBe(false);
    expect(maintenance.refusedByRestoreLockdown('viewer')).toBe(false);
    expect(await exclusion.claimRestore()).toBeTypeOf('function');
  });
});
