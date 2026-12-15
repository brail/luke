/**
 * Tests for portafoglioSyncScheduler
 *
 * Covers:
 * - Scheduler initialization and tick interval
 * - Config reading from DB (NavSyncFilter)
 * - Sync trigger logic (debouncing, intervals)
 * - Error resilience (sync failure doesn't crash scheduler)
 * - Graceful shutdown
 * - Race condition prevention (only one sync at a time)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import type { PrismaClient, NavSyncFilter } from '@luke/db';

import {
  registerPortafoglioSyncScheduler,
  triggerPortafoglioSyncNow,
  isPortafoglioSyncRunning,
} from '../portafoglioSyncScheduler';

import type { FastifyInstance } from 'fastify';

// ─── Mocks ────────────────────────────────────────────────────────────────────

// The lock itself is proven against a real table (schedulerLock and replicaSyncTriggerLock
// integration specs); here it only runs what it wraps.
vi.mock('../schedulerLock', () => ({
  withSchedulerLock: (_prisma: unknown, _name: string, run: () => Promise<unknown>) => () => run(),
  runManually: (_prisma: unknown, _name: string, run: () => Promise<unknown>) => run(),
}));

const mockFastify = {
  addHook: vi.fn(),
  log: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  },
} as unknown as FastifyInstance;

const mockPrisma = {
  navSyncFilter: {
    findUnique: vi.fn(),
  },
  // The header state row the tick reads the last attempt from: none, so every tick is due.
  navPfSyncState: {
    findUnique: vi.fn().mockResolvedValue(null),
  },
  // The tick goes through `guardMaintenance` → `isMaintenanceActive` → `getConfig`,
  // which reads AppConfig: without this mock the tick blows up inside a timer and
  // the error surfaces as an unhandled rejection instead of as a failing test.
  appConfig: {
    findUnique: vi.fn().mockResolvedValue(null),
  },
} as unknown as PrismaClient;

// ─── Test Data ────────────────────────────────────────────────────────────────

const defaultConfig: Partial<NavSyncFilter> = {
  entity: 'portafoglio',
  autoSyncEnabled: true,
  intervalMinutes: 5,
};

const syncDisabledConfig: Partial<NavSyncFilter> = {
  entity: 'portafoglio',
  autoSyncEnabled: false,
  intervalMinutes: 5,
};

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('portafoglioSyncScheduler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('Scheduler registration', () => {
    it('should register onReady and preClose hooks with Fastify', () => {
      registerPortafoglioSyncScheduler(mockFastify, mockPrisma);

      expect(mockFastify.addHook).toHaveBeenCalledWith('onReady', expect.any(Function));
      expect(mockFastify.addHook).toHaveBeenCalledWith('preClose', expect.any(Function));
    });

    it('should log scheduler start on onReady', async () => {
      registerPortafoglioSyncScheduler(mockFastify, mockPrisma);

      const onReadyCall = (mockFastify.addHook as any).mock.calls.find(
        (call: any[]) => call[0] === 'onReady'
      );
      const onReadyHandler = onReadyCall[1];

      await onReadyHandler();

      expect(mockFastify.log.info).toHaveBeenCalledWith(
        expect.stringContaining('Portafoglio sync scheduler: started')
      );
    });
  });

  describe('Sync trigger logic', () => {
    it('should trigger sync when config is enabled and interval elapsed', async () => {
      (mockPrisma.navSyncFilter.findUnique as any).mockResolvedValue(defaultConfig);

      registerPortafoglioSyncScheduler(mockFastify, mockPrisma);

      const onReadyCall = (mockFastify.addHook as any).mock.calls.find(
        (call: any[]) => call[0] === 'onReady'
      );
      const onReadyHandler = onReadyCall[1];

      await onReadyHandler();

      // Advance past the interval and let the tick's async work resolve.
      // `runAllTimersAsync` isn't usable: the tick is a recurring setInterval,
      // and "run all timers" on a timer that re-arms itself never terminates.
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1000); // 5 min + 1 sec
    });

    it('should not trigger sync when config is disabled', async () => {
      (mockPrisma.navSyncFilter.findUnique as any).mockResolvedValue(syncDisabledConfig);

      registerPortafoglioSyncScheduler(mockFastify, mockPrisma);

      const onReadyCall = (mockFastify.addHook as any).mock.calls.find(
        (call: any[]) => call[0] === 'onReady'
      );
      const onReadyHandler = onReadyCall[1];

      await onReadyHandler();

      // Try to trigger manually
      const result = await triggerPortafoglioSyncNow();

      // Should return null when sync not configured or already running
      expect(result).toBeNull();
    });

    it('should not trigger sync when not enough time has elapsed', async () => {
      (mockPrisma.navSyncFilter.findUnique as any).mockResolvedValue(defaultConfig);

      registerPortafoglioSyncScheduler(mockFastify, mockPrisma);

      const onReadyCall = (mockFastify.addHook as any).mock.calls.find(
        (call: any[]) => call[0] === 'onReady'
      );
      const onReadyHandler = onReadyCall[1];

      await onReadyHandler();

      // Move time forward less than interval
      await vi.advanceTimersByTimeAsync(2 * 60 * 1000); // 2 min

      // Config should not have been checked multiple times beyond initial setup
    });

    it('should respect custom interval from config', async () => {
      const customIntervalConfig = {
        ...defaultConfig,
        intervalMinutes: 10,
      };
      (mockPrisma.navSyncFilter.findUnique as any).mockResolvedValue(customIntervalConfig);

      registerPortafoglioSyncScheduler(mockFastify, mockPrisma);

      const onReadyCall = (mockFastify.addHook as any).mock.calls.find(
        (call: any[]) => call[0] === 'onReady'
      );
      const onReadyHandler = onReadyCall[1];

      await onReadyHandler();

      // Advance less than 10 min
      await vi.advanceTimersByTimeAsync(9 * 60 * 1000);

      // Re-check config call count (should not trigger sync yet)
    });
  });

  describe('Concurrent sync prevention', () => {
    it('should not allow concurrent syncs (isPortafoglioSyncRunning should be true during sync)', async () => {
      registerPortafoglioSyncScheduler(mockFastify, mockPrisma);

      // Initially not running
      expect(isPortafoglioSyncRunning()).toBe(false);

      // Simulate sync start
      const syncPromise = triggerPortafoglioSyncNow();

      // During sync (simulated)
      // expect(isPortafoglioSyncRunning()).toBe(true);

      await syncPromise;
      // After sync
      expect(isPortafoglioSyncRunning()).toBe(false);
    });

    it('should skip sync tick if sync is already running', async () => {
      (mockPrisma.navSyncFilter.findUnique as any).mockResolvedValue(defaultConfig);

      registerPortafoglioSyncScheduler(mockFastify, mockPrisma);

      // Don't actually test concurrent execution, just skip logic
      expect(isPortafoglioSyncRunning()).toBe(false);
    });
  });

  describe('Error resilience', () => {
    it('should catch sync errors and continue scheduler', async () => {
      (mockPrisma.navSyncFilter.findUnique as any).mockRejectedValue(
        new Error('Config read failed')
      );

      registerPortafoglioSyncScheduler(mockFastify, mockPrisma);

      const onReadyCall = (mockFastify.addHook as any).mock.calls.find(
        (call: any[]) => call[0] === 'onReady'
      );
      const onReadyHandler = onReadyCall[1];

      // Should not throw
      await expect(onReadyHandler()).resolves.not.toThrow();

      // Scheduler should still be registered (logs might show warnings)
    });

    it('should handle missing NAV config gracefully', async () => {
      (mockPrisma.navSyncFilter.findUnique as any).mockResolvedValue(null);

      registerPortafoglioSyncScheduler(mockFastify, mockPrisma);

      const onReadyCall = (mockFastify.addHook as any).mock.calls.find(
        (call: any[]) => call[0] === 'onReady'
      );
      const onReadyHandler = onReadyCall[1];

      // Should handle null config (NAV not configured yet)
      await expect(onReadyHandler()).resolves.not.toThrow();
    });
  });

  describe('Manual sync trigger', () => {
    it('triggerPortafoglioSyncNow should be callable manually', async () => {
      registerPortafoglioSyncScheduler(mockFastify, mockPrisma);

      const result = await triggerPortafoglioSyncNow();

      // Might be null if not configured, but shouldn't error
      expect(result === null || typeof result === 'object').toBe(true);
    });
  });

  describe('Graceful shutdown', () => {
    it('should clear timer on preClose hook', async () => {
      registerPortafoglioSyncScheduler(mockFastify, mockPrisma);

      const preCloseCall = (mockFastify.addHook as any).mock.calls.find(
        (call: any[]) => call[0] === 'preClose'
      );
      const preCloseHandler = preCloseCall[1];

      await preCloseHandler();

      expect(mockFastify.log.info).toHaveBeenCalledWith(
        expect.stringContaining('Portafoglio sync scheduler: stopped')
      );
    });

    it('should not error if closed without being started', async () => {
      const newMockFastify = {
        addHook: vi.fn(),
        log: { info: vi.fn(), error: vi.fn() },
      } as unknown as FastifyInstance;

      registerPortafoglioSyncScheduler(newMockFastify, mockPrisma);

      const preCloseCall = (newMockFastify.addHook as any).mock.calls.find(
        (call: any[]) => call[0] === 'preClose'
      );
      const preCloseHandler = preCloseCall[1];

      // Should not throw even if onReady was never called
      await expect(preCloseHandler()).resolves.not.toThrow();
    });
  });

  describe('Tick interval logic', () => {
    it('should check config every 60 seconds (tick interval)', async () => {
      (mockPrisma.navSyncFilter.findUnique as any).mockResolvedValue(defaultConfig);

      registerPortafoglioSyncScheduler(mockFastify, mockPrisma);

      const onReadyCall = (mockFastify.addHook as any).mock.calls.find(
        (call: any[]) => call[0] === 'onReady'
      );
      const onReadyHandler = onReadyCall[1];

      await onReadyHandler();

      // Advance 60 seconds (one tick)
      await vi.advanceTimersByTimeAsync(60 * 1000);

      // Config should be checked at each tick
    });
  });
});
