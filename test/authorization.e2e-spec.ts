import { INestApplication } from '@nestjs/common';
import { OrgRole, Plan, ProjectStatus } from '@prisma/client';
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

describe('Authorization & Multi-Tenancy (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: RedisService;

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

  async function seedTwoTenants(suffix: string) {
    const userA = await createUser(prisma, { email: `usera-${suffix}@orga.com` });
    const orgA = await createOrganization(prisma, userA.id, { name: `Org A ${suffix}` });
    const teamA = await createTeam(prisma, orgA.id, userA.id, { name: `Team A ${suffix}` });
    const projectA = await createProject(prisma, teamA.id, userA.id, {
      name: `Project A ${suffix}`,
    });
    const headersA = await getAuthHeader(app, userA, { orgId: orgA.id, role: OrgRole.OWNER });

    const userB = await createUser(prisma, { email: `userb-${suffix}@orgb.com` });
    const orgB = await createOrganization(prisma, userB.id, { name: `Org B ${suffix}` });
    const teamB = await createTeam(prisma, orgB.id, userB.id, { name: `Team B ${suffix}` });
    const projectB = await createProject(prisma, teamB.id, userB.id, {
      name: `Project B ${suffix}`,
    });
    const taskB = await createTask(prisma, projectB.id, userB.id);

    return { userA, orgA, teamA, projectA, headersA, userB, orgB, teamB, projectB, taskB };
  }

  it('prevents user in Org A from reading or creating teams in Org B', async () => {
    const { headersA, orgB } = await seedTwoTenants('org-teams');

    const readRes = await request(app.getHttpServer())
      .get(`/api/v1/organizations/${orgB.id}/teams`)
      .set(headersA);
    expect([403, 404]).toContain(readRes.status);

    const createRes = await request(app.getHttpServer())
      .post(`/api/v1/organizations/${orgB.id}/teams`)
      .set(headersA)
      .send({ name: 'Cross-tenant team' });
    expect([403, 404]).toContain(createRes.status);
  });

  it('prevents user in Org A from reading, updating, or deleting Org B teams (including mismatched orgId)', async () => {
    const { headersA, orgA, orgB, teamB } = await seedTwoTenants('team-rw');

    const readRes = await request(app.getHttpServer())
      .get(`/api/v1/organizations/${orgB.id}/teams/${teamB.id}`)
      .set(headersA);
    expect([403, 404]).toContain(readRes.status);

    const mismatchReadRes = await request(app.getHttpServer())
      .get(`/api/v1/organizations/${orgA.id}/teams/${teamB.id}`)
      .set(headersA);
    expect([403, 404]).toContain(mismatchReadRes.status);

    const patchRes = await request(app.getHttpServer())
      .patch(`/api/v1/organizations/${orgA.id}/teams/${teamB.id}`)
      .set(headersA)
      .send({ name: 'Hijacked' });
    expect([403, 404]).toContain(patchRes.status);

    const deleteRes = await request(app.getHttpServer())
      .delete(`/api/v1/organizations/${orgA.id}/teams/${teamB.id}`)
      .set(headersA);
    expect([403, 404]).toContain(deleteRes.status);
  });

  it('prevents user in Org A from reading or writing Org B projects and export status', async () => {
    const { headersA, orgA, teamA, orgB, teamB, projectB } = await seedTwoTenants('project-rw');

    const listRes = await request(app.getHttpServer())
      .get(`/api/v1/organizations/${orgB.id}/teams/${teamB.id}/projects`)
      .set(headersA);
    expect([403, 404]).toContain(listRes.status);

    const getRes = await request(app.getHttpServer())
      .get(`/api/v1/organizations/${orgA.id}/teams/${teamA.id}/projects/${projectB.id}`)
      .set(headersA);
    expect([403, 404]).toContain(getRes.status);

    const patchRes = await request(app.getHttpServer())
      .patch(`/api/v1/organizations/${orgA.id}/teams/${teamA.id}/projects/${projectB.id}`)
      .set(headersA)
      .send({ name: 'Hijacked Project' });
    expect([403, 404]).toContain(patchRes.status);

    const statusRes = await request(app.getHttpServer())
      .patch(`/api/v1/organizations/${orgA.id}/teams/${teamA.id}/projects/${projectB.id}/status`)
      .set(headersA)
      .send({ status: ProjectStatus.ARCHIVED });
    expect([403, 404]).toContain(statusRes.status);

    const exportStatusRes = await request(app.getHttpServer())
      .get(
        `/api/v1/organizations/${orgA.id}/teams/${teamA.id}/projects/${projectB.id}/export/status?jobId=job-1`,
      )
      .set(headersA);
    expect([403, 404]).toContain(exportStatusRes.status);
  });

  it('prevents user in Org A from reading, creating, updating, or deleting Org B tasks', async () => {
    const { headersA, orgA, teamA, projectA, orgB, teamB, projectB, taskB } =
      await seedTwoTenants('task-rw');

    const createRes = await request(app.getHttpServer())
      .post(`/api/v1/organizations/${orgB.id}/teams/${teamB.id}/projects/${projectB.id}/tasks`)
      .set(headersA)
      .send({ title: 'Hacked Task' });
    expect([403, 404]).toContain(createRes.status);

    const readRes = await request(app.getHttpServer())
      .get(
        `/api/v1/organizations/${orgA.id}/teams/${teamA.id}/projects/${projectA.id}/tasks/${taskB.id}`,
      )
      .set(headersA);
    expect([403, 404]).toContain(readRes.status);

    const patchRes = await request(app.getHttpServer())
      .patch(
        `/api/v1/organizations/${orgA.id}/teams/${teamA.id}/projects/${projectA.id}/tasks/${taskB.id}`,
      )
      .set(headersA)
      .send({ title: 'Hijacked Task' });
    expect([403, 404]).toContain(patchRes.status);

    const deleteRes = await request(app.getHttpServer())
      .delete(
        `/api/v1/organizations/${orgA.id}/teams/${teamA.id}/projects/${projectA.id}/tasks/${taskB.id}`,
      )
      .set(headersA);
    expect([403, 404]).toContain(deleteRes.status);
  });

  it('prevents user in Org A from reading or creating comments in Org B', async () => {
    const { headersA, orgB, teamB, projectB, taskB } = await seedTwoTenants('comments-rw');

    const readRes = await request(app.getHttpServer())
      .get(
        `/api/v1/organizations/${orgB.id}/teams/${teamB.id}/projects/${projectB.id}/tasks/${taskB.id}/comments`,
      )
      .set(headersA);
    expect([403, 404]).toContain(readRes.status);

    const createRes = await request(app.getHttpServer())
      .post(
        `/api/v1/organizations/${orgB.id}/teams/${teamB.id}/projects/${projectB.id}/tasks/${taskB.id}/comments`,
      )
      .set(headersA)
      .send({ body: 'Cross-tenant comment' });
    expect([403, 404]).toContain(createRes.status);
  });

  it('rejects billing operations for non-members, missing org context, and non-OWNER roles', async () => {
    const owner = await createUser(prisma, { email: 'billing-owner@orga.com' });
    const member = await createUser(prisma, { email: 'billing-member@orga.com' });
    const admin = await createUser(prisma, { email: 'billing-admin@orga.com' });
    const outsider = await createUser(prisma, { email: 'billing-outsider@orgb.com' });
    const org = await createOrganization(prisma, owner.id, { name: 'Billing Org' });

    await prisma.orgMember.createMany({
      data: [
        { userId: member.id, orgId: org.id, role: OrgRole.MEMBER },
        { userId: admin.id, orgId: org.id, role: OrgRole.ADMIN },
      ],
    });

    const memberHeaders = await getAuthHeader(app, member, { orgId: org.id, role: OrgRole.MEMBER });
    const adminHeaders = await getAuthHeader(app, admin, { orgId: org.id, role: OrgRole.ADMIN });
    const outsiderHeaders = await getAuthHeader(app, outsider, {
      orgId: org.id,
      role: OrgRole.OWNER,
    });
    const noOrgHeaders = await getAuthHeader(app, outsider);

    for (const headers of [memberHeaders, adminHeaders, outsiderHeaders, noOrgHeaders]) {
      const checkoutRes = await request(app.getHttpServer())
        .post('/api/v1/billing/checkout')
        .set(headers)
        .send({ plan: Plan.PRO });
      expect(checkoutRes.status).toBe(403);

      const portalRes = await request(app.getHttpServer())
        .post('/api/v1/billing/portal')
        .set(headers);
      expect(portalRes.status).toBe(403);
    }

    for (const headers of [outsiderHeaders, noOrgHeaders]) {
      const subRes = await request(app.getHttpServer())
        .get('/api/v1/billing/subscription')
        .set(headers);
      expect(subRes.status).toBe(403);
    }

    const memberSubRes = await request(app.getHttpServer())
      .get('/api/v1/billing/subscription')
      .set(memberHeaders);
    expect(memberSubRes.status).toBe(200);
  });
});
