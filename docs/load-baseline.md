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

`node load/seed.mjs` produced 21 users, 1 organization, 2 teams, 40 projects and 20,000
tasks in 4.4s. Each project holds 500 tasks spread over 120 days, with 40% TODO, 25%
IN_PROGRESS, 15% IN_REVIEW, 20% DONE, a third of them assigned.

## Profile

Four scenarios at constant arrival rate, 60s each, run together: project list 4/s, board
3/s, task update 2/s, export enqueue 0.5/s — 8.9 requests/second, 594 requests per run.
All VUs authenticated as seeded users; each VU presents its own client identity, so the
100-request/minute throttler does not shape the run (see `load/README.md`).

## Results

Two consecutive runs of the same profile:

| Endpoint | Run | Requests | p50 | p95 | p99 | Error rate |
| --- | --- | --- | --- | --- | --- | --- |
| Project list (`GET …/projects`) | 1 | 241 | 4.7 ms | 14.3 ms | 40.7 ms | 0% |
| | 2 | 241 | 4.1 ms | 15.0 ms | 25.8 ms | 0% |
| Board (`GET …/projects/:id/board`) | 1 | 181 | 18.6 ms | 39.3 ms | 75.1 ms | 0% |
| | 2 | 181 | 18.4 ms | 32.4 ms | 51.3 ms | 0% |
| Task update (`PATCH …/tasks/:id`) | 1 | 121 | 18.2 ms | 41.7 ms | 74.5 ms | 0% |
| | 2 | 121 | 18.7 ms | 39.8 ms | 41.3 ms | 0% |
| Export enqueue (`POST …/export`) | 1 | 31 | 20.8 ms | 32.4 ms | 57.1 ms | 0% |
| | 2 | 31 | 15.6 ms | 29.9 ms | 32.3 ms | 0% |
| **All** | 1 | 594 | 13.8 ms | 54.3 ms | 340.5 ms | 0% |
| | 2 | 594 | 13.7 ms | 49.6 ms | 191.4 ms | 0% |

Reproducibility: both runs completed the same 594 requests at 8.9/s with zero failures,
and every p95 is within 7 ms of the other run. The p99 of the mixed set moves more (340 ms
vs 191 ms) — that is one slow request out of 594, not a stable tail.

Sampled once a second for the 139s that covered both runs (`load/sample.mjs`):

| Metric | Result |
| --- | --- |
| Redis latency (PING round trip) | p50 0.38 ms, p95 1.13 ms, max 2.42 ms |
| DB connections in use (active / total) | max 1 active, max 6 total, pool max 10 |
| Export queue depth | max waiting 0, max active 1 |
| Export queue age (enqueue → start) | never above 0: no job waited |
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
- **Cold-cache reads.** Project list and board are cached for 30s per team, so their
  numbers are the Redis path. The database read path for those two endpoints was not
  isolated; the uncached write path is the task update row.

## Dependency availability

`GET /health` with Redis stopped: no response at all — the request was still open when
curl gave up at 20s, and it did not return 503. With Redis back, the next request was
200 again. So readiness does not fail fast when Redis is unavailable: a client polling
`/health` cannot tell "dependency down" from "API hung". Postgres was not stopped for the
same test.

This is the one thing in this baseline worth acting on separately: the health check's
Redis ping waits on the client's reconnect instead of bounding itself, which is the
difference between a load balancer draining an unhealthy instance and it holding traffic
on one that cannot serve.
