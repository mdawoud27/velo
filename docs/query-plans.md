# Query plans and indexes

What the list endpoints actually ask PostgreSQL for, what those queries cost at a known data volume, and the three indexes that measurement justified. Issue 327 asked for evidence before an index; everything added here has a plan behind it, and everything measured without a material gain was left out.

## Measurement setup

| Item         | Value                                                                                               |
| ------------ | --------------------------------------------------------------------------------------------------- |
| Server       | PostgreSQL 19.0, local, unprivileged, default settings, no other load                               |
| Client       | Prisma 7.10.1 with `@prisma/adapter-pg`, the same client the app uses                               |
| Method       | `EXPLAIN (ANALYZE, BUFFERS)` on the SQL Prisma logged, best of three runs after one warm-up         |
| Latency      | Execution time from the plan; client latency (round trip included) recorded separately              |
| Reproducible | Yes. Appendix A rebuilds the dataset; the queries come from the services, not from hand-written SQL |

The dataset is **not** the one issue 329 is meant to produce; 329 has not run yet. It is the generator in Appendix A, built to give one tenant a realistic amount of history and two more tenants as cross-tenant noise:

| Table        | Rows    | Notes                                                     |
| ------------ | ------- | --------------------------------------------------------- |
| User         | 200     |                                                           |
| Organization | 3       | org 1 holds 94% of the activity rows and 98% of the tasks |
| Team         | 9       | 5 in org 1                                                |
| Project      | 240     | 200 in org 1, 40 per team; 14 archived, 4 soft-deleted    |
| Task         | 204,000 | 1,000 per project in org 1; 10% soft-deleted              |
| Comment      | 200,000 | 2 per even-numbered task                                  |
| ActivityLog  | 320,000 | spread over 180 days; 31,630 in the last 7 days           |
| Size         | 259 MB  |                                                           |

One scale probe grows `ActivityLog` to 3,020,000 rows for the same tenant, to check whether a cost grows with history.

## The query shapes that matter

| Shape                | Predicate and order                                                                                                                 |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Project list         | `teamId = ? AND deletedAt IS NULL [AND status = ?]` order `createdAt DESC`, paged                                                   |
| Board                | `projectId = ? AND deletedAt IS NULL` order `createdAt ASC`, **not** paged                                                          |
| Task list            | `projectId = ? AND deletedAt IS NULL` + any of status, priority, assignee, creator, tags, due window; order `createdAt DESC`, paged |
| Comment list         | `taskId = ? AND deletedAt IS NULL` order `createdAt ASC`, paged                                                                     |
| Activity list        | `orgId = ?` + any of project, actor, entity type, action; order `createdAt DESC`, paged                                             |
| Project summary      | `groupBy status` and an overdue `count` over `projectId`                                                                            |
| Admin platform stats | `count(*)` over an `ActivityLog` time window with no tenant filter                                                                  |

Each list runs two statements: the page, and a `count(*)` with the same predicate for `meta.total`.

## Results

Tenant of 200,000 tasks and 320,000 activity rows. "Before" is `f4f3194`.

| Query                                           | Before  | After   | Rows read before → after   |
| ----------------------------------------------- | ------- | ------- | -------------------------- |
| Activity list, org-wide, page 1                 | 83.6 ms | 0.04 ms | 320,000 → 20               |
| Activity list, org-wide, `count(*)`             | 70.8 ms | 69.6 ms | 320,000 → 320,000          |
| Activity list, project-scoped, page 1           | 3.51 ms | 0.09 ms | 1,500 → 20                 |
| Activity list, project-scoped, `count(*)`       | 3.31 ms | 2.67 ms | 1,500 → 1,343 (index-only) |
| Task list, `status = TODO`, page 1              | 2.92 ms | 0.33 ms | 85,000 → 263               |
| Task list, `status = TODO`, `count(*)`          | 2.73 ms | 0.09 ms | 85,000 → 263 (index-only)  |
| Project summary, `groupBy status`               | 0.37 ms | 0.20 ms | 1,000 → 900 (index-only)   |
| Admin platform stats, 7-day activity `count(*)` | 90.3 ms | 8.7 ms  | 320,000 → 31,630           |

Unchanged, and why, further down: project list (0.10 ms), board (0.78 ms), comment list (0.05 ms), assignee-filtered task list (0.26 ms), overdue count (3.0 ms), tag filters (0.45 ms).

Same queries with the activity table at 3,020,000 rows:

| Query                                 | Before   | After    |
| ------------------------------------- | -------- | -------- |
| Activity list, org-wide, page 1       | 879.9 ms | 0.05 ms  |
| Activity list, org-wide, `count(*)`   | 740.5 ms | 817.7 ms |
| Activity list, project-scoped, page 1 | 652.9 ms | 0.07 ms  |
| Activity list, project-scoped, count  | 656.9 ms | 2.19 ms  |

The page cost was linear in the tenant's history: 83.6 ms at 320,000 rows, 879.9 ms at 3,020,000. After the index it is a fixed 20-row lookup at both sizes. The `count(*)` did not move, because it has to visit every row the predicate matches; see [What is not measured](#what-is-not-measured).

## Indexes added

