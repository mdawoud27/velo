#!/usr/bin/env node
/**
 * Samples the things k6 cannot see while a load run is in flight.
 *
 *   node load/sample.mjs --out load/.data/samples.jsonl
 *
 * Once a second it records, as one JSON line:
 *
 *   redisPingMs     round-trip of PING from this host (the app's Redis latency)
 *   db              connections to the load database from pg_stat_activity
 *   exportQueue     waiting/active/delayed/failed counts, and the age of the oldest
 *                   waiting job (enqueue -> now)
 *   rssMb           resident set of the API process, which is also the export worker
 *                   (the Dockerfile starts a single `node dist/src/main.js`)
 *
 * Ctrl-C stops it and writes `<out>.summary.json` with the percentiles and peaks.
 *
 * DB pool *waits* are not in here: `pg.Pool.waitingCount` exists only inside the API
 * process and no endpoint exposes it, so the run records connection occupancy instead.
 * See docs/load-baseline.md.
 */
import { createRequire } from 'node:module';
import { appendFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { Redis } = require('ioredis');
const { Client } = require('pg');

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
};

const OUT = arg('out', join(here, '.data', 'samples.jsonl'));
const INTERVAL = Number(arg('interval', 1000));
const DATABASE_URL = process.env.DATABASE_URL;
const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
const QUEUE = process.env.LOAD_QUEUE ?? 'export-queue';

if (!DATABASE_URL) {
  console.error('DATABASE_URL must be set');
  process.exit(2);
}

const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 2 });
const db = new Client({ connectionString: DATABASE_URL });
const samples = [];

/** The API process: the only node process running the built server. */
function apiPid() {
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const cmd = readFileSync(`/proc/${entry}/cmdline`, 'utf8');
      if (cmd.includes('dist/src/main.js')) return Number(entry);
    } catch {
      // the process exited while we looked at it
    }
  }
  return null;
}

function rssMb(pid) {
  if (!pid) return null;
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = /VmRSS:\s+(\d+) kB/.exec(status);
    return match ? Math.round((Number(match[1]) / 1024) * 10) / 10 : null;
  } catch {
    return null;
  }
}

async function oldestWaitingAgeMs() {
  const id = await redis.lindex(`bull:${QUEUE}:wait`, 0);
  if (!id) return null;
  const timestamp = await redis.hget(`bull:${QUEUE}:${id}`, 'timestamp');
  if (!timestamp) return null;
  return Date.now() - Number(timestamp);
}

async function sample() {
  const started = process.hrtime.bigint();
  await redis.ping();
  const redisPingMs = Number(process.hrtime.bigint() - started) / 1e6;

  const [waiting, active, delayed, failed, ageMs] = await Promise.all([
    redis.llen(`bull:${QUEUE}:wait`),
    redis.llen(`bull:${QUEUE}:active`),
    redis.zcard(`bull:${QUEUE}:delayed`),
    redis.zcard(`bull:${QUEUE}:failed`),
    oldestWaitingAgeMs(),
  ]);

  const connections = await db.query(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE state = 'active')::int AS active,
            count(*) FILTER (WHERE state = 'idle')::int AS idle
       FROM pg_stat_activity WHERE datname = current_database()`,
  );

  return {
    ts: Date.now(),
    redisPingMs: Math.round(redisPingMs * 100) / 100,
    db: connections.rows[0],
    exportQueue: { waiting, active, delayed, failed, oldestWaitingAgeMs: ageMs },
    rssMb: rssMb(apiPid()),
  };
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[index];
}

function summarise() {
  const ping = samples.map((s) => s.redisPingMs).filter((v) => typeof v === 'number');
  const rss = samples.map((s) => s.rssMb).filter((v) => typeof v === 'number');
  const ages = samples.map((s) => s.exportQueue.oldestWaitingAgeMs).filter((v) => v !== null);
  const waiting = samples.map((s) => s.exportQueue.waiting);
  const active = samples.map((s) => s.exportQueue.active);
  const dbActive = samples.map((s) => s.db.active);
  const dbTotal = samples.map((s) => s.db.total);
  const round = (v) => (v === null ? null : Math.round(v * 100) / 100);

  return {
    samples: samples.length,
    windowMs: samples.length ? samples[samples.length - 1].ts - samples[0].ts : 0,
    redisPingMs: {
      p50: round(percentile(ping, 50)),
      p95: round(percentile(ping, 95)),
      max: round(ping.length ? Math.max(...ping) : null),
    },
    dbConnections: {
      maxActive: dbActive.length ? Math.max(...dbActive) : null,
      maxTotal: dbTotal.length ? Math.max(...dbTotal) : null,
    },
    exportQueue: {
      maxWaiting: waiting.length ? Math.max(...waiting) : null,
      maxActive: active.length ? Math.max(...active) : null,
      maxOldestWaitingAgeMs: ages.length ? Math.max(...ages) : null,
      samplesWithWaiting: waiting.filter((v) => v > 0).length,
    },
    apiRssMb: {
      baseline: rss.length ? rss[0] : null,
      peak: rss.length ? Math.max(...rss) : null,
    },
  };
}

let timer;
async function main() {
  await db.connect();
  appendFileSync(OUT, '');
  const tick = async () => {
    try {
      const row = await sample();
      samples.push(row);
      appendFileSync(OUT, `${JSON.stringify(row)}\n`);
    } catch (error) {
      appendFileSync(OUT, `${JSON.stringify({ ts: Date.now(), error: String(error) })}\n`);
    }
  };
  await tick();
  timer = setInterval(tick, INTERVAL);

  const stop = async () => {
    clearInterval(timer);
    const summary = summarise();
    writeFileSync(`${OUT}.summary.json`, `${JSON.stringify(summary, null, 2)}\n`);
    console.log(JSON.stringify(summary, null, 2));
    await redis.quit();
    await db.end();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch(async (error) => {
  console.error(error);
  await redis.quit().catch(() => {});
  await db.end().catch(() => {});
  process.exit(1);
});
