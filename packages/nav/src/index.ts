export { getNavDbConfig, NavConfigIncompleteError, sanitizeCompany } from './config.js';
export type { NavValidatedKey } from './config.js';
export type { NavDbConfig, GetConfigFn } from './config.js';

export { getPool, closePool, navConnectionChanged, testNavConnection } from './client.js';
export type { NavConnectionStep } from './client.js';

export { runNavSync } from './sync/index.js';
export type { NavSyncReport } from './sync/index.js';

export { createSyncRequest, navDateOrNull } from './sync/utils.js';

export { syncVendors } from './sync/vendors.js';
export { syncBrands } from './sync/brands.js';
export { syncSeasons } from './sync/seasons.js';
export type { SyncResult } from './sync/vendors.js';

export { queryPortafoglioOrdini } from './statistics/portafoglio.js';
export type { PortafoglioParams, PortafoglioRow } from './statistics/portafoglio.js';

export { queryPortafoglioFromPg, queryPortafoglioSalespersonCodes } from './queries/portafoglioPg.js';
export { queryKimoFromPg, queryKimoSalespersonCodes } from './queries/kimoPg.js';
export type { KimoParams, KimoRow } from './queries/kimoPg.js';

export { PORTAFOGLIO_STATE_TABLE, syncPortafoglioNow } from './sync/portafoglio.js';
export type { PortafoglioPruneCounts, PortafoglioPruneMode, PortafoglioSyncResult } from './sync/portafoglio.js';

export { syncKimoNow } from './sync/kimo.js';
export type { KimoSyncResult } from './sync/kimo.js';

export type { TableSyncStats } from './sync/pgUpsert.js';
