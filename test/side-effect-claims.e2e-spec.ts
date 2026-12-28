import { INestApplication } from '@nestjs/common';
import { createTestApp } from './support/test-app';
import { PrismaService } from 'src/prisma/prisma.service';
import { resetDatabase } from './support/db.helper';
import { SideEffectClaimService } from 'src/queue/services/side-effect-claim.service';
import { ExportProcessor } from 'src/queue/processors/export.processor';
import { EmailProcessor } from 'src/queue/processors/email.processor';
import { ExportJobType, EmailJobType } from 'src/queue/constants/constants';
import { createUser } from './support/factories/user.factory';
import { createOrganization } from './support/factories/organization.factory';
import { createTeam } from './support/factories/team.factory';
import { createProject } from './support/factories/project.factory';
import { createTask } from './support/factories/task.factory';

const logger = () =>
  ({ log: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() }) as any;

describe('Queued side effects (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let claims: SideEffectClaimService;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    claims = app.get(SideEffectClaimService);
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
  });

  afterAll(async () => {
    await app.close();
  });

  function makeExportProcessor(cloudinary: any, mailer: any) {
    return new ExportProcessor(prisma, cloudinary, mailer, logger(), claims);
  }

  const reportData = {
    orgId: 'org-1',
    ownerEmail: 'owner@acme.com',
    ownerName: 'Owner',
    orgName: 'Acme',
    period: 'weekly-2026-12-28',
  };

  const reportJob = (id: string) => ({
    id,
    name: ExportJobType.WEEKLY_TASKS_REPORT,
    data: reportData,
    updateProgress: async () => undefined,
  });

  it('uploads and emails once when the email fails after the upload and the job is re-run', async () => {
    const cloudinary = {
      uploadBuffer: jest.fn().mockResolvedValue({ secureUrl: 'https://cdn.example.com/r.xlsx' }),
    };
    const mailer = {
      sendReportEmail: jest
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error('socket closed'), { code: 'ETIMEDOUT' })),
    };

    const processor = makeExportProcessor(cloudinary, mailer);

    await expect(processor.process(reportJob('job-1') as any)).rejects.toThrow('socket closed');
    await processor.process(reportJob('job-1') as any);

    expect(cloudinary.uploadBuffer).toHaveBeenCalledTimes(1);
    expect(mailer.sendReportEmail).toHaveBeenCalledTimes(1);
  });

  it('uploads and emails once when two workers run the same scheduled report concurrently', async () => {
    const cloudinary = {
      uploadBuffer: jest.fn().mockResolvedValue({ secureUrl: 'https://cdn.example.com/r.xlsx' }),
    };
    const mailer = { sendReportEmail: jest.fn().mockResolvedValue(undefined) };

    const processor = makeExportProcessor(cloudinary, mailer);

    // Two jobs from two scheduler runs for the same org and period.
    const results = await Promise.all([
      processor.process(reportJob('job-a') as any),
      processor.process(reportJob('job-b') as any),
    ]);

    expect(cloudinary.uploadBuffer).toHaveBeenCalledTimes(1);
    expect(mailer.sendReportEmail).toHaveBeenCalledTimes(1);
    // Whether the duplicate reads the claim before or after the winner stores its
    // result is a race, so one or two URLs are both valid; the effect count above is
    // what must hold.
    const published = results.filter((r) => r.downloadUrl).length;
    expect(published).toBeGreaterThanOrEqual(1);
    expect(published).toBeLessThanOrEqual(2);
  });

  it('sends the same email job once when the send succeeded and the processor then threw', async () => {
    const mail = {
      sendWelcomeEmail: jest.fn(async () => {
        throw Object.assign(new Error('response lost'), { code: 'ETIMEDOUT' });
      }),
    };
    const processor = new EmailProcessor(mail as any, logger(), claims);

    const job = () => ({
      id: 'email-1',
      name: EmailJobType.WELCOME,
      data: { to: 'new@acme.com', name: 'New' },
    });

    await expect(processor.process(job() as any)).rejects.toThrow('response lost');
    await processor.process(job() as any);

    expect(mail.sendWelcomeEmail).toHaveBeenCalledTimes(1);
    await expect(claims.claim('email:email-1')).resolves.toBe(false);
  });

  it('keeps the email claim out of the way when the send never reached the server', async () => {
    const mail = {
      sendWelcomeEmail: jest
        .fn()
        .mockRejectedValueOnce(
          Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        )
        .mockResolvedValueOnce(undefined),
    };
    const processor = new EmailProcessor(mail as any, logger(), claims);

    const job = () => ({
      id: 'email-2',
      name: EmailJobType.WELCOME,
      data: { to: 'new@acme.com', name: 'New' },
    });

    await expect(processor.process(job() as any)).rejects.toThrow('ECONNREFUSED');
    await processor.process(job() as any);

    expect(mail.sendWelcomeEmail).toHaveBeenCalledTimes(2);
  });

  describe('lease', () => {
    it('lets another worker claim a key whose lease has expired', async () => {
      const start = new Date('2026-12-28T10:00:00.000Z');

      await expect(claims.claim('email:lease-1', { now: start, leaseMs: 1000 })).resolves.toBe(
        true,
      );
      await expect(
        claims.claim('email:lease-1', {
          now: new Date(start.getTime() + 1001),
          leaseMs: 1000,
        }),
      ).resolves.toBe(true);
    });

    it('lets another worker claim a released key', async () => {
      const { acquired } = await claims.acquire(['email:lease-2']);
      await claims.release(acquired);

      await expect(claims.claim('email:lease-2')).resolves.toBe(true);
    });

    it('does not let another worker claim a key whose lease is running', async () => {
      const start = new Date('2026-12-28T10:00:00.000Z');

      await expect(claims.claim('email:lease-3', { now: start, leaseMs: 60_000 })).resolves.toBe(
        true,
      );
      await expect(
        claims.claim('email:lease-3', { now: new Date(start.getTime() + 59_000), leaseMs: 60_000 }),
      ).resolves.toBe(false);
    });
  });

  it('releases the claim this invocation took when a business claim blocks it', async () => {
    const cloudinary = {
      uploadBuffer: jest.fn().mockResolvedValue({ secureUrl: 'https://cdn.example.com/r.xlsx' }),
    };
    const mailer = { sendReportEmail: jest.fn().mockResolvedValue(undefined) };
    const processor = makeExportProcessor(cloudinary, mailer);

    // Another worker already owns the business key for this org and period.
    await claims.claim('report:org-1:weekly-2026-12-28');

    const result = await processor.process(reportJob('job-blocked') as any);

    expect(cloudinary.uploadBuffer).not.toHaveBeenCalled();
    expect(result.downloadUrl).toBe('');
    // The job claim is given back, so a later attempt of this job is not stuck on a
    // claim for an effect that never ran.
    const row = await prisma.sideEffectClaim.findUnique({ where: { key: 'report:job-blocked' } });
    expect(row?.state).toBe('RELEASED');
    // The other worker's claim is untouched.
    const business = await prisma.sideEffectClaim.findUnique({
      where: { key: 'report:org-1:weekly-2026-12-28' },
    });
    expect(business?.state).toBe('PENDING');
  });

  it('leaves no claim behind when an acquisition fails partway', async () => {
    await expect(claims.acquire(['report:first', 'report:\u0000invalid'])).rejects.toThrow();

    const rows = await prisma.sideEffectClaim.findMany();
    expect(rows).toHaveLength(0);
  });

  it('delivers a legacy payload that carries no business identifiers', async () => {
    const mail = { sendDueReminderEmail: jest.fn().mockResolvedValue(undefined) };
    const processor = new EmailProcessor(mail as any, logger(), claims);

    const legacy = {
      to: 'new@acme.com',
      name: 'New',
      taskTitle: 'Ship it',
      dueDate: 'Monday, December 28',
      taskUrl: 'https://app/tasks/t-1',
    };

    await processor.process({
      id: 'legacy-a',
      name: EmailJobType.DUE_REMINDER,
      data: legacy,
    } as any);
    await processor.process({
      id: 'legacy-b',
      name: EmailJobType.DUE_REMINDER,
      data: legacy,
    } as any);

    expect(mail.sendDueReminderEmail).toHaveBeenCalledTimes(2);
  });

  it('releases the claims when the preparation fails before the upload and the retry redoes it', async () => {
    const cloudinary = {
      uploadBuffer: jest.fn().mockResolvedValue({ secureUrl: 'https://cdn.example.com/r.xlsx' }),
    };
    const mailer = { sendReportEmail: jest.fn().mockResolvedValue(undefined) };
    const processor = makeExportProcessor(cloudinary, mailer);

    const findMany = jest
      .spyOn(prisma.task, 'findMany')
      .mockRejectedValueOnce(
        Object.assign(new Error('Can’t reach database server'), { code: 'P1001' }),
      );

    await expect(processor.process(reportJob('job-prep') as any)).rejects.toThrow(
      'database server',
    );

    expect(cloudinary.uploadBuffer).not.toHaveBeenCalled();
    const released = await prisma.sideEffectClaim.findUnique({ where: { key: 'report:job-prep' } });
    expect(released?.state).toBe('RELEASED');

    findMany.mockRestore();
    const retry = await processor.process(reportJob('job-prep') as any);

    expect(cloudinary.uploadBuffer).toHaveBeenCalledTimes(1);
    expect(retry.downloadUrl).toBe('https://cdn.example.com/r.xlsx');
  });

  it('classifies a connection error nested in a fetch failure and releases the claim', async () => {
    const nested = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const fetchFailure = Object.assign(new TypeError('fetch failed'), { cause: nested });

    const cloudinary = { uploadBuffer: jest.fn().mockRejectedValueOnce(fetchFailure) };
    const mailer = { sendReportEmail: jest.fn().mockResolvedValue(undefined) };
    const processor = makeExportProcessor(cloudinary, mailer);

    await expect(processor.process(reportJob('job-nested') as any)).rejects.toThrow('fetch failed');

    const row = await prisma.sideEffectClaim.findUnique({ where: { key: 'report:job-nested' } });
    expect(row?.state).toBe('RELEASED');
  });

  it('builds a fresh workbook for a new export request after the previous job was evicted', async () => {
    const user = await createUser(prisma);
    const org = await createOrganization(prisma, user.id);
    const team = await createTeam(prisma, org.id, user.id);
    const project = await createProject(prisma, team.id, user.id);
    await createTask(prisma, project.id, user.id);

    const cloudinary = {
      uploadBuffer: jest
        .fn()
        .mockResolvedValueOnce({ secureUrl: 'https://cdn.example.com/first.xlsx' })
        .mockResolvedValueOnce({ secureUrl: 'https://cdn.example.com/second.xlsx' }),
    };
    const processor = makeExportProcessor(cloudinary, {
      sendReportEmail: jest.fn().mockResolvedValue(undefined),
    });

    const job = (requestId: string) => ({
      id: `project-export-${project.id}-${user.id}-${requestId}`,
      name: ExportJobType.PROJECT_TASKS,
      data: { projectId: project.id, requesterId: user.id, orgId: org.id, requestId },
      updateProgress: async () => undefined,
    });

    const first = await processor.process(job('request-1') as any);
    await createTask(prisma, project.id, user.id);
    const second = await processor.process(job('request-2') as any);

    expect(first.rowCount).toBe(1);
    expect(second.rowCount).toBe(2);
    expect(second.downloadUrl).toBe('https://cdn.example.com/second.xlsx');
    expect(cloudinary.uploadBuffer).toHaveBeenCalledTimes(2);
  });
});
