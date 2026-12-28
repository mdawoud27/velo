import { INestApplication } from '@nestjs/common';
import { createTestApp } from './support/test-app';
import { PrismaService } from 'src/prisma/prisma.service';
import { resetDatabase } from './support/db.helper';
import { SideEffectClaimService } from 'src/queue/services/side-effect-claim.service';
import { ExportProcessor } from 'src/queue/processors/export.processor';
import { EmailProcessor } from 'src/queue/processors/email.processor';
import { ExportJobType, EmailJobType } from 'src/queue/constants/constants';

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
    expect(results.filter((r) => r.downloadUrl)).toHaveLength(1);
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
});
