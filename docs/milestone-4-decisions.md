# Milestone 4: what was measured, and what the numbers decided

Milestone 4 asked for numbers in place of estimates, and for the places where a number
does not exist to say so. Three measurements closed it, one per issue:

- the query plans behind the list endpoints (issue 327), in [`query-plans.md`](./query-plans.md);
- the memory an Excel export holds (issue 328), in [`export-memory.md`](./export-memory.md);
- the local load and dependency baseline (issue 329), in [`load-baseline.md`](./load-baseline.md).

This page is the record that ties them together: what each measurement was taken with,
the decision it produced with the before and after beside it, and what none of the three
establish. Every figure below is the figure in the page it links to. Nothing was
re-measured while this was written, and where a page records a value as not measured,
this page repeats that instead of filling it in.

## The three measurements

| Measurement   | Recorded in                                | Taken with                                                                                  | Data                                                                                    | What it can decide                                                                  | What it cannot                                     |
| ------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------- |
| Query plans   | [`query-plans.md`](./query-plans.md)       | `EXPLAIN (ANALYZE, BUFFERS)` on PostgreSQL 19.0, on the SQL Prisma logs, lowest of three runs | 204,000 tasks, 320,000 activity rows, 240 projects, 259 MB, one tenant holding 94% of them | Which index a query shape needs, and what adding it costs the write path             | A tenant holding a small share of a large table    |
| Export memory | [`export-memory.md`](./export-memory.md)   | `docs/probes/export-memory-probe.mjs`, `process.resourceUsage().maxRSS`, ExcelJS 4.4.0, Node 22.24.0 | Rows generated in process, in the order the export query returns them                    | How many rows one export may build, and which write strategy keeps peak RSS flat     | Driver-side buffers, and the upload                |
| Load baseline | [`load-baseline.md`](./load-baseline.md)   | k6 v2.4.0 with `load/k6/profile.js`, seed `load/seed.mjs`, sampler `load/sample.mjs`         | 21 users, 1 organization, 2 teams, 40 projects, 20,000 tasks, on one 1 vCPU / 2 GB machine | Whether the profile is sustainable at 8.9 requests per second, and that the gates fail when it is not | Any ceiling: a 10x run was not attempted            |

## Where the numbers attach to the request path

```mermaid
flowchart LR
  Client --> Guards["Guards: JWT, ban, role, throttle 100 per minute"]
  Guards --> Cache{"@Cache interceptor"}
  Cache -->|hit| Response
  Cache -->|miss| Service["Service: tenant checks"]
  Service --> Prisma["Prisma over pg.Pool, max 10"]
  Prisma --> Postgres[(PostgreSQL)]
  Service --> Response["Response interceptor and exception filters"]
  Service --> Queue["export-queue on Redis"]
  Queue --> Worker["Export processor, same process as the API"]
  Worker --> Cloudinary[(Cloudinary)]
  Response --> Client
```

| Hop                                | Measured by                        | Result in the record                                                                                     |
| ---------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Guards and throttler               | Load baseline                      | 8.9 requests per second sustained; each virtual user presents its own client identity, so the 100 per minute limit does not shape the run |
| Cache lookup in Redis              | Load baseline sampler              | PING p50 0.38 ms, p95 1.13 ms, max 2.42 ms                                                               |
| Service to PostgreSQL, read        | Query plans, load baseline         | Project list is cached for 30s under the team tag, which nothing in the run invalidates, so its figures are mostly cache hits with a database read on the first fetch and at each expiry. The board is tagged by project and every task update invalidates that tag, so its figures mix hits with reads. The split was not measured for either; the plan measurements are the uncached database path |
| Service to PostgreSQL, write       | Load baseline                      | Task update p95 56.5 ms and 44.9 ms, the slowest of the four endpoints                                   |
| Connection pool                    | Load baseline sampler              | At most 1 connection active and 6 of 10 open; pool waits are not measured                                 |
| export-queue to processor          | Load baseline sampler              | Depth never above one active job, and no waiting job in any once-per-second sample; a job picked up between samples would not be seen |
| Export processor memory            | Export memory probe, load baseline | Probe: 99.8 MB at 10,000 rows, 193.0 MB at 200,000. In the API process during the run: 317.0 MB before, 334.6 MB peak |
| Processor to Cloudinary            | Not measured end to end            | Every export in the load run failed at the upload, no account configured                                  |

## Decision: three indexes, and the two they replaced

The list endpoints were read from PostgreSQL with no index matching the predicate and the
order together, so the org-wide activity page scanned the tenant's whole history to return
20 rows. Measured at 320,000 activity rows, before and after the change:

| Query                                          | Before    | After   | Rows read before, after |
| ---------------------------------------------- | --------- | ------- | ----------------------- |
| Activity list, org-wide, page 1                | 101.25 ms | 0.06 ms | 320,000, 20             |
| Activity list, project-scoped, page 1          | 5.44 ms   | 0.12 ms | 1,500, 20               |
| Task list, `status = TODO`, page 1             | 2.88 ms   | 0.43 ms | 85,000, 300             |
| Admin platform stats, 7-day activity `count(*)` | 113.74 ms | 5.96 ms | 320,000, 31,630         |

