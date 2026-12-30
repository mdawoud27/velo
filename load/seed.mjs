#!/usr/bin/env node
/**
 * Deterministic dataset for the load profile in `load/k6`.
 *
 *   node load/seed.mjs
 *
 * Writes `load/.data/dataset.json`, which the profile reads at init. Everything the
 * profile needs to address the dataset (org, team and project ids, a sample of task
 * ids per project, and the logins) comes from that file, so the profile holds no
 * hard-coded ids.
 *
 * The dataset is fixed in shape: the same LOAD_* settings produce the same row counts
 * and the same distribution every run, because the only randomness is a seeded PRNG.
 * Row ids differ between runs, which is why they are written out rather than derived.
 *
 * The script truncates every table in the target database first, so it reads
 * `LOAD_DATABASE_URL` and never `DATABASE_URL`: a shell that still exports the
 * application's connection string cannot reach the truncate. It also refuses when the
 * two variables name the same database.
 */
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const bcrypt = require('bcryptjs');

const here = dirname(fileURLToPath(import.meta.url));

const USERS = Number(process.env.LOAD_USERS ?? 20);
const PROJECTS = Number(process.env.LOAD_PROJECTS ?? 40);
const TASKS_PER_PROJECT = Number(process.env.LOAD_TASKS_PER_PROJECT ?? 500);
/** Task ids written per project for the update scenario. */
const TASK_IDS_PER_PROJECT = Number(process.env.LOAD_TASK_IDS_PER_PROJECT ?? 50);
const TEAMS = 2;
const PASSWORD = process.env.LOAD_PASSWORD ?? 'LoadTest!2026';
const ADMIN_EMAIL = 'load-admin@velo.test';
const USER_EMAIL = (i) => `load-user-${i}@velo.test`;

/**
 * host:port/database, so two spellings of the same target compare equal: the loopback
 * aliases collapse to one name, the database name loses its slashes, and user info is
 * ignored because the same database reached by another role is still the same database.
 */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function target(url) {
  const parsed = new URL(url);
  const host = LOOPBACK.has(parsed.hostname) ? 'loopback' : parsed.hostname.toLowerCase();
  const database = parsed.pathname.replace(/^\/+/, '').replace(/\/+$/, '');
  return `${host}:${parsed.port || '5432'}/${database}`;
}

const LOAD_DATABASE_URL = process.env.LOAD_DATABASE_URL;
const APP_DATABASE_URL = process.env.DATABASE_URL;

if (!LOAD_DATABASE_URL) {
  console.error(
    'LOAD_DATABASE_URL must be set to the load-test database (see load/README.md).\n' +
      'The seed truncates every table in its target, so it does not fall back to DATABASE_URL.',
  );
  process.exit(2);
}

if (APP_DATABASE_URL && target(APP_DATABASE_URL) === target(LOAD_DATABASE_URL)) {
  console.error(
    `LOAD_DATABASE_URL and DATABASE_URL point at the same database (${target(LOAD_DATABASE_URL)}).\n` +
      'The seed truncates every table in its target; point LOAD_DATABASE_URL at a load-test database.',
  );
  process.exit(2);
}

/** mulberry32: small seeded PRNG, so the dataset is reproducible. */
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const random = prng(329);
const pick = (items) => items[Math.floor(random() * items.length)];

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: LOAD_DATABASE_URL }),
});

