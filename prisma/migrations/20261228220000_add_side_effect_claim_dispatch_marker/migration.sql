-- AlterTable
-- Marks a claim whose provider call is about to be made, written in its own update
-- before the call. An expired claim that carries it is never taken over: the call may
-- have reached the provider, and once it is in flight the system cannot know whether
-- it landed, so the row is moved to UNCERTAIN instead of repeating the effect.
ALTER TABLE "SideEffectClaim"
    ADD COLUMN "dispatchedAt" TIMESTAMP(3);
