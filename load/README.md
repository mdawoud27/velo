# Load profile

A repeatable baseline for four endpoints: project list, project board, task update, and
export enqueue. The measurements recorded from this profile are in
[`docs/load-baseline.md`](../docs/load-baseline.md).

Nothing here runs in CI. It needs a live API process, PostgreSQL and Redis.

## What it needs

| Piece | Version used for the recorded baseline |
| --- | --- |
| Node | 22.24.0 |
| PostgreSQL | 16 (`postgres:16-alpine` in CI) |
| Redis | 7.4.1 |
| k6 | v2.4.0 (`grafana/k6` release binary) |

Any Postgres 16 and Redis 7 will do. `docker-compose.dev.yml` does not start them; run
them yourself:

```sh
docker run -d --name velo-load-db -p 5432:5432 \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=velo_load postgres:16-alpine
docker run -d --name velo-load-redis -p 6379:6379 redis:7-alpine
```

## Setup

```sh
# 1. Schema on an empty database that only holds load data. The seed truncates it.
export LOAD_DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5432/velo_load"
DATABASE_URL="$LOAD_DATABASE_URL" pnpm prisma db push --accept-data-loss

# 2. Dataset: 20 users + 1 admin, 1 org, 2 teams, 40 projects, 20,000 tasks.
node load/seed.mjs
#    LOAD_USERS, LOAD_PROJECTS, LOAD_TASKS_PER_PROJECT change the shape.
#    It writes load/.data/dataset.json, which the profile reads at init.

# 3. The API. NODE_ENV=production turns on `trust proxy`, which the profile needs (below).
pnpm build
NODE_ENV=production node dist/src/main.js
```

`load/.env.load` is the environment the baseline was run with; copy the keys you need
into `.env`. The app needs the usual required configuration (`src/config/constants`).
Stripe, SMTP and Groq values can be dummy for a load run. The export worker does reach
Cloudinary, which needs a real account to finish an export (see "What is not measured").

The seed only ever runs against a load database. It reads `LOAD_DATABASE_URL` and never
`DATABASE_URL`, refuses to start when that variable is unset, and refuses when
`LOAD_DATABASE_URL` and `DATABASE_URL` name the same host, port and database. A shell
that still exports the application's connection string therefore cannot reach its
`TRUNCATE`.

## Running

```sh
k6 run load/k6/profile.js                          # all four endpoints, mixed, 60s
k6 run -e LOAD_SCENARIO=board load/k6/profile.js    # one endpoint alone
k6 run -e LOAD_DURATION=30s -e LOAD_RATE_SCALE=2 load/k6/profile.js
```

Default mix, per second: list 4, board 3, update 2, export 0.5. `LOAD_RATE_SCALE`
multiplies all four. `LOAD_SCENARIO` takes `all`, `list`, `board`, `update`, `export`.

The run fails, with a non-zero exit, when the executor drops a scheduled iteration (the
profile could not keep up), when any enabled endpoint's error rate passes 1%, when a
`check()` fails, or when an endpoint's p95 passes its bound in the thresholds block. The
thresholds are per endpoint and only for the scenarios the run enables, so a single
endpoint run does not evaluate the other three.

`LOAD_MAX_VUS` caps the executor's VU ceiling. Lowering it under the rate is how the
dropped-iteration gate is exercised, for example
`k6 run -e LOAD_DURATION=5s -e LOAD_RATE_SCALE=20 -e LOAD_MAX_VUS=1 load/k6/profile.js`,
which drops iterations and exits non-zero on purpose.

Sample the things k6 cannot see (Redis latency, DB connections, queue depth and age, API
process memory) in a second terminal, then Ctrl-C it after the run:

```sh
DATABASE_URL=... node load/sample.mjs --out load/.data/samples.jsonl
# writes load/.data/samples-run.jsonl.summary.json on Ctrl-C
```

Run the same profile twice and compare: the recorded baseline did, and the two runs
agree (see the results doc).

## Client identity and the throttler

`src/app.module.ts` throttles at **100 requests per minute per client identity**. A
single-IP load run would measure the throttler instead of the API. Each k6 VU therefore
sends its own `X-Forwarded-For`, which the app honours only when `trust proxy` is set.
That is why the API has to run with `NODE_ENV=production` for a load run. Keep each VU's
request rate under 100/min: at the default mix, 20 VUs carry 8.9 requests/second, which
is about 27/minute per VU.

## What the profile measures, and what it does not

- **Latency and errors**: p50/p95/p99 and error rate per endpoint, from k6.
- **Caching**: project list and board are cached for 30s per team (`@Cache`), so their
  numbers are warm-cache (Redis) numbers. The uncached DB write path is the task update.
  A cold-cache variant needs Redis flushed during the run; it is not part of the default
  profile and no cold numbers are recorded.
- **DB pool waits**: not observable from outside the process. `pg.Pool.waitingCount`
  lives inside the API and no endpoint exposes it, so the sampler records connection
  occupancy from `pg_stat_activity` instead, against the pool's default maximum of 10.
- **Export completion**: the worker uploads the workbook to Cloudinary, so without a live
  account every export ends in `failed` after its two attempts. The profile measures
  enqueue latency and queue depth/age, not a finished export.
