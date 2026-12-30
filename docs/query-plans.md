# Query plans and indexes

What the list endpoints actually ask PostgreSQL for, what those queries cost at a known data volume, and the three indexes that measurement justified. Issue 327 asked for evidence before an index; everything added here has a plan behind it, and everything measured without a material gain was left out.

## Measurement setup

| Item         | Value                                                                                                 |
| ------------ | ----------------------------------------------------------------------------------------------------- |
| Server       | PostgreSQL 19.0, local, unprivileged, default settings, nothing else running                          |
| Client       | Prisma 7.10.1 with `@prisma/adapter-pg`, the same client the app uses                                  |
| Method       | `EXPLAIN (ANALYZE, BUFFERS)` on the SQL Prisma logged, lowest of three runs                            |
| Latency      | Execution time from the plan; client latency (round trip included) recorded separately                 |
| Reproducible | Yes. Appendix A rebuilds the dataset, Appendix B holds the exact SQL and the captured plans             |

The dataset is not the one the load baseline uses: [`load-baseline.md`](./load-baseline.md) seeds 40 projects and 20,000 tasks, far too small to choose a plan at the volume below. The two datasets are separate on purpose, and no figure is comparable across the two pages. This one is the generator in Appendix A, built to give one tenant a realistic amount of history and two more tenants as cross-tenant noise:

| Table        | Rows    | Notes                                                     |
| ------------ | ------- | --------------------------------------------------------- |
| User         | 200     |                                                           |
| Organization | 3       | org 1 holds 94% of the activity rows and 98% of the tasks |
| Team         | 9       | 5 in org 1                                                |
| Project      | 240     | 200 in org 1, 40 per team; 14 archived, 4 soft-deleted    |
| Task         | 204,000 | 1,000 per project in org 1; 10% soft-deleted              |
| Comment      | 200,000 | 2 per even-numbered task                                  |
| ActivityLog  | 320,000 | 300,000 for org 1, spread over 180 days                   |
| Size         | 259 MB  |                                                           |

A scale probe grows `ActivityLog` to 3,020,000 rows for the same tenant, to check whether a cost grows with history. Its generator is Appendix A.2.

## The query shapes that matter

| Shape                | Predicate and order                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Project list         | `teamId = ? AND deletedAt IS NULL [AND status = ?]` order `createdAt DESC`, paged                                               |
| Board                | `projectId = ? AND deletedAt IS NULL` order `createdAt ASC`, **not** paged                                                      |
| Task list            | `projectId = ? AND deletedAt IS NULL` + any of status, priority, assignee, creator, tags, due window; order `createdAt DESC`, paged |
| Comment list         | `taskId = ? AND deletedAt IS NULL` order `createdAt ASC`, paged                                                                 |
| Activity list        | `orgId = ?` + any of project, actor, entity type, action; order `createdAt DESC`, paged                                         |
| Project summary      | `groupBy status` and an overdue `count` over `projectId`                                                                        |
| Admin platform stats | `count(*)` over an `ActivityLog` time window with no tenant filter                                                              |

Each list runs two statements: the page, and a `count(*)` with the same predicate for `meta.total`.

## Results

Tenant of 200,000 tasks and 300,000 activity rows (320,000 in the table). "Before" is `f4f3194`.

| Query                                           | Before  | After  | Rows read before → after   |
| ----------------------------------------------- | ------- | ------ | -------------------------- |
| Activity list, org-wide, page 1                 | 101.25 ms | 0.06 ms | 320,000 → 20            |
| Activity list, org-wide, `count(*)`             | 86.27 ms  | 82.63 ms | 320,000 → 320,000      |
| Activity list, project-scoped, page 1           | 5.44 ms   | 0.12 ms | 1,500 → 20              |
| Activity list, project-scoped, `count(*)`       | 5.52 ms   | 3.02 ms | 1,500 → 1,500 (index-only) |
| Task list, `status = TODO`, page 1              | 2.88 ms   | 0.43 ms | 85,000 → 300            |
| Task list, `status = TODO`, `count(*)`          | 2.70 ms   | 0.12 ms | 85,000 → 300 (index-only) |
| Project summary, `groupBy status`               | 0.54 ms   | 0.24 ms | 1,000 → 900 (index-only) |
| Admin platform stats, 7-day activity `count(*)` | 113.74 ms | 5.96 ms | 320,000 → 31,630        |

"Rows read" is the `actual` figure from the plan: heap rows the scan visited, index entries it walked, or rows the count returned. Where a plan's row estimate differs from the actual, the actual is what is recorded here. Every row is measured with the predicate in Appendix B, against the dataset in Appendix A.

Unchanged, and why, further down: project list (0.12 ms), board (1.00 ms), comment list (0.07 ms), assignee-filtered task list (0.27 ms), overdue count (2.75 ms), tag filters (0.60 ms).

Same queries with the activity table at 3,020,000 rows:

| Query                                 | Before   | After    |
| ------------------------------------- | -------- | -------- |
| Activity list, org-wide, page 1       | 822.17 ms | 0.06 ms |
| Activity list, org-wide, `count(*)`   | 673.57 ms | 712.05 ms |
| Activity list, project-scoped, page 1 | 641.58 ms | 0.08 ms |
| Activity list, project-scoped, count  | 647.75 ms | 1.98 ms |

The page cost was linear in the tenant's history: 101.25 ms at 320,000 rows, 822.17 ms at 3,020,000. After the index it is a fixed 20-row lookup at both sizes. The `count(*)` did not move, because it has to visit every row the predicate matches; see [What is not measured](#what-is-not-measured).

## Indexes added

```prisma
// ActivityLog
@@index([orgId, createdAt(sort: Desc)])
@@index([orgId, projectId, createdAt(sort: Desc)])
// Task
@@index([projectId, status, deletedAt, createdAt(sort: Desc)])
```

