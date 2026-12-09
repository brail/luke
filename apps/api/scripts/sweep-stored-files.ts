/**
 * sweep-stored-files.ts
 *
 * Lists, in every image bucket, the stored files no record names any more and older than the grace
 * period (24 h by default), and with `--apply` deletes them with their derivatives and `FileObject`
 * rows. See `src/services/storageSweep.service.ts` for what counts as used and which buckets are
 * left out. Run it on the RC and after each upgrade, report first.
 *
 * Report by default: writes nothing. With `--apply` each deleted recorded file gets its
 * `FILE_DELETED` audit row, and the run one `STORAGE_ORPHAN_SWEEP` row with this run's id.
 *
 * Exits 0 only when no orphan is left: none found, or every one deleted.
 *
 * Usage:
 *   In production, inside the API container (the image ships `dist-scripts`, the working directory
 *   is `/app/apps/api` and `DATABASE_URL` is already set; the database publishes no port):
 *     node dist-scripts/scripts/sweep-stored-files.js [--apply] [--grace-hours N]
 *   Against a local or tunnelled database, with DATABASE_URL in apps/api/.env:
 *     pnpm --filter @luke/api db:sweep-stored-files [--apply] [--grace-hours N]
 */

import { randomUUID } from 'crypto';
import { parseArgs } from 'util';

import { rootLogger } from '../src/lib/logger.js';
import { sweepStorage } from '../src/services/storageSweep.service.js';

import { createScriptPrismaClient } from './lib/prisma.js';
import { describeTarget } from './lib/target.js';

const SAMPLE = 20;

async function main() {
  const { apply, 'grace-hours': graceText } = parseArgs({
    options: { apply: { type: 'boolean', default: false }, 'grace-hours': { type: 'string', default: '24' } },
  }).values;
  const graceHours = Number(graceText);
  if (!Number.isInteger(graceHours) || graceHours < 1) throw new Error(`--grace-hours must be a whole number of hours, at least 1: ${graceText}`);

  const prisma = createScriptPrismaClient();
  try {
    console.log(`Target database: ${describeTarget(process.env.DATABASE_URL)}`);
    const runId = randomUUID();
    const buckets = await sweepStorage(prisma, rootLogger.child({ module: 'storage-sweep' }), { apply, graceHours, runId });
    console.log(`Run ${runId} — ${apply ? 'APPLY' : 'report, nothing written'}; files older than ${graceHours} h`);

    let left = 0;
    for (const b of buckets) {
      const bytes = b.orphans.reduce((n, o) => n + (o.size ?? 0), 0);
      console.log(`${b.bucket}: ${b.listed} stored, ${b.orphans.length} named by no record (${bytes} bytes)` +
        (apply ? `, ${b.deleted} deleted, ${b.failed} failed` : ''));
      for (const o of b.orphans.slice(0, SAMPLE)) {
        console.log(`  - ${o.key}${o.size === null ? ' (record only, no object)' : ''}${o.record ? '' : ' (object only, no record)'}`);
      }
      if (b.orphans.length > SAMPLE) console.log(`  … and ${b.orphans.length - SAMPLE} more`);
      left += apply ? b.failed : b.orphans.length;
    }
    process.exitCode = left > 0 ? 1 : 0;
  } finally {
    await prisma.$disconnect();
  }
}

main().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
