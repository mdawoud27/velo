/**
 * Load profile for the four endpoints issue #329 names: project list, project board,
 * task update, and export enqueue.
 *
 *   k6 run load/k6/profile.js                       # all four, mixed
 *   k6 run -e LOAD_SCENARIO=board load/k6/profile.js # one endpoint on its own
 *
 * The dataset comes from `load/seed.mjs` (load/.data/dataset.json). Set LOAD_DATASET to
 * point somewhere else. Durations and rates are overridable with LOAD_DURATION (k6
 * duration string, default 60s) and LOAD_RATE_SCALE (multiplier on every rate).
 * LOAD_MAX_VUS caps the executor's VU ceiling; lowering it under the rate is how the
 * dropped-iteration gate is exercised (see load/README.md).
 *
 * Client identity: the API throttles at 100 requests per minute per client identity
 * (`src/app.module.ts`). Every VU therefore presents its own X-Forwarded-For, which the
 * app honours only behind a trusted proxy (`NODE_ENV=production`). See load/README.md.
 */
import http from 'k6/http';
import { check } from 'k6';
import { Trend } from 'k6/metrics';

const dataset = JSON.parse(open(__ENV.LOAD_DATASET || '../.data/dataset.json'));

const BASE_URL = __ENV.LOAD_BASE_URL || dataset.baseUrl;
const DURATION = __ENV.LOAD_DURATION || '60s';
const SCALE = Number(__ENV.LOAD_RATE_SCALE || 1);
const SCENARIO = __ENV.LOAD_SCENARIO || 'all';
/** Caps the executor's VU ceiling, so the dropped-iteration gate can be exercised. */
const MAX_VUS = Number(__ENV.LOAD_MAX_VUS || 0);

// Rate per second for each endpoint at SCALE=1. The mix is a small team's traffic:
// reads outnumber writes, and an export is a rare, deliberate action.
const RATES = { list: 4, board: 3, update: 2, export: 0.5 };

const exportWait = new Trend('export_enqueue_duration', true);

const scenario = (rate, exec, extra = {}) => ({
  executor: 'constant-arrival-rate',
  rate: Math.max(1, Math.round(rate * SCALE * 60)),
  timeUnit: '1m',
  duration: DURATION,
  preAllocatedVUs: Math.min(MAX_VUS || Infinity, Math.max(2, Math.ceil(rate * 2))),
  maxVUs: MAX_VUS || Math.max(10, Math.ceil(rate * 10)),
  exec,
  gracefulStop: '5s',
  ...extra,
});

const scenarios = {};
if (SCENARIO === 'all' || SCENARIO === 'list')
  scenarios.list = scenario(RATES.list, 'listProjects');
if (SCENARIO === 'all' || SCENARIO === 'board') scenarios.board = scenario(RATES.board, 'board');
if (SCENARIO === 'all' || SCENARIO === 'update')
  scenarios.update = scenario(RATES.update, 'updateTask');
if (SCENARIO === 'all' || SCENARIO === 'export')
  scenarios.export = scenario(RATES.export, 'enqueueExport');

/**
 * Guardrails, not targets: a run that crosses one of these is not a baseline.
 *
 * `dropped_iterations` is the one that catches a run which could not keep up: a
 * constant-arrival-rate executor drops iterations when it runs out of VUs instead of
 * failing, so without it a saturated run passes on the HTTP metrics alone. `checks` is
 * zero-tolerance (`rate==1`): one 200 with a wrong body fails the run, which is what
 * load/README.md and docs/load-baseline.md say it does. Failure and latency are per
 * endpoint, so a
 * low-volume endpoint cannot hide inside the mixed rate: export is 30 of 570
 * scheduled requests, where five failures is 17% of that endpoint and under 1% overall.
 */
const ENDPOINTS = {
  list: { tag: 'project-list', p95: 1500 },
  board: { tag: 'project-board', p95: 2500 },
  update: { tag: 'task-update', p95: 1500 },
  export: { tag: 'export-enqueue', p95: 1500 },
};

