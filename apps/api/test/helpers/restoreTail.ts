/** What a mocked `applyStagedRestore` answers in router specs: nothing differing, nothing to report. */

import type { RestoreTailResult } from '../../src/lib/backup/restorePipeline';

export const RESTORE_TAIL: RestoreTailResult = { mergedRows: null, backupRecords: 0, storageKeysDiffering: [] };
