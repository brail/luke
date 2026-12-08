/**
 * The "next sync" label of a NAV replica card: the API's `nextSyncAt`, formatted; nothing without one.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { nextSyncLabel } from '../navSyncStatus';

const NOW = new Date('2026-10-16T12:00:00Z');
const fmt: Parameters<typeof nextSyncLabel>[1] = {
  relative: (value, options) => `${options?.ahead ? 'in' : 'ago'} ${new Date(value).toISOString()}`,
};

describe('nextSyncLabel', () => {
  beforeEach(() => vi.useFakeTimers({ now: NOW }));
  afterEach(() => vi.useRealTimers());

  it('has no next sync without a date: no schedule, automatic sync off, or no run yet', () => {
    expect(nextSyncLabel({ nextSyncAt: null }, fmt)).toBeNull();
    expect(nextSyncLabel(undefined, fmt)).toBeNull();
  });

  it('dates the next sync ahead', () => {
    expect(nextSyncLabel({ nextSyncAt: '2026-10-16T13:00:00Z' }, fmt)).toBe('in 2026-10-16T13:00:00.000Z');
  });

  it('is imminent once the next sync is due within a minute', () => {
    expect(nextSyncLabel({ nextSyncAt: '2026-10-16T12:00:30Z' }, fmt)).toBe('imminente');
  });
});