const thresholds = {
  dropped_iterations: ['count==0'],
  checks: ['rate==1'],
};

for (const [key, { tag, p95 }] of Object.entries(ENDPOINTS)) {
  if (!scenarios[key]) continue;
  thresholds[`http_req_failed{endpoint:${tag}}`] = ['rate<0.01'];
  thresholds[`http_req_duration{endpoint:${tag}}`] = [`p(95)<${p95}`];
}

export const options = {
  scenarios,
  thresholds,
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max', 'count'],
};

/** Each VU gets its own client identity, so one VU cannot exhaust another's budget. */
function clientIp() {
  return `10.42.${Math.floor((__VU - 1) / 250)}.${((__VU - 1) % 250) + 1}`;
}

function headers(token) {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'X-Forwarded-For': clientIp(),
  };
}

export function setup() {
  const tokens = [];
  for (const user of dataset.users) {
    const response = http.post(
      `${BASE_URL}/api/v1/auth/login`,
      JSON.stringify({ email: user.email, password: user.password }),
      { headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.0.1' } },
    );
    if (response.status !== 200 && response.status !== 201) {
      throw new Error(`login failed for ${user.email}: ${response.status} ${response.body}`);
    }
    const body = response.json();
    const token = body?.data?.accessToken ?? body?.accessToken;
    if (!token) throw new Error(`login for ${user.email} returned no access token`);
    tokens.push({ token, teamIndex: user.teamIndex });
  }
  return { tokens };
}

function actor(data) {
  return data.tokens[(__VU - 1) % data.tokens.length];
}

/** The team a request should address: the one the acting user belongs to. */
function teamFor(data) {
  const { teamIndex } = actor(data);
  const projects = dataset.projects.filter((project) => project.teamIndex === teamIndex);
  return {
    teamId: dataset.teams[teamIndex].id,
    projects,
    project: projects[Math.floor(Math.random() * projects.length)],
  };
}

export function listProjects(data) {
  const { teamId } = teamFor(data);
  const response = http.get(
    `${BASE_URL}/api/v1/organizations/${dataset.orgId}/teams/${teamId}/projects?page=1&limit=20`,
    { headers: headers(actor(data).token), tags: { endpoint: 'project-list' } },
  );
  check(response, { 'list 200': (r) => r.status === 200 });
}

export function board(data) {
  const { teamId, project } = teamFor(data);
  const response = http.get(
    `${BASE_URL}/api/v1/organizations/${dataset.orgId}/teams/${teamId}/projects/${project.id}/board`,
    { headers: headers(actor(data).token), tags: { endpoint: 'project-board' } },
  );
  check(response, { 'board 200': (r) => r.status === 200 });
}

export function updateTask(data) {
  const { teamId, project } = teamFor(data);
  const taskIds = dataset.taskIdsByProject[project.id];
  const taskId = taskIds[Math.floor(Math.random() * taskIds.length)];
  const priority = Math.random() < 0.5 ? 'HIGH' : 'MEDIUM';
  const response = http.patch(
    `${BASE_URL}/api/v1/organizations/${dataset.orgId}/teams/${teamId}/projects/${project.id}/tasks/${taskId}`,
    JSON.stringify({ priority }),
    { headers: headers(actor(data).token), tags: { endpoint: 'task-update' } },
  );
  check(response, { 'update 200': (r) => r.status === 200 });
}

export function enqueueExport(data) {
  const { teamId, project } = teamFor(data);
  const response = http.post(
    `${BASE_URL}/api/v1/organizations/${dataset.orgId}/teams/${teamId}/projects/${project.id}/export`,
    null,
    { headers: headers(actor(data).token), tags: { endpoint: 'export-enqueue' } },
  );
  exportWait.add(response.timings.duration);
  check(response, { 'export accepted': (r) => r.status === 200 || r.status === 201 });
}
