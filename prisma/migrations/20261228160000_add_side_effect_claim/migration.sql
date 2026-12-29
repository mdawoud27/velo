-- CreateTable
CREATE TABLE "SideEffectClaim" (
    "key" TEXT NOT NULL,
    "result" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SideEffectClaim_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE INDEX "SideEffectClaim_createdAt_idx" ON "SideEffectClaim"("createdAt");
