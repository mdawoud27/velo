import { DelayedError, UnrecoverableError } from 'bullmq';
import { ExportProcessor } from './export.processor';
import { ExportJobType } from '../constants/constants';
import { SideEffectClaimService } from '../services/side-effect-claim.service';
import { makeClaimLogger, makeClaimPrisma } from '../../../test/support/side-effect-claim.fake';

// We mock the heavy utils so the processor tests stay unit-level
jest.mock('../utils', () => ({
  buildTasksSheet: jest.fn(),
  addSummarySheet: jest.fn(),
  sanitizeFilename: jest.fn((s: string) => s.replace(/\s+/g, '-')),
  workbookToBuffer: jest.fn().mockResolvedValue(Buffer.from('fake')),
}));

jest.mock('exceljs', () => {
  const sheet = {
    columns: [],
    addRow: jest.fn().mockReturnValue({
      font: {},
      fill: {},
      getCell: jest.fn().mockReturnValue({ font: {} }),
    }),
    getRow: jest.fn().mockReturnValue({ font: {}, fill: {} }),
    views: [],
  };
  return {
    __esModule: true,
    default: {
      Workbook: jest.fn().mockImplementation(() => ({
        creator: '',
        created: null,
        addWorksheet: jest.fn().mockReturnValue(sheet),
      })),
    },
  };
});

