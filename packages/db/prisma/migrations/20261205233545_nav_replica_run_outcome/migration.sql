-- #319 (N4): the replica sync state records when the last run completed and when the last run failed,
-- on the two sales-header rows. Nullable, no backfill: a row synced before this migration has no completion
-- date until its next completed run.
-- AlterTable
ALTER TABLE "nav_pf_sync_state" ADD COLUMN     "completedAt" TIMESTAMP(3),
ADD COLUMN     "failedAt" TIMESTAMP(3);
