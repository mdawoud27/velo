import { INestApplication } from '@nestjs/common';
import { ProjectStatus, TaskStatus } from '@prisma/client';
import request from 'supertest';
import { createTestApp } from './support/test-app';
import { PrismaService } from 'src/prisma/prisma.service';
import { RedisService } from 'src/redis/redis.service';
import { resetDatabase } from './support/db.helper';
import { createUser } from './support/factories/user.factory';
import { createOrganization } from './support/factories/organization.factory';
import { createTeam } from './support/factories/team.factory';
import { createProject } from './support/factories/project.factory';
import { createTask } from './support/factories/task.factory';
import { getAuthHeader } from './support/auth.helper';
import { ActivityService } from 'src/activity/activity.service';
import { LoggerService } from 'src/logger/logger.service';

/**
 * The filtering and ordering semantics behind the indexes in docs/query-plans.md.
 * A change to a where clause or an orderBy in the list services, or a change to the
 * indexes they rely on, should fail here.
 *
 * Plans are not asserted: the test database holds a handful of rows, so the planner
 * legitimately ignores these indexes. The plan evidence lives in the note.
 */
describe('Query filter and ordering semantics (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: RedisService;

  const BASE = new Date('2026-01-01T00:00:00.000Z');
  const at = (minutes: number): Date => new Date(BASE.getTime() + minutes * 60_000);

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
  });

  beforeEach(async () => {
    await resetDatabase(prisma, redis);
  });

  afterAll(async () => {
    await app.close();
  });

  async function setup() {
    const user = await createUser(prisma);
    const org = await createOrganization(prisma, user.id);
    const team = await createTeam(prisma, org.id, user.id);
    const headers = await getAuthHeader(app, user, { orgId: org.id, role: 'OWNER' });
    return { user, org, team, headers };
  }

  const projectsUrl = (orgId: string, teamId: string) =>
    `/api/v1/organizations/${orgId}/teams/${teamId}/projects`;

  const tasksUrl = (orgId: string, teamId: string, projectId: string) =>
    `${projectsUrl(orgId, teamId)}/${projectId}/tasks`;

  const commentsUrl = (orgId: string, teamId: string, projectId: string, taskId: string) =>
    `${tasksUrl(orgId, teamId, projectId)}/${taskId}/comments`;

  describe('project list', () => {
    it('orders by createdAt descending, hides soft-deleted projects, and pages', async () => {
      const { user, org, team, headers } = await setup();
      const otherTeam = await createTeam(prisma, org.id, user.id);

      await createProject(prisma, team.id, undefined, { name: 'oldest', createdAt: at(1) });
      await createProject(prisma, team.id, undefined, { name: 'middle', createdAt: at(2) });
      await createProject(prisma, team.id, undefined, { name: 'newest', createdAt: at(3) });
      await createProject(prisma, team.id, undefined, {
        name: 'soft-deleted',
        createdAt: at(4),
        deletedAt: at(5),
      });
      await createProject(prisma, otherTeam.id, undefined, {
        name: 'other team',
        createdAt: at(6),
      });

      const first = await request(app.getHttpServer())
        .get(`${projectsUrl(org.id, team.id)}?limit=2&page=1`)
        .set(headers)
        .expect(200);

      expect(first.body.data.map((p: { name: string }) => p.name)).toEqual(['newest', 'middle']);
      expect(first.body.meta).toMatchObject({
        total: 3,
        page: 1,
        limit: 2,
        totalPages: 2,
        hasNextPage: true,
        hasPreviousPage: false,
      });

      const second = await request(app.getHttpServer())
        .get(`${projectsUrl(org.id, team.id)}?limit=2&page=2`)
        .set(headers)
        .expect(200);

      expect(second.body.data.map((p: { name: string }) => p.name)).toEqual(['oldest']);
      expect(second.body.meta.hasNextPage).toBe(false);
    });

    it('filters by status without losing the order', async () => {
      const { org, team, headers } = await setup();
      await createProject(prisma, team.id, undefined, {
        name: 'active-old',
        status: ProjectStatus.ACTIVE,
        createdAt: at(1),
      });
      await createProject(prisma, team.id, undefined, {
        name: 'active-new',
        status: ProjectStatus.ACTIVE,
        createdAt: at(2),
      });
      await createProject(prisma, team.id, undefined, {
        name: 'archived',
        status: ProjectStatus.ARCHIVED,
        createdAt: at(3),
      });

      const res = await request(app.getHttpServer())
        .get(`${projectsUrl(org.id, team.id)}?status=ACTIVE`)
        .set(headers)
        .expect(200);

      expect(res.body.data.map((p: { name: string }) => p.name)).toEqual([
        'active-new',
        'active-old',
      ]);
      expect(res.body.meta.total).toBe(2);
    });
  });

  describe('task list', () => {
    it('filters by status, orders newest first, and excludes deleted and other projects', async () => {
      const { user, org, team, headers } = await setup();
      const project = await createProject(prisma, team.id);
      const otherProject = await createProject(prisma, team.id);
      const creatorId = user.id;

      for (let i = 1; i <= 5; i += 1) {
        await createTask(prisma, project.id, creatorId, {
          title: `todo-${i}`,
          status: TaskStatus.TODO,
          createdAt: at(i),
        });
      }
      await createTask(prisma, project.id, creatorId, {
        title: 'done',
        status: TaskStatus.DONE,
        createdAt: at(10),
      });
      await createTask(prisma, project.id, creatorId, {
        title: 'soft-deleted',
        status: TaskStatus.TODO,
        createdAt: at(11),
        deletedAt: at(12),
      });
      await createTask(prisma, otherProject.id, creatorId, {
        title: 'other project',
        status: TaskStatus.TODO,
        createdAt: at(13),
      });

      const first = await request(app.getHttpServer())
        .get(`${tasksUrl(org.id, team.id, project.id)}?status=TODO&limit=3&page=1`)
        .set(headers)
        .expect(200);

      expect(first.body.data.map((t: { title: string }) => t.title)).toEqual([
        'todo-5',
        'todo-4',
        'todo-3',
      ]);
      expect(first.body.meta).toMatchObject({ total: 5, totalPages: 2, hasNextPage: true });

      const second = await request(app.getHttpServer())
        .get(`${tasksUrl(org.id, team.id, project.id)}?status=TODO&limit=3&page=2`)
        .set(headers)
        .expect(200);

      expect(second.body.data.map((t: { title: string }) => t.title)).toEqual(['todo-2', 'todo-1']);
      expect(second.body.meta.hasNextPage).toBe(false);
    });
  });

  describe('comment list', () => {
    it('orders oldest first and excludes soft-deleted comments', async () => {
      const { user, org, team, headers } = await setup();
      const project = await createProject(prisma, team.id);
      const authorId = user.id;
      const task = await createTask(prisma, project.id, authorId);

      for (const [body, minute] of [
        ['first', 1],
        ['second', 2],
        ['third', 3],
      ] as const) {
        await prisma.comment.create({
          data: { body, taskId: task.id, authorId, createdAt: at(minute) },
        });
      }
      await prisma.comment.create({
        data: {
          body: 'deleted',
          taskId: task.id,
          authorId,
          createdAt: at(4),
          deletedAt: at(5),
        },
      });

      const first = await request(app.getHttpServer())
        .get(`${commentsUrl(org.id, team.id, project.id, task.id)}?limit=2&page=1`)
        .set(headers)
        .expect(200);

      expect(first.body.data.map((c: { body: string }) => c.body)).toEqual(['first', 'second']);
      expect(first.body.meta.total).toBe(3);

      const second = await request(app.getHttpServer())
        .get(`${commentsUrl(org.id, team.id, project.id, task.id)}?limit=2&page=2`)
        .set(headers)
        .expect(200);

      expect(second.body.data.map((c: { body: string }) => c.body)).toEqual(['third']);
    });
  });

  describe('activity list', () => {
    // ActivityService is stubbed in the e2e app because it logs on every request, so
    // the list is exercised through a real instance built on the same PrismaService.
    const activity = () =>
      new ActivityService(prisma, { error: jest.fn() } as unknown as LoggerService);

    async function seedActivity() {
      const { user, org } = await setup();
      const otherUser = await createUser(prisma);
      const otherOrg = await createOrganization(prisma, otherUser.id);
      const team = await createTeam(prisma, org.id, user.id);
      const project = await createProject(prisma, team.id);
      const otherProject = await createProject(prisma, team.id);

      const row = (
        action: string,
        orgId: string,
        projectId: string,
        actorId: string,
        minute: number,
      ) =>
        prisma.activityLog.create({
          data: {
            action,
            entityType: 'Task',
            entityId: 'entity',
            actorId,
            orgId,
            projectId,
            createdAt: at(minute),
          },
        });

      await row('oldest', org.id, project.id, user.id, 1);
      await row('middle', org.id, project.id, user.id, 2);
      await row('newest', org.id, project.id, otherUser.id, 3);
      await row('other project', org.id, otherProject.id, user.id, 4);
      await row('other org', otherOrg.id, otherProject.id, otherUser.id, 5);

      return { user, org, project, otherProject };
    }

    it('scopes to the org and returns newest first', async () => {
      const { user, org } = await seedActivity();

      const result = await activity().listActivityLogs({
        page: 1,
        limit: 3,
        orgId: org.id,
        requesterId: user.id,
      });

      expect(result.data.map((row) => row.action)).toEqual(['other project', 'newest', 'middle']);
      expect(result.meta).toMatchObject({
        total: 4,
        page: 1,
        limit: 3,
        totalPages: 2,
        hasNextPage: true,
        hasPreviousPage: false,
      });
    });

    it('narrows to a project and pages without repeating a row', async () => {
      const { user, org, project } = await seedActivity();

      const first = await activity().listActivityLogs({
        page: 1,
        limit: 2,
        orgId: org.id,
        projectId: project.id,
        requesterId: user.id,
      });
      const second = await activity().listActivityLogs({
        page: 2,
        limit: 2,
        orgId: org.id,
        projectId: project.id,
        requesterId: user.id,
      });

      expect(first.data.map((row) => row.action)).toEqual(['newest', 'middle']);
      expect(first.meta).toMatchObject({ total: 3, totalPages: 2, hasNextPage: true });
      expect(second.data.map((row) => row.action)).toEqual(['oldest']);
      expect(second.meta.hasNextPage).toBe(false);
    });
  });

  describe('indexes', () => {
    it('has the indexes the measurements justify and not the ones they replaced', async () => {
      const expected = [
        'ActivityLog_orgId_createdAt_idx',
        'ActivityLog_orgId_projectId_createdAt_idx',
        'Task_projectId_status_deletedAt_createdAt_idx',
      ];
      const replaced = ['ActivityLog_projectId_idx', 'Task_projectId_idx'];

      const rows = await prisma.$queryRaw<{ indexname: string }[]>`
        SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public'
          AND indexname = ANY(${[...expected, ...replaced]}::text[])
      `;
      const present = rows.map((row) => row.indexname).sort();

      expect(present).toEqual(expected.sort());
    });
  });
});
