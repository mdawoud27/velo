-- CreateEnum
-- Why an eviction is still queued: waiting for a relay pass, owned by one relay that
-- is enqueueing it, or accepted by the queue.
CREATE TYPE "EvictionOutboxStatus" AS ENUM ('PENDING', 'CLAIMED', 'SENT');

-- CreateTable
-- Durable eviction intent, written in the same transaction as the membership delete.
CREATE TABLE "EvictionOutbox" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "EvictionOutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "claimedAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EvictionOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EvictionOutbox_status_createdAt_idx" ON "EvictionOutbox"("status", "createdAt");

-- CreateIndex
CREATE INDEX "EvictionOutbox_status_claimedAt_idx" ON "EvictionOutbox"("status", "claimedAt");
