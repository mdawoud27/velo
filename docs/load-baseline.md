# Local load and dependency baseline

Measured 2026-12-30 with the profile in `load/`. This records what the local environment
actually produced. It is a baseline, not a claim that anything got faster: no application
code changed in this measurement.

## Environment

One machine, and the numbers only mean something with it in view:

| | |
| --- | --- |
| CPU / RAM | 1 vCPU, 2 GB |
| Node | 22.24.0, one `node dist/src/main.js` process (API and export worker together) |
| PostgreSQL | 16.16, default pool (`pg.Pool` max 10) |
| Redis | 7.4.1, no persistence |
| k6 | v2.4.0, run from the same machine as the API |
| API mode | `NODE_ENV=production` so `trust proxy` honours the profile's per-VU `X-Forwarded-For` |

## Dataset

`node load/seed.mjs` (against `LOAD_DATABASE_URL`) produced 21 users, 1 organization, 2 teams, 40 projects and 20,000
tasks in 4.4s. Each project holds 500 tasks spread over 120 days, with 40% TODO, 25%
IN_PROGRESS, 15% IN_REVIEW, 20% DONE, a third of them assigned.

## Profile

Four scenarios at constant arrival rate, 60s each, run together: project list 4/s, board
3/s, task update 2/s, export enqueue 0.5/s: 8.9 requests/second, 594 requests per run.
All VUs authenticated as seeded users; each VU presents its own client identity, so the
100-request/minute throttler does not shape the run (see `load/README.md`).

The run is also gated: it fails on a dropped iteration, on an enabled endpoint's error
rate above 1%, on a failed `check()`, and on a p95 above its endpoint's bound. Both runs
below passed every gate, and the thresholds were evaluated, not skipped.

## Results

Two consecutive runs of the same profile:

| Endpoint | Run | Requests | p50 | p95 | p99 | Error rate |
| --- | --- | --- | --- | --- | --- | --- |
| Project list (`GET …/projects`) | 1 | 241 | 4.7 ms | 16.1 ms | 86 ms | 0% |
| | 2 | 241 | 4.1 ms | 13.0 ms | 35 ms | 0% |
| Board (`GET …/projects/:id/board`) | 1 | 181 | 21.1 ms | 45.5 ms | 96 ms | 0% |
| | 2 | 181 | 20.1 ms | 40.9 ms | 62 ms | 0% |
| Task update (`PATCH …/tasks/:id`) | 1 | 121 | 20.8 ms | 56.5 ms | 90 ms | 0% |
| | 2 | 121 | 19.6 ms | 44.9 ms | 55 ms | 0% |
| Export enqueue (`POST …/export`) | 1 | 31 | 21.2 ms | 41.8 ms | 48 ms | 0% |
| | 2 | 31 | 18.8 ms | 28.2 ms | 54 ms | 0% |
| **All** | 1 | 594 | 14.1 ms | 65 ms | 342 ms | 0% |
| | 2 | 594 | 12.9 ms | 48 ms | 341 ms | 0% |

Both runs passed all ten gates the profile evaluates: `dropped_iterations` 0, `checks`
100%, and for each of the four endpoints a failure rate of 0% and a p95 well under its
bound. The gate output is in the run log, not inferred from the table.

Reproducibility: both runs completed the same 594 requests at 8.9/s with zero failures
and zero dropped iterations, and every p95 is within 12 ms of the other run. The p99 of
the mixed set sits at 342 ms and 341 ms, which is the same one slow request in 594
showing up in both runs.

Sampled once a second for the 139s that covered the first pair of runs, at the same rates and against the same dataset (`load/sample.mjs`):

| Metric | Result |
| --- | --- |
| Redis latency (PING round trip) | p50 0.38 ms, p95 1.13 ms, max 2.42 ms |
| DB connections in use (active / total) | max 1 active, max 6 total, pool max 10 |
| Export queue depth | max waiting 0, max active 1 |
| Export queue age (enqueue → start) | never above 0 in any sample: no job was seen waiting |
| API process RSS (also the export worker) | 317.0 MB before the runs, 334.6 MB peak |

Export jobs: 31 enqueued, and the failed count reached 20 by the end of sampling. Every
export fails at the Cloudinary upload (no account configured here) after its two
attempts, so the queue drains as fast as it fills.

## Not measured

- **DB pool waits.** `pg.Pool.waitingCount` exists only inside the API process and no
  endpoint exposes it. What is recorded instead is connection occupancy (above), which
  shows the pool never came close to its maximum. A pool-wait number needs an in-process
  metric, and adding one was out of scope for a measurement change.
- **A finished export.** The worker uploads the workbook to Cloudinary; without a live
  account there is no completed export, so end-to-end export time and the memory a
  finished upload holds are not in this baseline. Enqueue latency, queue depth and worker
  memory during processing are.
- **10x load.** Not attempted. This box has one vCPU and 2 GB; the run shows the profile
  is sustainable at 8.9 requests/second and says nothing about a ceiling.
- **Cold-cache reads and the cache hit rate.** Project list is cached for 30s under the
  team tag, which nothing in this run invalidates, so it is mostly the cache path: it still
  reads PostgreSQL on the first fetch of each key and at each expiry inside the 60s run. The
  board is cached for 30s under the project tag, and every task update in this run
  invalidates that tag (`src/tasks/tasks.service.ts`), so the board figures mix cache hits
  with database reads. The split was not measured for either endpoint, and the database
  read path was not isolated; the uncached write path is the task update row.

## Dependency availability

`GET /health` with Redis stopped: no response at all. The request was still open when
curl gave up at 20s, and it did not return 503. With Redis back, the next request was
200 again. So readiness does not fail fast when Redis is unavailable: a client polling
`/health` cannot tell "dependency down" from "API hung". Postgres was not stopped for the
same test.

This is the one thing in this baseline worth acting on separately: the health check's
Redis ping waits on the client's reconnect instead of bounding itself, which is the
difference between a load balancer draining an unhealthy instance and it holding traffic
on one that cannot serve.

**Fixed after this baseline.** [`src/health/redis.health.ts`](../src/health/redis.health.ts) no
longer issues the ping while the client is not `ready`, and bounds it at 2s when it is, so
`GET /health` answers 503 in about two seconds instead of staying open. A new `GET /health/live`
answers without touching Postgres or Redis, so a liveness probe can tell a dead process from a
dependency outage. `GET /health` keeps its body shape and stays the readiness probe, which is
what the compose health check and the platform probe point at.