The same org-wide page at 3,020,000 activity rows went from 822.17 ms to 0.06 ms, so the
gain is not a property of one dataset size. The three indexes are
`ActivityLog (orgId, createdAt DESC)`, `ActivityLog (orgId, projectId, createdAt DESC)` and
`Task (projectId, status, deletedAt, createdAt DESC)`, and the two they make redundant,
`Task_projectId_idx` and `ActivityLog_projectId_idx`, are dropped in the same migration.

What the index does not fix, and this decision does not pretend otherwise: the total count
for `meta.total` still visits every matching row. It measured 86.27 ms before and 82.63 ms
after at 320,000 rows, and 673.57 ms before against 712.05 ms after at 3,020,000: the index
leaves the count where it was, and at the larger size it is slightly worse. That needs a
different count strategy, which is a code change outside milestone 4.

Four candidates were measured and left out, each with its number in
[`query-plans.md`](./query-plans.md), including a GIN index on `tags` that measured slower than
the plan it would have served (3.96 ms against 0.58 ms).

## Decision: bound the task workbooks with keyset batches, a streaming write and a row cap

The export processor runs inside the API process, so its peak memory comes out of the heap
that serves requests. The before path read every row at once, built the workbook in memory
and serialized it again, so four copies of the export were alive at the peak and three of
them grew with the row count.

| Rows   | Peak RSS before | Peak RSS after | Duration before | Duration after |
| ------ | --------------- | -------------- | --------------- | -------------- |
| 10,000 | 229.5 MB        | 99.8 MB        | 1.15 s          | 0.67 s         |
| 25,000 | 561.8 MB        | 110.5 MB       | 4.30 s          | 1.29 s         |
| 200,000 | not measured   | 193.0 MB       | not measured    | 8.61 s         |

The marginal cost per 1,000 rows is 22.2 MB before and 0.49 MB after, which is what the
row limit is derived from rather than from a round number. Against an assumed 512 MB
process budget, 40% is 204.8 MB: 200,000 rows measured 193.0 MB (37.7% of the budget) and
300,000 rows measured 244.6 MB (47.8%), so the limit sits between the last measured size
under the line and the first measured size over it. Batch size is not a memory lever at
this scale, 123.9 MB at 100 rows per batch and 124.7 MB at 5,000.

The limit is enforced, not documented: an export past it fails permanently with
`Export exceeds the 200,000-row limit (200,001 rows match). Narrow the export and try again.`
and nothing is uploaded. The budget itself is an assumption, because the repository
declares no memory limit for the process, and `EXPORT_MAX_ROWS` overrides the row limit per
deployment.

This bounds the two task workbooks, the on-demand project export and the weekly tasks
report, which are the paths whose size follows the row count. The two scheduled summaries,
the biweekly projects report and the monthly org report, still build one in-memory
`ExcelJS.Workbook` and serialize it to a buffer, because they hold a row per project or per
member rather than a row per task. All four page their reads in keyset batches and all four
take the same row limit, so batching and the cap cover every export; the streaming write is
the part that covers the task workbooks only.

## Decision: make the load run fail instead of report

A constant-arrival-rate executor drops iterations when it runs out of virtual users instead
of failing, so a saturated run can pass on the HTTP metrics alone. The profile therefore
carries four gates: no dropped iteration, every `check()` passing, a per-endpoint failure
rate under 1%, and a p95 bound per endpoint.

The failure rate is per endpoint because of the mix. Export is 31 of the 594 requests a run
produced (30 of the 570 it schedules), so five failed exports is 16% of that endpoint and
0.8% of the run, which one global 1% rate would pass. The checks gate is zero tolerance for
the same reason: a 200 with the wrong body is not a baseline.

All four gates were exercised against real runs, not asserted:

- a run against a wrong organization id, so every request 404s: all four per-endpoint
  gates and the checks gate failed, exit 99;
- one virtual user against 20 times the rate it can serve: 480 dropped iterations, that
  gate failed, exit 99;
- a run with one project's task ids corrupted: 4 of 574 checks failed, 99.30%, which the
  earlier `rate>0.99` gate passed and `rate==1` fails.

The two runs recorded in the load report passed all ten gates at 100% of checks and 0
dropped iterations, with every p95 under its bound.

## What the milestone does not establish