- **`ActivityLog (orgId, createdAt DESC)`** turns the org-wide activity page from a parallel sequential scan plus a top-N sort into a 20-row index scan. It is also what makes the admin 7-day `count(*)` nineteen times cheaper: with no tenant filter the planner can still scan this narrower index instead of the heap.
- **`ActivityLog (orgId, projectId, createdAt DESC)`** does the same for the project-scoped list, and covers the project filter on its own, so the single-column `ActivityLog_projectId_idx` is no longer needed.
- **`Task (projectId, status, deletedAt, createdAt DESC)`** serves the filtered task list: equality on project and status, the soft-delete filter, and the page order in one index. Before it, the plan intersected the project index with the global `Task_status_idx` and read 84,000 status entries to find 300 candidate rows. It also serves every query that filters on `projectId` alone, which is why `Task_projectId_idx` is no longer needed, and it makes the summary `groupBy status` an index-only scan.

## Indexes dropped

| Index                       | Why it is redundant                                                                                                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Task_projectId_idx`        | Prefix of `Task (projectId, status, deletedAt, createdAt)`. Board, summary, comment lookup and tag filters keep their plans and latency with it gone (1.00 ms, 0.24 ms, 0.07 ms, 0.60 ms). |
| `ActivityLog_projectId_idx` | Every activity query passes `orgId` as well, and `(orgId, projectId, createdAt)` covers the same filter. With it gone the project-scoped list is faster than before, not slower.           |

## Measured and not added

Each candidate was measured on top of the indexes above, against the same dataset.

| Candidate                                     | Measurement                                                              | Verdict                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `Task (projectId, deletedAt, createdAt DESC)` | 0.42 ms page and 0.10 ms count, against 0.43 ms and 0.12 ms without it    | No gain without `status`; the planner still sorts.                               |
| `Task USING GIN (tags)`                       | 3.96 ms and 4.84 ms on `tags &&` and `tags @>`, against 0.58 ms and 0.59 ms | Not chosen by the planner at this volume and measurably slower.                 |
| `Comment (taskId, deletedAt, createdAt)`      | 0.50 ms page, 0.08 ms and 0.06 ms count, against 0.50 ms, 0.06 ms, 0.06 ms | Tasks carry 2 comments each; `Comment_taskId_idx` is enough.                    |
| `Project (teamId, deletedAt, createdAt DESC)` | 0.16 ms page and 0.09 ms count, against 0.11 ms and 0.07 ms              | 240 projects; the planner reads the whole table and sorts 40 rows.               |

A standalone `ActivityLog (createdAt)` was also considered for the admin count and left out: the `(orgId, createdAt)` index already gives the planner a path that took that query from 113.74 ms to 5.96 ms, so a second index would add write cost for nothing.

## Migration impact

`ActivityLog` takes a row for most task and membership events, so an index there is a write-path cost, not just disk.

| Index                                           | Size at 3.02M activity rows | Build time |
| ----------------------------------------------- | --------------------------- | ---------- |
| `ActivityLog_orgId_createdAt_idx`               | 195 MB                      | 3.7 s      |
| `ActivityLog_orgId_projectId_createdAt_idx`     | 329 MB                      | 9.1 s      |
| `Task_projectId_status_deletedAt_createdAt_idx` | 17 MB at 204,000 tasks      | 0.4 s      |

Net write cost: `ActivityLog` gains one index (two added, one dropped) and `Task` is unchanged (one added, one dropped).

The migration creates the three replacements before dropping the two they supersede, so a failed build leaves the old index in place instead of leaving the table without one. It cannot build them concurrently: Prisma runs the file in a transaction, and a `CREATE INDEX CONCURRENTLY` in it fails with `CREATE INDEX CONCURRENTLY cannot run inside a transaction block`. The plain statements take a SHARE lock, which blocks writes but not reads for the length of each build, and the two `DROP INDEX` statements take ACCESS EXCLUSIVE only at the end, so the read block is the drop plus the commit rather than the builds. With the drops first, as `prisma migrate diff` generates them, that ACCESS EXCLUSIVE window would have covered all three builds and blocked reads too.

### Rolling this out on a populated database

When `ActivityLog` already holds production data, build the indexes by hand so the deploy never blocks writes, then let the migration record itself as applied:

1. Run the three builds, one statement at a time, outside any transaction:

   ```sql
   CREATE INDEX CONCURRENTLY "ActivityLog_orgId_createdAt_idx" ON "ActivityLog"("orgId", "createdAt" DESC);
   CREATE INDEX CONCURRENTLY "ActivityLog_orgId_projectId_createdAt_idx" ON "ActivityLog"("orgId", "projectId", "createdAt" DESC);
   CREATE INDEX CONCURRENTLY "Task_projectId_status_deletedAt_createdAt_idx" ON "Task"("projectId", "status", "deletedAt", "createdAt" DESC);
   ```

2. Check that each build is valid. A failed build leaves the index behind with `indisvalid = false`, and it will not be used:

   ```sql
   SELECT indexrelid::regclass AS index, indisvalid
   FROM pg_index
   WHERE indexrelid IN (
     '"ActivityLog_orgId_createdAt_idx"'::regclass,
     '"ActivityLog_orgId_projectId_createdAt_idx"'::regclass,
     '"Task_projectId_status_deletedAt_createdAt_idx"'::regclass
   );
   ```

   Drop any index that shows `indisvalid = false` with `DROP INDEX CONCURRENTLY`, and build it again.

3. Drop the two superseded indexes:

   ```sql
   DROP INDEX CONCURRENTLY "ActivityLog_projectId_idx";
   DROP INDEX CONCURRENTLY "Task_projectId_idx";
   ```

4. Record the migration as applied, so `migrate deploy` does not run it again:

   ```bash
   npx prisma migrate resolve --applied 20261229203000_add_query_plan_indexes
   ```

5. Deploy. The container's `npx prisma migrate deploy` finds nothing pending.

Two failure modes to know about. A concurrent build that fails during step 1 leaves an invalid index; step 2 is what catches it, and nothing is recorded yet, so dropping it and rebuilding is the whole recovery. A migration that fails mid-file (the plain path) leaves the statements before it applied and the migration marked failed; check `_prisma_migrations`, fix the cause, and `prisma migrate resolve --applied` only once the database matches the list below.

After either path, the schema and the database must match. The check is that the diff is empty and the five indexes are the expected ones:

```bash
npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script
# -- This is an empty migration.
```

```sql
SELECT indexname FROM pg_indexes
WHERE schemaname = 'public'
  AND indexname IN (
    'ActivityLog_orgId_createdAt_idx',
    'ActivityLog_orgId_projectId_createdAt_idx',
    'Task_projectId_status_deletedAt_createdAt_idx',
    'ActivityLog_projectId_idx',
    'Task_projectId_idx'
  );
