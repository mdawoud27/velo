-- Query indexes justified by the measurements in docs/query-plans.md.
-- Applied on a populated table this builds an index while holding a write lock;
-- on a production-sized ActivityLog run the two CREATE INDEX statements with
-- CONCURRENTLY outside a migration transaction instead.

-- DropIndex
DROP INDEX "ActivityLog_projectId_idx";

-- DropIndex
DROP INDEX "Task_projectId_idx";

-- CreateIndex
CREATE INDEX "ActivityLog_orgId_createdAt_idx" ON "ActivityLog"("orgId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "ActivityLog_orgId_projectId_createdAt_idx" ON "ActivityLog"("orgId", "projectId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "Task_projectId_status_deletedAt_createdAt_idx" ON "Task"("projectId", "status", "deletedAt", "createdAt" DESC);
