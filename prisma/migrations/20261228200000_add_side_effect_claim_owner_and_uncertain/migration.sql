-- AlterEnum
-- An attempt that failed after the effect may have reached the provider records
-- UNCERTAIN instead of DONE: the effect must not be repeated, and the job must not be
-- reported as completed with no result. Existing rows keep their meaning, so no row
-- is rewritten here.
ALTER TYPE "SideEffectClaimState" ADD VALUE 'UNCERTAIN';

-- AlterTable
-- Identifies the worker holding the current lease, so a stalled worker resuming after
-- a takeover cannot complete or release another worker's row.
ALTER TABLE "SideEffectClaim"
    ADD COLUMN "ownerToken" TEXT;
