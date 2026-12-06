/**
 * The "next sync" label of a NAV replica card: only with an automatic schedule, nothing before the first sync.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { nextSyncLabel } from '../navSyncStatus';

const NOW = new Date('2026-10-16T12:00:00Z');
const fmt: Parameters<typeof nextSyncLabel>[2] = {
  relative: (value, options) => `${options?.ahead ? 'in' : 'ago'} ${new Date(value).toISOString()}`,
};
const tables = [{ tableName: 'nav_pf_sales_header', lastSyncedAt: '2026-10-16T11:00:00Z' }];
const withSchedule = (schedule: { autoSyncEnabled: boolean; intervalMinutes: number } | null) => ({ tables, schedule });

describe('nextSyncLabel', () => {
  beforeEach(() => vi.useFakeTimers({ now: NOW }));
  afterEach(() => vi.useRealTimers());

  it('has no next sync without a schedule', () => {
    expect(nextSyncLabel(withSchedule(null), 'nav_pf_sales_header', fmt)).toBeNull();
  });

  it('has no next sync when the automatic sync is off', () => {
    expect(nextSyncLabel(withSchedule({ autoSyncEnabled: false, intervalMinutes: 30 }), 'nav_pf_sales_header', fmt)).toBeNull();
  });

  it('dates the next sync one interval after the last one', () => {
    const state = withSchedule({ autoSyncEnabled: true, intervalMinutes: 120 });
    expect(nextSyncLabel(state, 'nav_pf_sales_header', fmt)).toBe('in 2026-10-16T13:00:00.000Z');
  });

  it('is imminent once the next sync is due within a minute', () => {
    const state = withSchedule({ autoSyncEnabled: true, intervalMinutes: 60 });
    expect(nextSyncLabel(state, 'nav_pf_sales_header', fmt)).toBe('imminente');
  });

  it('shows nothing before the first sync', () => {
    const schedule = { autoSyncEnabled: true, intervalMinutes: 120 };
    expect(nextSyncLabel({ tables: [], schedule }, 'nav_pf_sales_header', fmt)).toBeNull();
  });
});