function makePrisma() {
  return {
    task: {
      findMany: jest.fn().mockResolvedValue([]),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    project: {
      findUnique: jest.fn().mockResolvedValue({ name: 'Test Project' }),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
    orgMember: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn().mockImplementation((args: any[]) => Promise.all(args)),
  } as any;
}

function makeCloudinary() {
  return {
    uploadBuffer: jest.fn().mockResolvedValue({ secureUrl: 'https://cdn.example.com/file.xlsx' }),
  } as any;
}

function makeMailer() {
  return { sendReportEmail: jest.fn().mockResolvedValue(undefined) } as any;
}

function makeJob(name: string, data: any, id = 'job-1') {
  return {
    id,
    name,
    data,
    token: 'worker-token',
    updateProgress: jest.fn().mockResolvedValue(undefined),
    moveToDelayed: jest.fn().mockResolvedValue(undefined),
    log: jest.fn().mockResolvedValue(1),
  } as any;
}

const weeklyData = {
  orgId: 'o-1',
  ownerEmail: 'o@a.com',
  ownerName: 'Owner',
  orgName: 'Acme',
  period: 'weekly-2026-12-28',
};

describe('ExportProcessor', () => {
  let processor: ExportProcessor;
  let prisma: ReturnType<typeof makePrisma>;
  let cloudinary: ReturnType<typeof makeCloudinary>;
  let mailer: ReturnType<typeof makeMailer>;
  let claimsPrisma: ReturnType<typeof makeClaimPrisma>;
  let claims: SideEffectClaimService;

  beforeEach(() => {
    prisma = makePrisma();
    cloudinary = makeCloudinary();
    mailer = makeMailer();
    claimsPrisma = makeClaimPrisma();
    claims = new SideEffectClaimService(claimsPrisma, makeClaimLogger());
    processor = new ExportProcessor(prisma, cloudinary, mailer, makeClaimLogger(), claims);
  });

  describe('process - PROJECT_TASKS', () => {
    it('fetches tasks, uploads workbook, and returns result', async () => {
      const job = makeJob(ExportJobType.PROJECT_TASKS, {
        projectId: 'p-1',
        requesterId: 'u-1',
        orgId: 'o-1',
        requestId: 'req-1',
      });

      const result = await processor.process(job);

      expect(prisma.task.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ projectId: 'p-1' }) }),
      );
      expect(cloudinary.uploadBuffer).toHaveBeenCalled();
      expect(result).toHaveProperty('downloadUrl');
      expect(result).toHaveProperty('filename');
      expect(result.rowCount).toBe(0);
    });

    it('claims the export by its own request job id', async () => {
      const job = makeJob(ExportJobType.PROJECT_TASKS, {
        projectId: 'p-1',
        requesterId: 'u-1',
        orgId: 'o-1',
        requestId: 'req-1',
      });

      const first = await processor.process(job);
      const replay = await processor.process(job);

      expect(cloudinary.uploadBuffer).toHaveBeenCalledTimes(1);
      expect(replay.downloadUrl).toBe(first.downloadUrl);
    });

    it('records the request identity on the claim, so a poll can be authorized later', async () => {
      const job = makeJob(ExportJobType.PROJECT_TASKS, {
        projectId: 'p-1',
        requesterId: 'u-1',
        orgId: 'o-1',
        requestId: 'req-1',
      });

      await processor.process(job);

      expect(claimsPrisma.rows.get('report:job-1')).toMatchObject({
        projectId: 'p-1',
        requesterId: 'u-1',
      });
    });
  });

  describe('process - WEEKLY_TASKS_REPORT', () => {
    it('fetches tasks, uploads, emails owner, and returns result', async () => {
      const job = makeJob(ExportJobType.WEEKLY_TASKS_REPORT, {
        orgId: 'o-1',
        ownerEmail: 'o@a.com',
        ownerName: 'Owner',
        orgName: 'Acme',
      });

      const result = await processor.process(job);

      expect(cloudinary.uploadBuffer).toHaveBeenCalled();
      expect(mailer.sendReportEmail).toHaveBeenCalledWith(
        expect.objectContaining({ to: 'o@a.com', reportType: 'Weekly Tasks Report' }),
      );
      expect(result).toHaveProperty('downloadUrl');
    });

    it('records no project identity for a scheduled report', async () => {
      const job = makeJob(ExportJobType.WEEKLY_TASKS_REPORT, weeklyData);

      await processor.process(job);

      expect(claimsPrisma.rows.get('report:job-1')).toMatchObject({
        projectId: null,
        requesterId: null,
      });
    });

    it('skips upload+email when the claim is already taken and returns the recorded result', async () => {
      const { acquired, token } = await claims.acquire(['report:job-1']);
      await claims.complete(acquired, token, {
        downloadUrl: 'https://cached.url',
        filename: 'cached.xlsx',
        rowCount: 3,
      });

      const job = makeJob(ExportJobType.WEEKLY_TASKS_REPORT, weeklyData);

      const result = await processor.process(job);

      expect(cloudinary.uploadBuffer).not.toHaveBeenCalled();
      expect(mailer.sendReportEmail).not.toHaveBeenCalled();
      expect(result.downloadUrl).toBe('https://cached.url');
    });

    it('does not re-upload or re-send when the email failed after the upload', async () => {
      mailer.sendReportEmail.mockRejectedValueOnce(
        Object.assign(new Error('socket closed'), { code: 'ETIMEDOUT' }),
      );

      await expect(
        processor.process(makeJob(ExportJobType.WEEKLY_TASKS_REPORT, weeklyData)),
      ).rejects.toThrow('socket closed');

      // The retry neither repeats the upload nor reports the export as completed: the
      // upload may or may not have landed, so the job fails until someone checks.
      await expect(
        processor.process(makeJob(ExportJobType.WEEKLY_TASKS_REPORT, weeklyData)),
      ).rejects.toThrow(/A previous attempt may have completed side effect report:job-1/);

      expect(cloudinary.uploadBuffer).toHaveBeenCalledTimes(1);
      expect(mailer.sendReportEmail).toHaveBeenCalledTimes(1);
      expect(claimsPrisma.rows.get('report:job-1')?.state).toBe('UNCERTAIN');
    });

    it('delays the job until the holding lease ends instead of failing the attempt', async () => {
      // A concurrent worker owns the business key for this org and period.
      await expect(claims.claim('report:o-1:weekly-2026-12-28', { leaseMs: 60_000 })).resolves.toBe(
        'acquired',
      );
      const leaseEnd = claimsPrisma.rows.get('report:o-1:weekly-2026-12-28')?.lockedUntil;
      const job = makeJob(ExportJobType.WEEKLY_TASKS_REPORT, weeklyData);

      await expect(processor.process(job)).rejects.toBeInstanceOf(DelayedError);

      // Delayed until the other lease ends, so no attempt is consumed and the job is
      // not failed with the short backoff long before that lease expires.
      expect(job.moveToDelayed).toHaveBeenCalledWith(leaseEnd?.getTime(), 'worker-token');
      expect(job.log).toHaveBeenCalledWith(
        expect.stringMatching(/is still owned by another worker/),
      );

      expect(cloudinary.uploadBuffer).not.toHaveBeenCalled();
      expect(mailer.sendReportEmail).not.toHaveBeenCalled();
      // This job's own claim is given back, so a later attempt is not blocked by it.
      expect(claimsPrisma.rows.get('report:job-1')?.state).toBe('RELEASED');
      expect(claimsPrisma.rows.get('report:o-1:weekly-2026-12-28')?.state).toBe('PENDING');
    });

    it('writes the dispatch marker before the upload', async () => {
      cloudinary.uploadBuffer.mockImplementationOnce(async () => {
        // Visible to another worker before the provider call is made.
        expect(claimsPrisma.rows.get('report:job-1')?.dispatchedAt).toBeInstanceOf(Date);
        return { secureUrl: 'https://cdn.example.com/file.xlsx' };
      });

      await processor.process(makeJob(ExportJobType.WEEKLY_TASKS_REPORT, weeklyData));

      expect(cloudinary.uploadBuffer).toHaveBeenCalledTimes(1);
      expect(claimsPrisma.rows.get('report:job-1')?.state).toBe('DONE');
    });

    it('refuses to dispatch when the marker cannot be written', async () => {
      jest.spyOn(claims, 'markDispatched').mockRejectedValueOnce(new Error('database down'));

      await expect(
        processor.process(makeJob(ExportJobType.WEEKLY_TASKS_REPORT, weeklyData)),
      ).rejects.toThrow('database down');

      // Nothing left the process, so the claim is given back for the retry.
      expect(cloudinary.uploadBuffer).not.toHaveBeenCalled();
      expect(claimsPrisma.rows.get('report:job-1')?.state).toBe('RELEASED');
    });

    it('never repeats an effect whose dispatched worker died before completing', async () => {
      // A worker took the claim, dispatched the upload and died before recording it.
      const { acquired, token } = await claims.acquire(['report:job-1'], {
        now: new Date(Date.now() - 10 * 60 * 1000),
      });
      await claims.markDispatched(acquired, token);

      await expect(
        processor.process(makeJob(ExportJobType.WEEKLY_TASKS_REPORT, weeklyData)),
      ).rejects.toThrow(/may have completed side effect report:job-1/);

      expect(cloudinary.uploadBuffer).not.toHaveBeenCalled();
      expect(claimsPrisma.rows.get('report:job-1')).toMatchObject({
        state: 'UNCERTAIN',
        lockedUntil: null,
      });
    });

    it('takes over an expired lease and runs the effect', async () => {
      await claims.claim('report:job-1', { now: new Date(Date.now() - 10 * 60 * 1000) });

      const result = await processor.process(
        makeJob(ExportJobType.WEEKLY_TASKS_REPORT, weeklyData),
      );

      expect(result.downloadUrl).toBe('https://cdn.example.com/file.xlsx');
      expect(cloudinary.uploadBuffer).toHaveBeenCalledTimes(1);
      expect(claimsPrisma.rows.get('report:job-1')?.state).toBe('DONE');
    });

    it('fails a done claim that has no recorded result instead of returning an empty URL', async () => {
      // A claim left done without a result, as an earlier version of this code did
      // for an attempt that may have uploaded without recording the URL.
      const { acquired, token } = await claims.acquire(['report:job-1']);
      await claims.complete(acquired, token);

      await expect(
        processor.process(makeJob(ExportJobType.WEEKLY_TASKS_REPORT, weeklyData)),
      ).rejects.toThrow(/may have completed side effect report:job-1/);

      expect(cloudinary.uploadBuffer).not.toHaveBeenCalled();
    });

    it('does not let another worker take the claim over while the upload is in flight', async () => {
      let otherOutcome: string | undefined;
      cloudinary.uploadBuffer.mockImplementationOnce(async () => {
        // Another worker arrives while this upload is in flight and finds the lease
        // expired. The dispatch marker says the call was made, so it must not take the
        // claim over and repeat the upload.
        const other = await claims.acquire(['report:job-1', 'report:o-1:weekly-2026-12-28'], {
          now: new Date(Date.now() + 10 * 60 * 1000),
        });
        otherOutcome = other.outcome;
        return { secureUrl: 'https://cdn.example.com/file.xlsx' };
      });

      const result = await processor.process(
        makeJob(ExportJobType.WEEKLY_TASKS_REPORT, weeklyData),
      );

      expect(otherOutcome).toBe('uncertain');
      expect(result.downloadUrl).toBe('https://cdn.example.com/file.xlsx');
      // The worker that made the call records its result on the claim it still owns.
      expect(claimsPrisma.rows.get('report:job-1')).toMatchObject({
        state: 'DONE',
        result: expect.stringContaining('https://cdn.example.com/file.xlsx'),
      });
    });

    it('releases the claim when the preparation fails before the upload', async () => {
      prisma.task.findMany.mockRejectedValueOnce(
        Object.assign(new Error('Can’t reach database server'), { code: 'P1001' }),
      );

      await expect(
        processor.process(makeJob(ExportJobType.WEEKLY_TASKS_REPORT, weeklyData)),
      ).rejects.toThrow('database server');

      expect(cloudinary.uploadBuffer).not.toHaveBeenCalled();
      // Released, so the retry redoes the query instead of returning an empty result.
      expect(claimsPrisma.rows.get('report:job-1')).toMatchObject({ state: 'RELEASED' });

      const retry = await processor.process(makeJob(ExportJobType.WEEKLY_TASKS_REPORT, weeklyData));

      expect(prisma.task.findMany).toHaveBeenCalledTimes(2);
      expect(cloudinary.uploadBuffer).toHaveBeenCalledTimes(1);
      expect(retry.downloadUrl).toBe('https://cdn.example.com/file.xlsx');
    });

    it('persists the result before reporting progress and survives a progress failure', async () => {
      const job = makeJob(ExportJobType.WEEKLY_TASKS_REPORT, weeklyData);
      job.updateProgress.mockImplementation(async (value: number) => {
        if (value === 100) throw new Error('progress channel closed');
      });

      const result = await processor.process(job);

      expect(result.downloadUrl).toBe('https://cdn.example.com/file.xlsx');
      expect(claimsPrisma.rows.get('report:job-1')).toMatchObject({
        state: 'DONE',
        result: JSON.stringify(result),
      });

      // A later duplicate still gets the workbook, not an empty download URL.
      const replay = await processor.process(
        makeJob(ExportJobType.WEEKLY_TASKS_REPORT, weeklyData),
      );
      expect(replay.downloadUrl).toBe('https://cdn.example.com/file.xlsx');
      expect(cloudinary.uploadBuffer).toHaveBeenCalledTimes(1);
    });

    it('fails a permanent upload rejection on the first attempt and frees the claim', async () => {
      cloudinary.uploadBuffer.mockRejectedValueOnce(
        Object.assign(new Error('Cloudinary rejected the file'), { providerStatus: 400 }),
      );

      await expect(
        processor.process(makeJob(ExportJobType.WEEKLY_TASKS_REPORT, weeklyData)),
      ).rejects.toBeInstanceOf(UnrecoverableError);

      expect(mailer.sendReportEmail).not.toHaveBeenCalled();
      expect(claimsPrisma.rows.get('report:job-1')?.state).toBe('RELEASED');
    });

    it('leaves a duplicate of the same job able to run after a pre-dispatch failure', async () => {
      // A second scheduler run enqueued a new job for the same org and period.
      prisma.task.findMany.mockRejectedValueOnce(new Error('boom'));

      await expect(
        processor.process(makeJob(ExportJobType.WEEKLY_TASKS_REPORT, weeklyData, 'job-a')),
      ).rejects.toThrow('boom');

      // The business key belongs to the failed job's key set and was released with it.
      expect(claimsPrisma.rows.get('report:o-1:weekly-2026-12-28')?.state).toBe('RELEASED');

      await processor.process(makeJob(ExportJobType.WEEKLY_TASKS_REPORT, weeklyData, 'job-b'));

      expect(cloudinary.uploadBuffer).toHaveBeenCalledTimes(1);
      expect(mailer.sendReportEmail).toHaveBeenCalledTimes(1);
    });
  });

  describe('process - BIWEEKLY_PROJECTS_REPORT', () => {
    it('fetches projects, uploads, and emails owner', async () => {
      const job = makeJob(ExportJobType.BIWEEKLY_PROJECTS_REPORT, {
        orgId: 'o-1',
        ownerEmail: 'o@a.com',
        ownerName: 'Owner',
        orgName: 'Acme',
      });

      const result = await processor.process(job);

      expect(prisma.project.findMany).toHaveBeenCalled();
      expect(mailer.sendReportEmail).toHaveBeenCalledWith(
        expect.objectContaining({ reportType: 'Bi-Weekly Projects Report' }),
      );
      expect(result).toHaveProperty('downloadUrl');
    });
  });

  describe('process - MONTHLY_ORG_REPORT', () => {
    it('fetches members + task stats, uploads, and emails owner', async () => {
      const job = makeJob(ExportJobType.MONTHLY_ORG_REPORT, {
        orgId: 'o-1',
        ownerEmail: 'o@a.com',
        ownerName: 'Owner',
        orgName: 'Acme',
      });

      const result = await processor.process(job);

      expect(prisma.$transaction).toHaveBeenCalled();
      expect(prisma.task.groupBy).toHaveBeenCalled();
      expect(mailer.sendReportEmail).toHaveBeenCalledWith(
        expect.objectContaining({ reportType: 'Monthly Organization Report' }),
      );
      expect(result).toHaveProperty('downloadUrl');
    });
  });

  describe('process - unknown type', () => {
    it('throws for unknown job type', async () => {
      const job = makeJob('UNKNOWN', {});
      await expect(processor.process(job)).rejects.toThrow(/Unknown export job type/);
      await expect(processor.process(job)).rejects.toBeInstanceOf(UnrecoverableError);
    });
  });
});
