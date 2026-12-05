-- #107 (N2c): the replica sync state records the season scope of each watermark and the seasons of
-- the last completed portfolio run.
-- AlterTable
ALTER TABLE "nav_pf_sync_state" ADD COLUMN     "completedScope" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "scope" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- One full re-read of every incremental NAV replica (nav_pf_*, nav_kimo_*): runs before the rowversion
-- window (#107) could skip rows a NAV transaction committed below the watermark, and a season that became
-- active later kept its orders below it. Upserts only, so no replicated row is removed while the tables
-- are read again. Full-refresh tables are already at 0.
--
-- Safe to run twice: a second run only causes one more full re-read.
UPDATE "nav_pf_sync_state" SET "lastRowversion" = 0;
