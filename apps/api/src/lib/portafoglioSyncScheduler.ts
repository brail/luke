/** The order-portfolio replica's scheduler: see `replicaSyncScheduler.ts`. */

import { PORTAFOGLIO_STATE_TABLE, syncPortafoglioNow, type PortafoglioSyncResult } from '@luke/nav';

import { createReplicaSyncScheduler } from './replicaSyncScheduler';

export const {
  register: registerPortafoglioSyncScheduler,
  triggerNow: triggerPortafoglioSyncNow,
  isRunning: isPortafoglioSyncRunning,
} = createReplicaSyncScheduler<PortafoglioSyncResult>({
  entity: 'portafoglio',
  logName: 'Portafoglio',
  noticeName: 'Portafoglio',
  stateTable: PORTAFOGLIO_STATE_TABLE,
  sync: (pool, company, prisma, log) => syncPortafoglioNow(pool, company, prisma, log),
  failedResult: outcome => ({ stats: [], seasonCodes: [], ...outcome }),
});