async function truncate() {
  const tables = await prisma.$queryRawUnsafe(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`,
  );
  if (tables.length === 0) return;
  const list = tables.map((t) => `"${t.tablename}"`).join(', ');
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
}

async function main() {
  const started = Date.now();
  await truncate();

  const passwordHash = bcrypt.hashSync(PASSWORD, 10);

  const admin = await prisma.user.create({
    data: {
      email: ADMIN_EMAIL,
      name: 'Load Admin',
      password: passwordHash,
      isEmailVerified: true,
      systemRole: 'SUPER_ADMIN',
    },
  });

  const users = [];
  for (let i = 0; i < USERS; i += 1) {
    users.push(
      await prisma.user.create({
        data: {
          email: USER_EMAIL(i),
          name: `Load User ${i}`,
          password: passwordHash,
          isEmailVerified: true,
        },
      }),
    );
  }

  const org = await prisma.organization.create({
    data: { name: 'Load Org', description: 'Dataset for the load profile' },
  });

  await prisma.orgMember.createMany({
    data: [
      { orgId: org.id, userId: admin.id, role: 'OWNER' },
      ...users.map((user) => ({ orgId: org.id, userId: user.id, role: 'MEMBER' })),
    ],
  });

  // Users are split across the teams so a team's project members are a subset of the
  // org, which is what the task-update authorization path checks.
  const teams = [];
  const teamUsers = [];
  for (let t = 0; t < TEAMS; t += 1) {
    const team = await prisma.team.create({
      data: { orgId: org.id, name: `Load Team ${t}` },
    });
    const members = users.filter((_, index) => index % TEAMS === t);
    await prisma.teamMember.createMany({
      data: members.map((user, index) => ({
        teamId: team.id,
        userId: user.id,
        role: index === 0 ? 'LEAD' : 'MEMBER',
      })),
    });
    teams.push(team);
    teamUsers.push(members);
  }

  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const statuses = [
    ...Array(40).fill('TODO'),
    ...Array(25).fill('IN_PROGRESS'),
    ...Array(15).fill('IN_REVIEW'),
    ...Array(20).fill('DONE'),
  ];
  const priorities = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'];
  const tags = ['backend', 'frontend', 'infra', 'design', 'qa', 'docs'];

  const projectIds = [];
  const taskIdsByProject = {};
  let taskCount = 0;

  for (let p = 0; p < PROJECTS; p += 1) {
    const teamIndex = p % TEAMS;
    const team = teams[teamIndex];
    const members = teamUsers[teamIndex];

    const project = await prisma.project.create({
      data: {
        teamId: team.id,
        name: `Load Project ${p}`,
        description: `Project ${p} of the load dataset`,
        deadline: new Date(now + (7 + (p % 30)) * day),
      },
    });
    projectIds.push({ id: project.id, teamId: team.id, teamIndex });

    await prisma.projectMember.createMany({
      data: members.map((user) => ({ projectId: project.id, userId: user.id })),
    });

    const rows = [];
    for (let i = 0; i < TASKS_PER_PROJECT; i += 1) {
      rows.push({
        projectId: project.id,
        title: `Load task ${p}-${i}`,
        description: i % 5 === 0 ? `Description for task ${p}-${i}` : null,
        status: pick(statuses),
        priority: pick(priorities),
        tags: i % 3 === 0 ? [pick(tags), pick(tags)] : [],
        assigneeId: i % 4 === 0 ? pick(members).id : null,
        creatorId: members[0].id,
        dueDate: i % 3 === 0 ? new Date(now - (i % 30) * day) : null,
        // Spread over 120 days, newest first, so the board's createdAt ordering is
        // exercised the way a real project would exercise it.
        createdAt: new Date(now - Math.floor(i / 5) * 60_000 - (p % 5) * day),
      });
    }
    for (let offset = 0; offset < rows.length; offset += 500) {
      await prisma.task.createMany({ data: rows.slice(offset, offset + 500) });
    }
    taskCount += rows.length;

    const sample = await prisma.task.findMany({
      where: { projectId: project.id },
      select: { id: true },
      take: TASK_IDS_PER_PROJECT,
      orderBy: { createdAt: 'desc' },
    });
    taskIdsByProject[project.id] = sample.map((task) => task.id);
  }

  const dataset = {
    generatedAt: new Date().toISOString(),
    baseUrl: process.env.LOAD_BASE_URL ?? 'http://127.0.0.1:3000',
    orgId: org.id,
    admin: { email: ADMIN_EMAIL, password: PASSWORD },
    users: users.map((user, index) => ({
      email: USER_EMAIL(index),
      password: PASSWORD,
      userId: user.id,
      teamIndex: index % TEAMS,
    })),
    teams: teams.map((team, index) => ({ id: team.id, name: team.name, index })),
    projects: projectIds,
    taskIdsByProject,
    counts: {
      users: users.length + 1,
      organizations: 1,
      teams: TEAMS,
      projects: projectIds.length,
      tasks: taskCount,
      projectMembers: PROJECTS * (USERS / TEAMS),
    },
  };

  mkdirSync(join(here, '.data'), { recursive: true });
  writeFileSync(join(here, '.data', 'dataset.json'), JSON.stringify(dataset, null, 2));

  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  console.log(
    `seeded ${dataset.counts.tasks} tasks across ${dataset.counts.projects} projects ` +
      `for ${dataset.counts.users} users in ${elapsed}s -> load/.data/dataset.json`,
  );
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
