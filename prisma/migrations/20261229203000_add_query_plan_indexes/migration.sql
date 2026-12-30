-- Query indexes justified by the measurements in docs/query-plans.md.
--
-- The replacements are created before the indexes they supersede are dropped, so a
-- failed build leaves the old index in place instead of leaving the table with none.
-- Prisma runs this migration inside a transaction, which rules out CREATE INDEX
-- CONCURRENTLY: it fails with "cannot run inside a transaction block". The plain
-- statements below take a SHARE lock and block writes for the length of each build,
-- so docs/query-plans.md gives the concurrent procedure to use instead when the
-- table is already populated in production.

-- CreateIndex
CREATE INDEX "ActivityLog_orgId_createdAt_idx" ON "ActivityLog"("orgId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "ActivityLog_orgId_projectId_createdAt_idx" ON "ActivityLog"("orgId", "projectId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "Task_projectId_status_deletedAt_createdAt_idx" ON "Task"("projectId", "status", "deletedAt", "createdAt" DESC);

-- DropIndex
DROP INDEX "ActivityLog_projectId_idx";

-- DropIndex
DROP INDEX "Task_projectId_idx";
