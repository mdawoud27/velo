import { INestApplication } from '@nestjs/common';
import { DelayedError } from 'bullmq';
import { createTestApp } from './support/test-app';
import { PrismaService } from 'src/prisma/prisma.service';
import { resetDatabase } from './support/db.helper';
import {
  DEFAULT_CLAIM_LEASE_MS,
  SideEffectClaimService,
} from 'src/queue/services/side-effect-claim.service';
import { ExportQueueService } from 'src/queue/services/export-queue.service';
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

const BID_KEY = 'report:org-1:weekly-2026-12-28';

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
    token: 'worker-token',
    updateProgress: async () => undefined,
    moveToDelayed: jest.fn().mockResolvedValue(undefined),
    log: jest.fn().mockResolvedValue(1),
  });

  it('uploads and emails once when the email fails after the upload and the job is re-run', async () => {
    const cloudinary = {
      uploadFile: jest.fn().mockResolvedValue({ secureUrl: 'https://cdn.example.com/r.xlsx' }),
    };
    const mailer = {
      sendReportEmail: jest
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error('socket closed'), { code: 'ETIMEDOUT' })),
    };

    const processor = makeExportProcessor(cloudinary, mailer);

    await expect(processor.process(reportJob('job-1') as any)).rejects.toThrow('socket closed');
    // The upload may have landed, so the retry neither repeats it nor reports the
    // export as completed.
    await expect(processor.process(reportJob('job-1') as any)).rejects.toThrow(
      /A previous attempt may have completed side effect report:job-1/,
    );

    expect(cloudinary.uploadFile).toHaveBeenCalledTimes(1);
    expect(mailer.sendReportEmail).toHaveBeenCalledTimes(1);
  });

  it('uploads and emails once when two workers run the same scheduled report concurrently', async () => {
    // The overlap is enforced, not hoped for. The first worker is parked inside the
    // upload — the window in which it holds the claim — until the second worker has run
    // and been refused. Racing two `process` calls instead would make the result depend
    // on how fast the first one finishes: once it commits the claim, the second finds it
    // DONE and returns the recorded result rather than being rejected.
    let uploadReached = (): void => undefined;
    const reachedUpload = new Promise<void>((resolve) => {
      uploadReached = resolve;
    });
    let releaseUpload = (): void => undefined;
    const mayFinishUpload = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });

    const cloudinary = {
      uploadFile: jest.fn(async () => {
        uploadReached();
        await mayFinishUpload;
        return { secureUrl: 'https://cdn.example.com/r.xlsx' };
      }),
    };
    const mailer = { sendReportEmail: jest.fn().mockResolvedValue(undefined) };

    const processor = makeExportProcessor(cloudinary, mailer);

    // Two jobs from two scheduler runs for the same org and period. The loser must not
    // complete as if it had produced the report.
    const winner = processor.process(reportJob('job-a') as any);
    await reachedUpload;

    const loser = await processor.process(reportJob('job-b') as any).then(
      () => null,
      (err: Error) => err,
    );

    releaseUpload();
    const fulfilled = await winner;

    expect(loser?.message).toMatch(/still owned by another worker/);
    expect(fulfilled.downloadUrl).toBe('https://cdn.example.com/r.xlsx');
    expect(cloudinary.uploadFile).toHaveBeenCalledTimes(1);
    expect(mailer.sendReportEmail).toHaveBeenCalledTimes(1);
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
    await expect(processor.process(job() as any)).rejects.toThrow(
      /A previous attempt may have completed side effect email:email-1/,
    );

    expect(mail.sendWelcomeEmail).toHaveBeenCalledTimes(1);
    const row = await prisma.sideEffectClaim.findUnique({ where: { key: 'email:email-1' } });
    expect(row?.state).toBe('UNCERTAIN');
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
        'acquired',
      );
      await expect(
        claims.claim('email:lease-1', {
          now: new Date(start.getTime() + 1001),
          leaseMs: 1000,
        }),
      ).resolves.toBe('acquired');
    });

    it('lets another worker claim a released key', async () => {
      const { acquired, token } = await claims.acquire(['email:lease-2']);
      await expect(claims.release(acquired, token)).resolves.toBe(true);

      await expect(claims.claim('email:lease-2')).resolves.toBe('acquired');
    });

    it('reports a key whose lease is running as held rather than taken', async () => {
      const start = new Date('2026-12-28T10:00:00.000Z');

      await expect(claims.claim('email:lease-3', { now: start, leaseMs: 60_000 })).resolves.toBe(
        'acquired',
      );
      await expect(
        claims.claim('email:lease-3', { now: new Date(start.getTime() + 59_000), leaseMs: 60_000 }),
      ).resolves.toBe('held');
    });
  });

  it('delays the job while another worker holds the claim, then runs the effect once after the lease ends', async () => {
    const cloudinary = {
      uploadFile: jest.fn().mockResolvedValue({ secureUrl: 'https://cdn.example.com/r.xlsx' }),
    };
    const mailer = { sendReportEmail: jest.fn().mockResolvedValue(undefined) };
    const processor = makeExportProcessor(cloudinary, mailer);

    // Another worker's lease on the business key ends half a second from now.
    const start = new Date(Date.now() - 500);
    await expect(claims.claim(BID_KEY, { now: start, leaseMs: 1000 })).resolves.toBe('acquired');
    const leaseEnd = start.getTime() + 1000;

    const job = reportJob('job-delayed');
    const error = await processor.process(job as any).catch((err: unknown) => err);

    // The job is delayed until the lease ends instead of burning an attempt: only
    // DelayedError keeps the attempt count, and a plain error would fail the job.
    expect(error).toBeInstanceOf(DelayedError);
    expect(job.moveToDelayed).toHaveBeenCalledWith(leaseEnd, 'worker-token');
    expect(cloudinary.uploadFile).not.toHaveBeenCalled();

    await new Promise((resolve) => setTimeout(resolve, Math.max(0, leaseEnd - Date.now()) + 150));

    const retried = reportJob('job-delayed');
    const result = await processor.process(retried as any);

    expect(result.downloadUrl).toBe('https://cdn.example.com/r.xlsx');
    expect(cloudinary.uploadFile).toHaveBeenCalledTimes(1);
    expect(mailer.sendReportEmail).toHaveBeenCalledTimes(1);
  });

  it('never repeats an effect whose dispatch marker survived a worker that died', async () => {
    const cloudinary = { uploadFile: jest.fn() };
    const mailer = { sendReportEmail: jest.fn() };
    const processor = makeExportProcessor(cloudinary, mailer);

    // A worker took the claim, dispatched the upload, and died before completing it.
    const { acquired, token } = await claims.acquire(['report:job-dead'], {
      now: new Date(Date.now() - DEFAULT_CLAIM_LEASE_MS * 5),
    });
    await claims.markDispatched(acquired, token);

    await expect(processor.process(reportJob('job-dead') as any)).rejects.toThrow(
      /may have completed side effect report:job-dead/,
    );

    // The provider is not called again, and the row records why.
    expect(cloudinary.uploadFile).not.toHaveBeenCalled();
    expect(mailer.sendReportEmail).not.toHaveBeenCalled();
    const row = await prisma.sideEffectClaim.findUnique({ where: { key: 'report:job-dead' } });
    expect(row?.state).toBe('UNCERTAIN');
    expect(row?.dispatchedAt).toBeInstanceOf(Date);
  });

  it('throws instead of completing while another worker still holds the lease', async () => {
    const cloudinary = {
      uploadFile: jest.fn().mockResolvedValue({ secureUrl: 'https://cdn.example.com/r.xlsx' }),
    };
    const mailer = { sendReportEmail: jest.fn().mockResolvedValue(undefined) };
    const processor = makeExportProcessor(cloudinary, mailer);

    // Another worker already owns the business key for this org and period.
    await expect(claims.claim(BID_KEY)).resolves.toBe('acquired');

    await expect(processor.process(reportJob('job-blocked') as any)).rejects.toThrow(
      /still owned by another worker/,
    );

    expect(cloudinary.uploadFile).not.toHaveBeenCalled();
    // The job claim is given back, so a later attempt of this job is not stuck on a
    // claim for an effect that never ran.
    const row = await prisma.sideEffectClaim.findUnique({ where: { key: 'report:job-blocked' } });
    expect(row?.state).toBe('RELEASED');
    // The other worker's claim is untouched.
    const business = await prisma.sideEffectClaim.findUnique({ where: { key: BID_KEY } });
    expect(business?.state).toBe('PENDING');
  });

  it('takes over an expired lease and runs the effect', async () => {
    const cloudinary = {
      uploadFile: jest.fn().mockResolvedValue({ secureUrl: 'https://cdn.example.com/r.xlsx' }),
    };
    const mailer = { sendReportEmail: jest.fn().mockResolvedValue(undefined) };
    const processor = makeExportProcessor(cloudinary, mailer);

    // A worker that died mid-effect left a claim whose lease has run out.
    await expect(
      claims.claim('report:job-expired', {
        now: new Date(Date.now() - DEFAULT_CLAIM_LEASE_MS * 5),
      }),
    ).resolves.toBe('acquired');

    const result = await processor.process(reportJob('job-expired') as any);

    expect(result.downloadUrl).toBe('https://cdn.example.com/r.xlsx');
    expect(cloudinary.uploadFile).toHaveBeenCalledTimes(1);
    const row = await prisma.sideEffectClaim.findUnique({
      where: { key: 'report:job-expired' },
    });
    expect(row?.state).toBe('DONE');
    expect(row?.result).toContain('https://cdn.example.com/r.xlsx');
  });

  it('does not re-upload after an uncertain failure, and reports the job as failed', async () => {
    const cloudinary = {
      uploadFile: jest.fn().mockResolvedValue({ secureUrl: 'https://cdn.example.com/r.xlsx' }),
    };
    const mailer = {
      sendReportEmail: jest
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error('socket closed'), { code: 'ETIMEDOUT' })),
    };
    const processor = makeExportProcessor(cloudinary, mailer);

    await expect(processor.process(reportJob('job-uncertain') as any)).rejects.toThrow(
      'socket closed',
    );

    const uncertain = await prisma.sideEffectClaim.findUnique({
      where: { key: 'report:job-uncertain' },
    });
    expect(uncertain).toMatchObject({ state: 'UNCERTAIN', lockedUntil: null, result: null });

    // The retry fails instead of repeating the upload or completing with no URL.
    await expect(processor.process(reportJob('job-uncertain') as any)).rejects.toThrow(
      /may have completed side effect report:job-uncertain/,
    );
    expect(cloudinary.uploadFile).toHaveBeenCalledTimes(1);

    // Status polling reports the export as failed, with the reason, not completed.
    const queue = {
      getJob: jest.fn().mockResolvedValue({
        data: { projectId: 'p-1', requesterId: 'u-1' },
        getState: jest.fn().mockResolvedValue('completed'),
        returnvalue: null,
        progress: 100,
      }),
    } as any;
    const status = await new ExportQueueService(queue, claims).getJobStatus(
      'job-uncertain',
      'p-1',
      'u-1',
    );

    expect(status.status).toBe('failed');
    expect(status.downloadUrl).toBeNull();
    expect(status.failedReason).toMatch(/may have completed side effect report:job-uncertain/);
  });

  it('changes nothing when a stale token completes a claim another worker took over', async () => {
    const stale = await claims.acquire(['report:stale-1']);
    const current = await claims.acquire(['report:stale-1'], {
      now: new Date(Date.now() + DEFAULT_CLAIM_LEASE_MS + 1000),
    });
    expect(current.outcome).toBe('acquired');

    await expect(
      claims.complete(stale.acquired, stale.token, {
        downloadUrl: 'https://cdn.example.com/stale',
      }),
    ).rejects.toThrow(/Lost the lease on side effect report:stale-1/);

    const row = await prisma.sideEffectClaim.findUnique({ where: { key: 'report:stale-1' } });
    expect(row).toMatchObject({ state: 'PENDING', result: null });
    expect(row?.ownerToken).toBe((current as { token: string }).token);
  });

  it('changes nothing when a stale token releases a claim another worker took over', async () => {
    const stale = await claims.acquire(['report:stale-2']);
    const current = await claims.acquire(['report:stale-2'], {
      now: new Date(Date.now() + DEFAULT_CLAIM_LEASE_MS + 1000),
    });

    await expect(claims.release(stale.acquired, stale.token)).resolves.toBe(false);

    const row = await prisma.sideEffectClaim.findUnique({ where: { key: 'report:stale-2' } });
    expect(row).toMatchObject({ state: 'PENDING', result: null });
    expect(row?.ownerToken).toBe((current as { token: string }).token);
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

  it('sends an email whose id differs from a claim an earlier id left behind', async () => {
    const mail = { sendWelcomeEmail: jest.fn().mockResolvedValue(undefined) };
    const processor = new EmailProcessor(mail as any, logger(), claims);

    // A previous run recorded `email:1` as done. BullMQ numbers jobs from a counter kept
    // in Redis, so a Redis reset that keeps Postgres used to hand that id out again and
    // the new email was skipped as already sent.
    const { acquired, token } = await claims.acquire(['email:1']);
    await claims.complete(acquired, token);

    await processor.process({
      id: '9f6b1c2a-4d3e-4a7b-8c5d-0e1f2a3b4c5d',
      name: EmailJobType.WELCOME,
      data: { to: 'new@acme.com', name: 'New' },
    } as any);

    expect(mail.sendWelcomeEmail).toHaveBeenCalledTimes(1);

    // The old claim belongs to the old id, so it is neither reused nor rewritten.
    const previous = await prisma.sideEffectClaim.findUnique({ where: { key: 'email:1' } });
    expect(previous?.state).toBe('DONE');
  });

  it('releases the claims when the preparation fails before the upload and the retry redoes it', async () => {
    const cloudinary = {
      uploadFile: jest.fn().mockResolvedValue({ secureUrl: 'https://cdn.example.com/r.xlsx' }),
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

    expect(cloudinary.uploadFile).not.toHaveBeenCalled();
    const released = await prisma.sideEffectClaim.findUnique({ where: { key: 'report:job-prep' } });
    expect(released?.state).toBe('RELEASED');

    findMany.mockRestore();
    const retry = await processor.process(reportJob('job-prep') as any);

    expect(cloudinary.uploadFile).toHaveBeenCalledTimes(1);
    expect(retry.downloadUrl).toBe('https://cdn.example.com/r.xlsx');
  });

  it('classifies a connection error nested in a fetch failure and releases the claim', async () => {
    const nested = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const fetchFailure = Object.assign(new TypeError('fetch failed'), { cause: nested });

    const cloudinary = { uploadFile: jest.fn().mockRejectedValueOnce(fetchFailure) };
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
      uploadFile: jest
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
    expect(cloudinary.uploadFile).toHaveBeenCalledTimes(2);
  });
});
