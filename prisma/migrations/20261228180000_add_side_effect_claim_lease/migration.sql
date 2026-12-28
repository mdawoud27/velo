-- CreateEnum
CREATE TYPE "SideEffectClaimState" AS ENUM ('PENDING', 'DONE', 'RELEASED');

-- AlterTable
ALTER TABLE "SideEffectClaim"
    ADD COLUMN "state" "SideEffectClaimState" NOT NULL DEFAULT 'PENDING',
    ADD COLUMN "lockedUntil" TIMESTAMP(3);

-- Rows written by the previous version were inserted before their effect ran and were
-- deleted only when the effect could not have landed, so an existing row means the
-- effect ran or may have run. Keep that meaning instead of letting the new lease make
-- those rows claimable again.
UPDATE "SideEffectClaim" SET "state" = 'DONE';

-- CreateIndex
CREATE INDEX "SideEffectClaim_state_lockedUntil_idx" ON "SideEffectClaim"("state", "lockedUntil");
