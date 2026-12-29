-- AlterTable
-- Whose request a claim belongs to, recorded when the claim is taken. Queue retention
-- drops the job that carries the same identity, so a status poll after that point can
-- only be authorized from the claim row. Both columns are nullable: rows taken before
-- this migration belong to no request the endpoint can prove, and a claim that has no
-- identity is reported as missing rather than answered.
ALTER TABLE "SideEffectClaim"
    ADD COLUMN "projectId" TEXT,
    ADD COLUMN "requesterId" TEXT;