```prisma
// ActivityLog
@@index([orgId, createdAt(sort: Desc)])
@@index([orgId, projectId, createdAt(sort: Desc)])
// Task
@@index([projectId, status, deletedAt, createdAt(sort: Desc)])
```

- **`ActivityLog (orgId, createdAt DESC)`** turns the org-wide activity page from a parallel sequential scan plus a top-N sort into a 20-row index scan. It is also what makes the admin 7-day `count(*)` ten times cheaper: with no tenant filter the planner can still scan this narrower index instead of the heap.
- **`ActivityLog (orgId, projectId, createdAt DESC)`** does the same for the project-scoped list, and covers the project filter on its own, so the single-column `ActivityLog_projectId_idx` is no longer needed.
- **`Task (projectId, status, deletedAt, createdAt DESC)`** serves the filtered task list: equality on project and status, the soft-delete filter, and the page order in one index. Before it, the plan intersected the project index with the global `Task_status_idx` and read 84,000 status entries to find 300 candidate rows. It also serves every query that filters on `projectId` alone, which is why `Task_projectId_idx` is no longer needed, and it makes the summary `groupBy status` an index-only scan.

## Indexes dropped

| Index                       | Why it is redundant                                                                                                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Task_projectId_idx`        | Prefix of `Task (projectId, status, deletedAt, createdAt)`. Board, summary, comment lookup and tag filters keep their plans and latency with it gone (0.78 ms, 0.20 ms, 0.05 ms, 0.45 ms). |
| `ActivityLog_projectId_idx` | Every activity query passes `orgId` as well, and `(orgId, projectId, createdAt)` covers the same filter. With it gone the project-scoped list is faster than before, not slower.           |

## Measured and not added

| Candidate                                     | Measurement                                                                     | Verdict                                                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `Task (projectId, deletedAt, createdAt DESC)` | 2.91 ms vs 2.92 ms for the task list                                            | No gain without `status`; the planner still sorts. The status column is what makes the difference.               |
| `Task USING GIN (tags)`                       | 0.45 ms → 3.57 ms on `tags &&` and `tags @>`                                    | Not used by the planner at this volume and measurably slower.                                                    |
| `Comment (taskId, deletedAt, createdAt)`      | 0.29 ms → 0.29 ms; only the count became index-only                             | Tasks carry 2 comments each; the existing `Comment_taskId_idx` is enough.                                        |
| `Project (teamId, deletedAt, createdAt DESC)` | 0.10 ms → 0.10 ms                                                               | 240 projects; the planner reads the whole table and sorts 40 rows.                                               |
| `ActivityLog (createdAt)`                     | 8.5 ms vs 8.7 ms for the admin 7-day count, with the org index already in place | The `(orgId, createdAt)` index already gives the planner a cheap path; a second one adds write cost for nothing. |

## Migration impact

`ActivityLog` takes a row for most task and membership events, so an index there is a write-path cost, not just disk.

| Index                                           | Size at 3.02M activity rows | Build time |
| ----------------------------------------------- | --------------------------- | ---------- |
| `ActivityLog_orgId_createdAt_idx`               | 195 MB                      | 3.7 s      |
| `ActivityLog_orgId_projectId_createdAt_idx`     | 329 MB                      | 9.1 s      |
| `Task_projectId_status_deletedAt_createdAt_idx` | 17 MB at 204,000 tasks      | 0.4 s      |

Net write cost: `ActivityLog` gains one index (two added, one dropped) and `Task` is unchanged (one added, one dropped). The migration runs the `CREATE INDEX` statements inside a transaction, which blocks writes for the duration; on a production-sized `ActivityLog` the two index builds should be run with `CREATE INDEX CONCURRENTLY` outside a migration transaction, then recorded as applied.

## What is not measured

- **The total count.** `meta.total` still visits every row the predicate matches: 69.6 ms at 320,000 activity rows, 817.7 ms at 3,020,000. No index removes that, because the count has to see each row. The fix is a different count strategy (keyset paging, a capped count, or a maintained counter), which is a code change outside this issue.
- **Title search.** `title contains` is an unanchored `ILIKE`, which no b-tree index serves; it would need `pg_trgm`. Not measured, so no index was added.
- **Board ordering.** The board loads every task of a project and sorts them in memory (253 kB, 0.78 ms at 1,000 tasks). An index cannot remove that sort while the query has no `LIMIT`; a board with far more tasks is a design problem, not an index one.
- **Production distribution.** Every number here comes from the Appendix A dataset, where one tenant owns 94% of the rows. A tenant holding a small share of a large table will choose different plans; the ratios, not the absolute milliseconds, are what the decision rests on.
- **Server version.** Measurements are PostgreSQL 19.0, matching `docker-compose.yml`. CI's e2e job uses PostgreSQL 16, where plan choices can differ; the tests below assert semantics, not plans, so this does not make them flaky.

## How to reproduce

```bash
createdb velo_plan
for m in prisma/migrations/*/migration.sql; do psql -q -v ON_ERROR_STOP=1 -d velo_plan -f "$m"; done
psql -d velo_plan -f /tmp/velo-plan-dataset.sql   # Appendix A
psql -d velo_plan -c 'ANALYZE'
psql -d velo_plan -c 'EXPLAIN (ANALYZE, BUFFERS) <query from the service>'
```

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