-- the three added, neither of the two dropped
```

## What is not measured

- **The total count.** `meta.total` still visits every row the predicate matches: 82.63 ms at 320,000 activity rows, 712.05 ms at 3,020,000. No index removes that, because the count has to see each row. The fix is a different count strategy (keyset paging, a capped count, or a maintained counter), which is a code change outside this issue.
- **Title search.** `title contains` is an unanchored `ILIKE`, which no b-tree index serves; it would need `pg_trgm`. Not measured, so no index was added.
- **Board ordering.** The board loads every task of a project and sorts them in memory (253 kB, 1.00 ms at 1,000 tasks). An index cannot remove that sort while the query has no `LIMIT`; a board with far more tasks is a design problem, not an index one.
- **Production distribution.** Every number here comes from the Appendix A dataset, where one tenant owns 94% of the activity rows. A tenant holding a small share of a large table will choose different plans; the ratios, not the absolute milliseconds, are what the decision rests on.
- **Server version.** Measurements are PostgreSQL 19.0, matching `docker-compose.yml`. CI's e2e job uses PostgreSQL 16, where plan choices can differ; `test/query-filters.e2e-spec.ts` asserts semantics, not plans, so this does not make it flaky.

## How to reproduce

```bash
# 1. the before state: every migration except the index one
createdb velo_plan
for m in prisma/migrations/*/migration.sql; do
  case "$m" in *20261229203000*) continue ;; esac
  psql -q -v ON_ERROR_STOP=1 -d velo_plan -f "$m"
done
psql -d velo_plan -f velo-plan-dataset.sql   # Appendix A, plus A.2 for the scale probe
psql -d velo_plan -c 'ANALYZE'

# 2. capture the before plans: run the statements in Appendix B

# 3. the after state
psql -d velo_plan -f prisma/migrations/20261229203000_add_query_plan_indexes/migration.sql
psql -d velo_plan -c 'ANALYZE'

# 4. capture the after plans: the same statements again
```

Appendix B shows the SQL Prisma logged with its parameters substituted as quoted literals, which PostgreSQL accepts where the column type is unambiguous. The ids in it are derived from the seed labels: org 1 is `md5('org1')::uuid`, team 1 `md5('team1')::uuid`, project 5 `md5('proj5')::uuid`, project 7 `md5('proj7')::uuid`, user 7 `md5('user7')::uuid`.

`test/query-filters.e2e-spec.ts` holds the filtering and ordering semantics these indexes serve, so a change to either side fails a test. It asserts semantics rather than plans: the test database is far too small for the planner to choose these indexes, so a plan assertion there would only test the test data.

## Appendix A: dataset generator

Deterministic ids (md5 of a label), so a rebuild produces the same rows. Timestamps are relative to `now()`.

```sql
SET synchronous_commit = off;

INSERT INTO "User"(id,email,name,"createdAt","updatedAt")
SELECT md5('user'||g)::uuid::text, 'u'||g||'@example.com', 'User '||g,
       now() - (g||' minutes')::interval, now()
FROM generate_series(1,200) g;

INSERT INTO "Organization"(id,name,plan,"createdAt","updatedAt")
SELECT md5('org'||g)::uuid::text, 'Org '||g, 'PRO', now() - interval '400 days', now()
FROM generate_series(1,3) g;

INSERT INTO "OrgMember"(id,"userId","orgId",role,"joinedAt")
SELECT md5('om'||g||'-'||o)::uuid::text, md5('user'||g)::uuid::text, md5('org'||o)::uuid::text,
       'MEMBER', now() - interval '300 days'
FROM generate_series(1,200) g, generate_series(1,3) o
ON CONFLICT DO NOTHING;

INSERT INTO "Team"(id,name,"orgId","createdAt","updatedAt")
SELECT md5('team'||g)::uuid::text, 'Team '||g,
       md5('org'||(CASE WHEN g<=5 THEN 1 WHEN g<=7 THEN 2 ELSE 3 END))::uuid::text,
       now() - interval '300 days', now()
FROM generate_series(1,9) g;

INSERT INTO "Project"(id,name,status,"teamId","createdAt","updatedAt","deletedAt")
SELECT md5('proj'||p)::uuid::text, 'Project '||p,
       CASE WHEN p % 17 = 0 THEN 'ARCHIVED'::"ProjectStatus" ELSE 'ACTIVE'::"ProjectStatus" END,
       md5('team'||(CASE WHEN p<=200 THEN ((p-1)/40)+1 WHEN p<=220 THEN 6 ELSE 8 END))::uuid::text,
       now() - ((300 - (p % 300))||' days')::interval, now(),
       CASE WHEN p % 50 = 0 THEN now() - interval '10 days' ELSE NULL END
FROM generate_series(1,240) p;

INSERT INTO "Task"(id,title,status,priority,tags,"projectId","creatorId","assigneeId",
                   "createdAt","updatedAt","deletedAt","dueDate")
SELECT md5('task'||p||'-'||t)::uuid::text,
       'Task '||t||' of project '||p,
       (CASE WHEN t%10<4 THEN 'TODO' WHEN t%10<6 THEN 'IN_PROGRESS' WHEN t%10<8 THEN 'IN_REVIEW' ELSE 'DONE' END)::"TaskStatus",
       (CASE WHEN t%10<5 THEN 'LOW' WHEN t%10<8 THEN 'MEDIUM' WHEN t%10<9 THEN 'HIGH' ELSE 'URGENT' END)::"Priority",
       CASE WHEN t%4=0 THEN ARRAY['backend','api'] ELSE ARRAY['ui'] END,
       md5('proj'||p)::uuid::text,
       md5('user'||(1 + (t % 200)))::uuid::text,
       CASE WHEN t%7=0 THEN NULL ELSE md5('user'||(1 + ((t*3) % 200)))::uuid::text END,
       now() - ((t)||' minutes')::interval - ((p%30)||' days')::interval,
       now(),
       CASE WHEN t%10=0 THEN now() - interval '2 days' ELSE NULL END,
       CASE WHEN t%3=0 THEN NULL ELSE now() + ((t%60)-30||' days')::interval END
FROM generate_series(1,200) p, generate_series(1,1000) t
UNION ALL
SELECT md5('task'||p||'-'||t)::uuid::text, 'Task '||t||' of project '||p,
       'TODO'::"TaskStatus", 'MEDIUM'::"Priority", ARRAY['ui'],
       md5('proj'||p)::uuid::text, md5('user'||(1+(t%200)))::uuid::text, NULL,
       now() - ((t)||' minutes')::interval, now(), NULL, NULL
FROM generate_series(201,240) p, generate_series(1,100) t;

INSERT INTO "Comment"(id,body,"taskId","authorId","createdAt","updatedAt","deletedAt")
SELECT md5('cmt'||p||'-'||t||'-'||c)::uuid::text, 'Comment '||c, md5('task'||p||'-'||t)::uuid::text,
       md5('user'||(1+((t+c)%200)))::uuid::text,
       now() - ((t*2+c)||' minutes')::interval, now(),
       CASE WHEN c=2 AND t%10=0 THEN now() - interval '1 day' ELSE NULL END
FROM generate_series(1,200) p, generate_series(1,1000) t, generate_series(1,2) c
WHERE t%2=0;

INSERT INTO "ActivityLog"(id,action,"entityType","entityId","actorId",metadata,"projectId","orgId","createdAt")
SELECT md5('act'||g)::uuid::text,
       (ARRAY['task.created','task.status.changed','task.comment.added','project.updated'])[1+(g%4)],
       'Task', md5('task'||(1+(g%200))||'-'||(1+(g%1000)))::uuid::text,
       md5('user'||(1+(g%200)))::uuid::text, '{}'::jsonb,
       md5('proj'||(1+(g%200)))::uuid::text, md5('org1')::uuid::text,
       now() - ((g*52)||' seconds')::interval
FROM generate_series(1,300000) g;

INSERT INTO "ActivityLog"(id,action,"entityType","entityId","actorId",metadata,"projectId","orgId","createdAt")
SELECT md5('actb'||o||'-'||g)::uuid::text, 'task.created', 'Task',
       md5('task'||(200+o*10+(g%10))||'-'||(1+(g%100)))::uuid::text,
       md5('user'||(1+(g%200)))::uuid::text, '{}'::jsonb,
       md5('proj'||(200+o*10+(g%10)))::uuid::text, md5('org'||(o+1))::uuid::text,
       now() - ((g*52)||' seconds')::interval
FROM generate_series(1,2) o, generate_series(1,10000) g;

ANALYZE;
```

### Appendix A.2: the scale probe

Applied on top of Appendix A, this gives org 1 three million activity rows over the same 180 days.

```sql
INSERT INTO "ActivityLog"(id,action,"entityType","entityId","actorId",metadata,"projectId","orgId","createdAt")
SELECT md5('actx'||g)::uuid::text, 'task.status.changed', 'Task',
       md5('task'||(1+(g%200))||'-'||(1+(g%1000)))::uuid::text,
       md5('user'||(1+(g%200)))::uuid::text, '{}'::jsonb,
       md5('proj'||(1+(g%200)))::uuid::text, (SELECT id FROM "Organization" WHERE name='Org 1'),
       now() - (((g%3000000)*52)||' seconds')::interval
FROM generate_series(300001,3000000) g;

ANALYZE "ActivityLog";
```

## Appendix B: queries and plans

### Activity list, org-wide, page 1

```sql
SELECT "public"."ActivityLog"."id", "public"."ActivityLog"."action", "public"."ActivityLog"."entityType", "public"."ActivityLog"."entityId", "public"."ActivityLog"."actorId", "public"."ActivityLog"."metadata", "public"."ActivityLog"."projectId", "public"."ActivityLog"."orgId", "public"."ActivityLog"."createdAt" FROM "public"."ActivityLog" WHERE "public"."ActivityLog"."orgId" = 'd448b959-3670-3db7-d092-3122172fb13c' ORDER BY "public"."ActivityLog"."createdAt" DESC LIMIT '20' OFFSET '0'
```

Before, `f4f3194`:

```text
                                                                      QUERY PLAN
------------------------------------------------------------------------------------------------------------------------------------------------------
 Limit  (cost=15966.03..15968.36 rows=20 width=219) (actual time=97.143..101.208 rows=20.00 loops=1)
   Buffers: shared hit=10056
   ->  Gather Merge  (cost=15966.03..50812.92 rows=299201 width=219) (actual time=97.141..101.205 rows=20.00 loops=1)
         Workers Planned: 2
         Workers Launched: 2
         Buffers: shared hit=10056
         ->  Sort  (cost=14966.01..15277.68 rows=124667 width=219) (actual time=91.647..91.648 rows=20.00 loops=3)
               Sort Key: "createdAt" DESC
               Sort Method: top-N heapsort  Memory: 30kB
               Buffers: shared hit=10056
               Worker 0:  Sort Method: top-N heapsort  Memory: 30kB
               Worker 1:  Sort Method: top-N heapsort  Memory: 30kB
               ->  Parallel Seq Scan on "ActivityLog"  (cost=0.00..11648.67 rows=124667 width=219) (actual time=0.009..70.024 rows=100000.00 loops=3)
                     Filter: ("orgId" = 'd448b959-3670-3db7-d092-3122172fb13c'::text)
                     Rows Removed by Filter: 6667
                     Buffers: shared hit=9982
 Planning:
   Buffers: shared hit=182
 Planning Time: 0.468 ms
 Execution Time: 101.254 ms
(20 rows)

```

After:

```text
                                                                              QUERY PLAN
----------------------------------------------------------------------------------------------------------------------------------------------------------------------
 Limit  (cost=0.42..3.60 rows=20 width=219) (actual time=0.025..0.031 rows=20.00 loops=1)
   Buffers: shared hit=5
   ->  Index Scan using "ActivityLog_orgId_createdAt_idx" on "ActivityLog"  (cost=0.42..47758.77 rows=300437 width=219) (actual time=0.024..0.029 rows=20.00 loops=1)
         Index Cond: ("orgId" = 'd448b959-3670-3db7-d092-3122172fb13c'::text)
         Index Searches: 1
         Buffers: shared hit=5
 Planning:
   Buffers: shared hit=211
 Planning Time: 0.503 ms
 Execution Time: 0.063 ms
(10 rows)

```

### Activity list, org-wide, count(*)

```sql
SELECT COUNT(*) AS "_count$_all" FROM (SELECT "public"."ActivityLog"."id" FROM "public"."ActivityLog" WHERE "public"."ActivityLog"."orgId" = 'd448b959-3670-3db7-d092-3122172fb13c' OFFSET '0') AS "sub"
```

Before, `f4f3194`:

```text
                                                                     QUERY PLAN
-----------------------------------------------------------------------------------------------------------------------------------------------------
 Finalize Aggregate  (cost=14207.22..14207.23 rows=1 width=8) (actual time=82.396..86.217 rows=1.00 loops=1)
   Buffers: shared hit=9982
   ->  Gather  (cost=14207.00..14207.21 rows=2 width=8) (actual time=80.937..86.210 rows=3.00 loops=1)
         Workers Planned: 2
         Workers Launched: 2
         Buffers: shared hit=9982
         ->  Partial Aggregate  (cost=13207.00..13207.01 rows=1 width=8) (actual time=76.448..76.449 rows=1.00 loops=3)
               Buffers: shared hit=9982
               ->  Parallel Seq Scan on "ActivityLog"  (cost=0.00..11648.67 rows=124667 width=32) (actual time=0.011..69.662 rows=100000.00 loops=3)
                     Filter: ("orgId" = 'd448b959-3670-3db7-d092-3122172fb13c'::text)
                     Rows Removed by Filter: 6667
                     Buffers: shared hit=9982
 Planning:
   Buffers: shared hit=106
 Planning Time: 0.329 ms
 Execution Time: 86.272 ms
(16 rows)

```

After:

```text
                                                                     QUERY PLAN
-----------------------------------------------------------------------------------------------------------------------------------------------------
 Finalize Aggregate  (cost=14213.66..14213.67 rows=1 width=8) (actual time=77.697..82.576 rows=1.00 loops=1)
   Buffers: shared hit=9982
   ->  Gather  (cost=14213.44..14213.65 rows=2 width=8) (actual time=77.619..82.571 rows=3.00 loops=1)
         Workers Planned: 2
         Workers Launched: 2
         Buffers: shared hit=9982
         ->  Partial Aggregate  (cost=13213.44..13213.45 rows=1 width=8) (actual time=72.760..72.760 rows=1.00 loops=3)
               Buffers: shared hit=9982
               ->  Parallel Seq Scan on "ActivityLog"  (cost=0.00..11648.67 rows=125182 width=32) (actual time=0.008..66.437 rows=100000.00 loops=3)
                     Filter: ("orgId" = 'd448b959-3670-3db7-d092-3122172fb13c'::text)
                     Rows Removed by Filter: 6667
                     Buffers: shared hit=9982
 Planning:
   Buffers: shared hit=136
 Planning Time: 0.399 ms
 Execution Time: 82.633 ms
(16 rows)

```

### Activity list, project-scoped, page 1

```sql
SELECT "public"."ActivityLog"."id", "public"."ActivityLog"."action", "public"."ActivityLog"."entityType", "public"."ActivityLog"."entityId", "public"."ActivityLog"."actorId", "public"."ActivityLog"."metadata", "public"."ActivityLog"."projectId", "public"."ActivityLog"."orgId", "public"."ActivityLog"."createdAt" FROM "public"."ActivityLog" WHERE ("public"."ActivityLog"."orgId" = 'd448b959-3670-3db7-d092-3122172fb13c' AND "public"."ActivityLog"."projectId" = 'b2ad67fc-92b9-e953-ce4c-5b33cd7af800') ORDER BY "public"."ActivityLog"."createdAt" DESC LIMIT '20' OFFSET '0'
```

Before, `f4f3194`:

```text
                                                                        QUERY PLAN
----------------------------------------------------------------------------------------------------------------------------------------------------------
 Limit  (cost=3968.69..3968.74 rows=20 width=219) (actual time=5.386..5.388 rows=20.00 loops=1)
   Buffers: shared hit=1507
   ->  Sort  (cost=3968.69..3972.05 rows=1344 width=219) (actual time=5.385..5.385 rows=20.00 loops=1)
         Sort Key: "createdAt" DESC
         Sort Method: top-N heapsort  Memory: 30kB
         Buffers: shared hit=1507
         ->  Bitmap Heap Scan on "ActivityLog"  (cost=19.54..3932.93 rows=1344 width=219) (actual time=0.368..5.193 rows=1500.00 loops=1)
               Recheck Cond: ("projectId" = 'b2ad67fc-92b9-e953-ce4c-5b33cd7af800'::text)
               Filter: ("orgId" = 'd448b959-3670-3db7-d092-3122172fb13c'::text)
               Heap Blocks: exact=1500
               Buffers: shared hit=1504
               ->  Bitmap Index Scan on "ActivityLog_projectId_idx"  (cost=0.00..19.21 rows=1438 width=0) (actual time=0.223..0.223 rows=1500.00 loops=1)
                     Index Cond: ("projectId" = 'b2ad67fc-92b9-e953-ce4c-5b33cd7af800'::text)
                     Index Searches: 1
                     Buffers: shared hit=4
 Planning:
   Buffers: shared hit=185
 Planning Time: 0.480 ms
 Execution Time: 5.442 ms
(19 rows)

```

After:

```text
                                                                                 QUERY PLAN
-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------
 Limit  (cost=0.55..59.08 rows=20 width=219) (actual time=0.027..0.088 rows=20.00 loops=1)
   Buffers: shared hit=24
   ->  Index Scan using "ActivityLog_orgId_projectId_createdAt_idx" on "ActivityLog"  (cost=0.55..3951.23 rows=1350 width=219) (actual time=0.026..0.085 rows=20.00 loops=1)
         Index Cond: (("orgId" = 'd448b959-3670-3db7-d092-3122172fb13c'::text) AND ("projectId" = 'b2ad67fc-92b9-e953-ce4c-5b33cd7af800'::text))
         Index Searches: 1
         Buffers: shared hit=24
 Planning:
   Buffers: shared hit=211
 Planning Time: 0.513 ms
 Execution Time: 0.116 ms
(10 rows)

```

### Activity list, project-scoped, count(*)

```sql
SELECT COUNT(*) AS "_count$_all" FROM (SELECT "public"."ActivityLog"."id" FROM "public"."ActivityLog" WHERE ("public"."ActivityLog"."orgId" = 'd448b959-3670-3db7-d092-3122172fb13c' AND "public"."ActivityLog"."projectId" = 'b2ad67fc-92b9-e953-ce4c-5b33cd7af800') OFFSET '0') AS "sub"
```

Before, `f4f3194`:

```text
                                                                     QUERY PLAN
----------------------------------------------------------------------------------------------------------------------------------------------------
 Aggregate  (cost=3949.73..3949.74 rows=1 width=8) (actual time=5.470..5.471 rows=1.00 loops=1)
   Buffers: shared hit=1504
   ->  Bitmap Heap Scan on "ActivityLog"  (cost=19.54..3932.93 rows=1344 width=32) (actual time=0.363..5.379 rows=1500.00 loops=1)
         Recheck Cond: ("projectId" = 'b2ad67fc-92b9-e953-ce4c-5b33cd7af800'::text)
         Filter: ("orgId" = 'd448b959-3670-3db7-d092-3122172fb13c'::text)
         Heap Blocks: exact=1500
         Buffers: shared hit=1504
         ->  Bitmap Index Scan on "ActivityLog_projectId_idx"  (cost=0.00..19.21 rows=1438 width=0) (actual time=0.219..0.220 rows=1500.00 loops=1)
               Index Cond: ("projectId" = 'b2ad67fc-92b9-e953-ce4c-5b33cd7af800'::text)
               Index Searches: 1
               Buffers: shared hit=4
 Planning:
   Buffers: shared hit=143
 Planning Time: 0.432 ms
 Execution Time: 5.520 ms
(15 rows)

```

After:

```text
                                                                                    QUERY PLAN
-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
 Aggregate  (cost=2265.11..2265.12 rows=1 width=8) (actual time=2.953..2.953 rows=1.00 loops=1)
   Buffers: shared hit=915
   ->  Index Only Scan using "ActivityLog_orgId_projectId_createdAt_idx" on "ActivityLog"  (cost=0.55..2248.24 rows=1350 width=32) (actual time=0.038..2.885 rows=1500.00 loops=1)
         Index Cond: (("orgId" = 'd448b959-3670-3db7-d092-3122172fb13c'::text) AND ("projectId" = 'b2ad67fc-92b9-e953-ce4c-5b33cd7af800'::text))
         Heap Fetches: 890
         Index Searches: 1
         Buffers: shared hit=915
 Planning:
   Buffers: shared hit=169
 Planning Time: 0.446 ms
 Execution Time: 3.015 ms
(11 rows)

```

### Task list, status = TODO, page 1

```sql
SELECT "public"."Task"."id", "public"."Task"."title", "public"."Task"."description", "public"."Task"."status"::text, "public"."Task"."priority"::text, "public"."Task"."dueDate", "public"."Task"."tags", "public"."Task"."projectId", "public"."Task"."assigneeId", "public"."Task"."creatorId", "public"."Task"."parentTaskId", "public"."Task"."createdAt", "public"."Task"."updatedAt", "public"."Task"."deletedAt" FROM "public"."Task" WHERE ("public"."Task"."projectId" = '1bfa77b7-ee8d-5614-b17f-341fbce4aa7b' AND "public"."Task"."deletedAt" IS NULL AND "public"."Task"."status" = CAST('TODO'::text AS "public"."TaskStatus")) ORDER BY "public"."Task"."createdAt" DESC LIMIT '20' OFFSET '0'
```

Before, `f4f3194`:

```text
                                                                       QUERY PLAN
---------------------------------------------------------------------------------------------------------------------------------------------------------
 Limit  (cost=1876.15..1876.20 rows=20 width=362) (actual time=2.805..2.807 rows=20.00 loops=1)
   Buffers: shared hit=112
   ->  Sort  (cost=1876.15..1876.79 rows=259 width=362) (actual time=2.804..2.805 rows=20.00 loops=1)
         Sort Key: "createdAt" DESC
         Sort Method: top-N heapsort  Memory: 33kB
         Buffers: shared hit=112
         ->  Bitmap Heap Scan on "Task"  (cost=905.45..1869.25 rows=259 width=362) (actual time=2.443..2.711 rows=300.00 loops=1)
               Recheck Cond: (("projectId" = '1bfa77b7-ee8d-5614-b17f-341fbce4aa7b'::text) AND (status = ('TODO'::cstring)::"TaskStatus"))
               Filter: ("deletedAt" IS NULL)
               Rows Removed by Filter: 100
               Heap Blocks: exact=34
               Buffers: shared hit=109
               ->  BitmapAnd  (cost=905.45..905.45 rows=287 width=0) (actual time=2.412..2.413 rows=0.00 loops=1)
                     Buffers: shared hit=70
                     ->  Bitmap Index Scan on "Task_projectId_idx"  (cost=0.00..9.67 rows=700 width=0) (actual time=0.027..0.027 rows=1000.00 loops=1)
                           Index Cond: ("projectId" = '1bfa77b7-ee8d-5614-b17f-341fbce4aa7b'::text)
                           Index Searches: 1
                           Buffers: shared hit=3
                     ->  Bitmap Index Scan on "Task_status_idx"  (cost=0.00..895.40 rows=83613 width=0) (actual time=2.359..2.359 rows=84000.00 loops=1)
                           Index Cond: (status = ('TODO'::cstring)::"TaskStatus")
                           Index Searches: 1
                           Buffers: shared hit=67
 Planning:
   Buffers: shared hit=286
 Planning Time: 0.671 ms
 Execution Time: 2.881 ms
(26 rows)

```

After:

```text
                                                                                 QUERY PLAN
----------------------------------------------------------------------------------------------------------------------------------------------------------------------------
 Limit  (cost=908.43..908.48 rows=20 width=362) (actual time=0.380..0.382 rows=20.00 loops=1)
   Buffers: shared hit=48
   ->  Sort  (cost=908.43..909.08 rows=261 width=362) (actual time=0.379..0.380 rows=20.00 loops=1)
         Sort Key: "createdAt" DESC
         Sort Method: top-N heapsort  Memory: 33kB
         Buffers: shared hit=48
         ->  Bitmap Heap Scan on "Task"  (cost=15.75..901.49 rows=261 width=362) (actual time=0.071..0.288 rows=300.00 loops=1)
               Recheck Cond: (("projectId" = '1bfa77b7-ee8d-5614-b17f-341fbce4aa7b'::text) AND (status = ('TODO'::cstring)::"TaskStatus") AND ("deletedAt" IS NULL))
               Heap Blocks: exact=34
               Buffers: shared hit=45
               ->  Bitmap Index Scan on "Task_projectId_status_deletedAt_createdAt_idx"  (cost=0.00..15.69 rows=261 width=0) (actual time=0.040..0.040 rows=300.00 loops=1)
                     Index Cond: (("projectId" = '1bfa77b7-ee8d-5614-b17f-341fbce4aa7b'::text) AND (status = ('TODO'::cstring)::"TaskStatus") AND ("deletedAt" IS NULL))
                     Index Searches: 1
                     Buffers: shared hit=6
 Planning:
   Buffers: shared hit=296
 Planning Time: 0.700 ms
 Execution Time: 0.434 ms
(18 rows)

```

### Task list, status = TODO, count(*)

```sql
SELECT COUNT(*) AS "_count$_all" FROM (SELECT "public"."Task"."id" FROM "public"."Task" WHERE ("public"."Task"."projectId" = '1bfa77b7-ee8d-5614-b17f-341fbce4aa7b' AND "public"."Task"."deletedAt" IS NULL AND "public"."Task"."status" = CAST('TODO'::text AS "public"."TaskStatus")) OFFSET '0') AS "sub"
```

Before, `f4f3194`:

```text
                                                                    QUERY PLAN
---------------------------------------------------------------------------------------------------------------------------------------------------
 Aggregate  (cost=1869.90..1869.91 rows=1 width=8) (actual time=2.654..2.655 rows=1.00 loops=1)
   Buffers: shared hit=104
   ->  Bitmap Heap Scan on "Task"  (cost=905.45..1866.66 rows=259 width=32) (actual time=2.449..2.644 rows=300.00 loops=1)
         Recheck Cond: (("projectId" = '1bfa77b7-ee8d-5614-b17f-341fbce4aa7b'::text) AND (status = ('TODO'::cstring)::"TaskStatus"))
         Filter: ("deletedAt" IS NULL)
         Rows Removed by Filter: 100
         Heap Blocks: exact=34
         Buffers: shared hit=104
         ->  BitmapAnd  (cost=905.45..905.45 rows=287 width=0) (actual time=2.432..2.432 rows=0.00 loops=1)
               Buffers: shared hit=70
               ->  Bitmap Index Scan on "Task_projectId_idx"  (cost=0.00..9.67 rows=700 width=0) (actual time=0.032..0.032 rows=1000.00 loops=1)
                     Index Cond: ("projectId" = '1bfa77b7-ee8d-5614-b17f-341fbce4aa7b'::text)
                     Index Searches: 1
                     Buffers: shared hit=3
               ->  Bitmap Index Scan on "Task_status_idx"  (cost=0.00..895.40 rows=83613 width=0) (actual time=2.372..2.372 rows=84000.00 loops=1)
                     Index Cond: (status = ('TODO'::cstring)::"TaskStatus")
                     Index Searches: 1
                     Buffers: shared hit=67
 Planning:
   Buffers: shared hit=227
 Planning Time: 0.556 ms
 Execution Time: 2.700 ms
(22 rows)

```

After:

```text
                                                                                 QUERY PLAN
----------------------------------------------------------------------------------------------------------------------------------------------------------------------------
 Aggregate  (cost=21.56..21.57 rows=1 width=8) (actual time=0.082..0.083 rows=1.00 loops=1)
   Buffers: shared hit=7
   ->  Index Only Scan using "Task_projectId_status_deletedAt_createdAt_idx" on "Task"  (cost=0.42..18.30 rows=261 width=32) (actual time=0.045..0.074 rows=300.00 loops=1)
         Index Cond: (("projectId" = '1bfa77b7-ee8d-5614-b17f-341fbce4aa7b'::text) AND (status = ('TODO'::cstring)::"TaskStatus") AND ("deletedAt" IS NULL))
         Heap Fetches: 0
         Index Searches: 1
         Buffers: shared hit=7
 Planning:
   Buffers: shared hit=237
 Planning Time: 0.578 ms
 Execution Time: 0.115 ms
(11 rows)

```

### Project summary, groupBy status

```sql
SELECT COUNT(*) AS "_count$_all", "public"."Task"."status"::text FROM "public"."Task" WHERE ("public"."Task"."projectId" = '1bfa77b7-ee8d-5614-b17f-341fbce4aa7b' AND "public"."Task"."deletedAt" IS NULL) GROUP BY "public"."Task"."status" ORDER BY "public"."Task"."status" ASC OFFSET '0'
```

Before, `f4f3194`:

```text
                                                                   QUERY PLAN
-------------------------------------------------------------------------------------------------------------------------------------------------
 Sort  (cost=2059.68..2059.69 rows=4 width=44) (actual time=0.458..0.459 rows=4.00 loops=1)
   Sort Key: status
   Sort Method: quicksort  Memory: 25kB
   Buffers: shared hit=51
   ->  HashAggregate  (cost=2059.58..2059.64 rows=4 width=44) (actual time=0.436..0.442 rows=4.00 loops=1)
         Group Key: status
         Batches: 1  Memory Usage: 32kB
         Buffers: shared hit=46
         ->  Bitmap Heap Scan on "Task"  (cost=9.83..2056.42 rows=632 width=4) (actual time=0.044..0.323 rows=900.00 loops=1)
               Recheck Cond: ("projectId" = '1bfa77b7-ee8d-5614-b17f-341fbce4aa7b'::text)
               Filter: ("deletedAt" IS NULL)
               Rows Removed by Filter: 100
               Heap Blocks: exact=34
               Buffers: shared hit=37
               ->  Bitmap Index Scan on "Task_projectId_idx"  (cost=0.00..9.67 rows=700 width=0) (actual time=0.028..0.028 rows=1000.00 loops=1)
                     Index Cond: ("projectId" = '1bfa77b7-ee8d-5614-b17f-341fbce4aa7b'::text)
                     Index Searches: 1
                     Buffers: shared hit=3
 Planning:
   Buffers: shared hit=247
 Planning Time: 0.579 ms
 Execution Time: 0.543 ms
(22 rows)

```

After:

```text
                                                                                QUERY PLAN
---------------------------------------------------------------------------------------------------------------------------------------------------------------------------
 GroupAggregate  (cost=0.42..58.01 rows=4 width=44) (actual time=0.108..0.191 rows=4.00 loops=1)
   Group Key: status
   Buffers: shared hit=27
   ->  Index Only Scan using "Task_projectId_status_deletedAt_createdAt_idx" on "Task"  (cost=0.42..54.78 rows=633 width=4) (actual time=0.053..0.136 rows=900.00 loops=1)
         Index Cond: (("projectId" = '1bfa77b7-ee8d-5614-b17f-341fbce4aa7b'::text) AND ("deletedAt" IS NULL))
         Heap Fetches: 0
         Index Searches: 2
         Buffers: shared hit=18
 Planning:
   Buffers: shared hit=257
 Planning Time: 0.611 ms
 Execution Time: 0.239 ms
(12 rows)

```

### Admin platform stats, 7-day activity count(*)

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT COUNT(*) FROM "ActivityLog" WHERE "createdAt" >= (now() - interval '7 days');
```

Before, `f4f3194`:

```text
                                                                    QUERY PLAN
---------------------------------------------------------------------------------------------------------------------------------------------------
 Finalize Aggregate  (cost=13349.32..13349.33 rows=1 width=8) (actual time=109.209..113.681 rows=1.00 loops=1)
   Buffers: shared hit=9982
   ->  Gather  (cost=13349.10..13349.31 rows=2 width=8) (actual time=109.132..113.677 rows=3.00 loops=1)
         Workers Planned: 2
         Workers Launched: 2
         Buffers: shared hit=9982
         ->  Partial Aggregate  (cost=12349.10..12349.11 rows=1 width=8) (actual time=104.333..104.333 rows=1.00 loops=3)
               Buffers: shared hit=9982
               ->  Parallel Seq Scan on "ActivityLog"  (cost=0.00..12315.33 rows=13508 width=0) (actual time=0.011..104.110 rows=10543.33 loops=3)
                     Filter: ("createdAt" >= (now() - '7 days'::interval))
                     Rows Removed by Filter: 96123
                     Buffers: shared hit=9982
 Planning:
   Buffers: shared hit=108
 Planning Time: 0.305 ms
 Execution Time: 113.737 ms
(16 rows)

```

After:

```text
                                                                          QUERY PLAN
--------------------------------------------------------------------------------------------------------------------------------------------------------------
 Aggregate  (cost=11814.38..11814.39 rows=1 width=8) (actual time=5.905..5.905 rows=1.00 loops=1)
   Buffers: shared hit=1245
   ->  Bitmap Heap Scan on "ActivityLog"  (cost=1219.28..11737.74 rows=30655 width=0) (actual time=1.697..5.288 rows=31630.00 loops=1)
         Recheck Cond: ("createdAt" >= (now() - '7 days'::interval))
         Heap Blocks: exact=971
         Buffers: shared hit=1245
         ->  Bitmap Index Scan on "ActivityLog_orgId_createdAt_idx"  (cost=0.00..1211.62 rows=30655 width=0) (actual time=1.598..1.598 rows=31630.00 loops=1)
               Index Cond: ("createdAt" >= (now() - '7 days'::interval))
               Index Searches: 2
               Buffers: shared hit=274
 Planning:
   Buffers: shared hit=174
 Planning Time: 0.457 ms
 Execution Time: 5.957 ms
(14 rows)

```