| Not measured                                      | Why                                                                                     | Recorded in              |
| ------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------ |
| Any production number                             | Every measurement is local: one machine, one process, a seeded dataset                   | All three pages          |
| Database pool waits                               | `pg.Pool.waitingCount` exists only inside the process and no endpoint exposes it         | Load baseline            |
| A finished export                                 | No Cloudinary account, so no upload completed and end-to-end export time is unknown      | Load baseline, export memory |
| Export memory including driver buffers            | The probe generates rows in process instead of reading them                              | Export memory            |
| Concurrent exports                                | One measurement per process, so the figures are per export                              | Export memory            |
| 10x load                                          | One vCPU and 2 GB; the run shows a sustainable rate, not a ceiling                       | Load baseline            |
| Cache hit rate, and cold-cache latency            | Both are cached for 30s and both still read PostgreSQL on a miss, and task updates invalidate the board's project tag, so neither figure is pure. The split was not measured | Load baseline            |
| Title search                                      | Unanchored `ILIKE`, needs `pg_trgm`; not measured, so no index was added                 | Query plans              |
| Board ordering cost at a larger board             | The sort happens in memory and no index removes it while the query has no `LIMIT`         | Query plans              |
| Plan choice for a tenant holding a small share    | The dataset gives one tenant 94% of the rows; the ratios travel, the milliseconds do not | Query plans              |
| Readiness when Postgres is unavailable            | Only Redis was stopped for that test                                                     | Load baseline            |
| Production authorization error rate               | No production telemetry                                                                  | Architecture note        |
| Duplicate side-effect rate, eviction backlog, cron overlap | No production telemetry                                                          | Architecture note        |

One measured failure is worth keeping visible here because nothing in milestone 4 fixed it:
with Redis stopped, `GET /health` never answered, still open when curl gave up at 20s, and
the next request after Redis returned was 200. The mechanism is in
[`src/health/health.controller.ts`](../src/health/health.controller.ts), where the Prisma
ping passes a 5000 ms timeout and the Redis ping passes none, and in
[`src/health/redis.health.ts`](../src/health/redis.health.ts), which awaits the client's own
`ping()`. A readiness probe that waits on the client's reconnect cannot drain an unhealthy
instance. That is a separate change, not part of this milestone. It was made afterwards:
`/health` now fails fast when Redis is not ready, a dependency-free `/health/live` exists, and
the note under "Dependency availability" in [the load baseline](load-baseline.md) records it.

## Dependency on issue 329

The load figures and the request-path table above come from issue 329. Its pull request
(#351) merged into `dev` as `5575b78` on 2026-12-30, so the profile, the seed, the sampler
and the load report this page cites are on `dev`.

The other two measurements do not depend on it: the query plans were taken on PostgreSQL
19.0 with the Appendix A dataset, and export memory on generated rows, both before 329
landed. They also do not share its data. The load baseline seeds 40 projects and 20,000
tasks, which is far too small to choose a plan at the volume the plan measurements use, and
[`query-plans.md`](./query-plans.md) now says so instead of saying that 329 had not run.

One gap follows from the order the work landed in: the load profile exercises project list,
board, task update and export enqueue. It does not exercise the activity list or the admin
platform stats, which is where the plan measurements show the largest gain. So the load
baseline does not confirm that gain end to end; the plans do.

## Verification

| Check                                                  | Result                                                                                                                                                                                                                       |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every figure in this page                              | Read from the page it links to and typed once. The three gate runs that no page records are cited as the `LOAD-329` commit that produced them                                                                                 |
| Load figures against raw k6 output                     | Not verified: the two run logs are not in the repository and no k6 run was repeated while writing this. The values are the ones `load-baseline.md` records                                                                    |
| Request-path and tenant-boundary diagrams              | Read against `src/main.ts`, `src/app.module.ts`, `src/cache/interceptors/cache.interceptor.ts`, `src/cache/utils/cache.utils.ts`, `src/projects/projects.controller.ts`, `src/realtime/realtime.gateway.ts`, `src/queue/queue.module.ts`, `src/prisma/prisma.service.ts` and `src/health/health.controller.ts`. No change was needed |
| The health finding's mechanism                         | Confirmed in the two health files named above: a 5000 ms timeout on the Prisma ping, none on the Redis ping, and an awaited client `ping()`                                                                                   |
| Indexes named above                                    | Present in `prisma/schema.prisma` and `prisma/migrations/20261229203000_add_query_plan_indexes/migration.sql`; both dropped indexes are absent from the schema                                                                |
| Markdown formatting                                    | The repository checks nothing on markdown: `.prettierignore` excludes `*.md`, so `format:check` does not cover these files, and no workflow reads them. Fenced blocks, table column counts and relative links were checked by script, and the page was parsed as GitHub-flavoured markdown to confirm every table becomes a table |
| GitHub rendering                                       | Read from GitHub's own rendering of the pushed head `38f9c02`: six tables render as tables, and the diagram is recognised as a mermaid block with the raw code kept in a `pre lang="mermaid"` inside GitHub's render container. The corrections in this patch change text, not structure |
| The six review findings                                | Each checked against the code at head before correcting it: the count pair against `query-plans.md`, the sampler interval in `load/sample.mjs`, `EXPORT_MAX_ROWS` in `export-batching.ts`, the projects report in `export.processor.ts`, `REQUIRED_CONFIG_KEYS` and `validateConfig`, and the board's project tag against `invalidateProjectCache`. Two of them were also wrong in `load-baseline.md` and are corrected there |

No source or test file changed with this note.
