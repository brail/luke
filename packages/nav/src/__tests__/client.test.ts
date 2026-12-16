import { beforeEach, describe, expect, it, vi } from 'vitest';

import { closePool, getPool, navConnectionChanged, testNavConnection } from '../client.js';

import type { NavDbConfig } from '../config.js';

// A pool per `new ConnectionPool(…)`, recording the options it was built with and whether it closed.
const pools = vi.hoisted(() => [] as { options: Record<string, unknown>; close: ReturnType<typeof vi.fn> }[]);

vi.mock('mssql', () => ({
  default: {
    ConnectionPool: class {
      connected = true;
      close = vi.fn(async () => {});
      constructor(readonly options: Record<string, unknown>) {
        pools.push(this);
      }
      async connect() {
        return this;
      }
    },
  },
}));

const config: NavDbConfig = {
  host: 'nav.local',
  port: 1433,
  database: 'NAVDB',
  user: 'reader',
  password: 'secret',
  company: 'ACME',
  readOnly: true,
};

describe('getPool', () => {
  beforeEach(async () => {
    await closePool();
    pools.length = 0;
  });

  it('keeps the pool while the connection settings stay the same', async () => {
    const first = await getPool(config);
    expect(await getPool({ ...config, company: 'OTHER' })).toBe(first);
    expect(pools).toHaveLength(1);
  });

  it('reconnects with the new ApplicationIntent when readOnly changes', async () => {
    await getPool(config);
    await getPool({ ...config, readOnly: false });

    expect(pools).toHaveLength(2);
    expect(pools[0]!.close).toHaveBeenCalled();
    expect(pools[1]!.options).toMatchObject({ options: expect.objectContaining({ readOnlyIntent: false }) });
  });
});

describe('the connection settings', () => {
  beforeEach(async () => {
    await closePool();
    pools.length = 0;
  });

  it('ask for an encrypted connection, for the sync pool and the connection test alike', async () => {
    await getPool(config);
    await testNavConnection(config);

    expect(pools).toHaveLength(2);
    for (const pool of pools) expect(pool.options).toMatchObject({ options: expect.objectContaining({ encrypt: true }) });
  });
});

describe('navConnectionChanged', () => {
  it('is changed without a readable previous configuration', () => {
    expect(navConnectionChanged(null, config)).toBe(true);
  });

  it.each(['host', 'database', 'user', 'password'] as const)('is changed when %s changes', field => {
    expect(navConnectionChanged(config, { ...config, [field]: 'other' })).toBe(true);
  });

  it('is changed when the port or the ApplicationIntent changes', () => {
    expect(navConnectionChanged(config, { ...config, port: 1434 })).toBe(true);
    expect(navConnectionChanged(config, { ...config, readOnly: false })).toBe(true);
  });

  it('is not changed by the company alone', () => {
    expect(navConnectionChanged(config, { ...config, company: 'OTHER' })).toBe(false);
  });
});
