/** The KIMO-FASHION replica's scheduler: see `replicaSyncScheduler.ts`. */

import { KIMO_STATE_TABLE, syncKimoNow, type KimoSyncResult } from '@luke/nav';

import { createReplicaSyncScheduler } from './replicaSyncScheduler';

export const {
  register: registerKimoSyncScheduler,
  triggerNow: triggerKimoSyncNow,
  isRunning: isKimoSyncRunning,
} = createReplicaSyncScheduler<KimoSyncResult>({
  entity: 'kimo',
  logName: 'Kimo',
  noticeName: 'KIMO',
  stateTable: KIMO_STATE_TABLE,
  sync: (pool, company, prisma, log) => syncKimoNow(pool, company, prisma, log),
  failedResult: outcome => ({ stats: [], ...outcome }),
});
