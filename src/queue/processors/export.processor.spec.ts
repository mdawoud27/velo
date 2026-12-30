import { DelayedError, UnrecoverableError } from 'bullmq';
import { EventEmitter } from 'node:events';
import { access, writeFile } from 'node:fs/promises';
import { ExportProcessor } from './export.processor';
import { ExportJobType } from '../constants/constants';
import { SideEffectClaimService } from '../services/side-effect-claim.service';
import { makeClaimLogger, makeClaimPrisma } from '../../../test/support/side-effect-claim.fake';

// The temp file is not a real stream in these tests, so waiting for its finish event
// is stubbed; the streaming behaviour itself is covered by excel.stream.spec.ts.
jest.mock('node:stream/promises', () => ({ finished: jest.fn().mockResolvedValue(undefined) }));

// The sheet builders are mocked so the tests stay unit-level; the batching and the
// row limit are the code under test, so they run for real.
jest.mock('../utils', () => ({
  ...jest.requireActual('../utils'),
  buildTasksSheet: jest.fn(),
  addSummarySheet: jest.fn(),
  sanitizeFilename: jest.fn((s: string) => s.replace(/\s+/g, '-')),
  workbookToBuffer: jest.fn().mockResolvedValue(Buffer.from('fake')),
  createStreamingWorkbook: jest.fn(() => ({
    workbook: { commit: jest.fn().mockResolvedValue(undefined) },
    stream: { destroy: jest.fn() },
    // Never settles: the file side of the writer is not what these tests exercise.
    failure: new Promise<never>(() => undefined),
  })),
  exportTempPath: jest.fn(() => '/tmp/velo-export-spec.xlsx'),
  streamSummarySheet: jest.fn(),
  streamTasksSheet: jest.fn(
    async (_workbook: unknown, _name: string, batches: AsyncIterable<unknown[]>) => {
      let rows = 0;
      for await (const batch of batches) rows += batch.length;
      return rows;
    },
  ),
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
    orgMember: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
    $transaction: jest.fn().mockImplementation((args: any[]) => Promise.all(args)),
  } as any;
}

function makeCloudinary() {
  return {
    uploadBuffer: jest.fn().mockResolvedValue({ secureUrl: 'https://cdn.example.com/file.xlsx' }),
    uploadFile: jest.fn().mockResolvedValue({ secureUrl: 'https://cdn.example.com/file.xlsx' }),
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
      expect(cloudinary.uploadFile).toHaveBeenCalled();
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

      expect(cloudinary.uploadFile).toHaveBeenCalledTimes(1);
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

      expect(cloudinary.uploadFile).toHaveBeenCalled();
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

      expect(cloudinary.uploadFile).not.toHaveBeenCalled();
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

      expect(cloudinary.uploadFile).toHaveBeenCalledTimes(1);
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

      expect(cloudinary.uploadFile).not.toHaveBeenCalled();
      expect(mailer.sendReportEmail).not.toHaveBeenCalled();
      // This job's own claim is given back, so a later attempt is not blocked by it.
      expect(claimsPrisma.rows.get('report:job-1')?.state).toBe('RELEASED');
      expect(claimsPrisma.rows.get('report:o-1:weekly-2026-12-28')?.state).toBe('PENDING');
    });

    it('writes the dispatch marker before the upload', async () => {
      cloudinary.uploadFile.mockImplementationOnce(async () => {
        // Visible to another worker before the provider call is made.
        expect(claimsPrisma.rows.get('report:job-1')?.dispatchedAt).toBeInstanceOf(Date);
        return { secureUrl: 'https://cdn.example.com/file.xlsx' };
      });

      await processor.process(makeJob(ExportJobType.WEEKLY_TASKS_REPORT, weeklyData));

      expect(cloudinary.uploadFile).toHaveBeenCalledTimes(1);
      expect(claimsPrisma.rows.get('report:job-1')?.state).toBe('DONE');
    });

    it('refuses to dispatch when the marker cannot be written', async () => {
      jest.spyOn(claims, 'markDispatched').mockRejectedValueOnce(new Error('database down'));

      await expect(
        processor.process(makeJob(ExportJobType.WEEKLY_TASKS_REPORT, weeklyData)),
      ).rejects.toThrow('database down');

      // Nothing left the process, so the claim is given back for the retry.
      expect(cloudinary.uploadFile).not.toHaveBeenCalled();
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

      expect(cloudinary.uploadFile).not.toHaveBeenCalled();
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
      expect(cloudinary.uploadFile).toHaveBeenCalledTimes(1);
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

      expect(cloudinary.uploadFile).not.toHaveBeenCalled();
    });

    it('does not let another worker take the claim over while the upload is in flight', async () => {
      let otherOutcome: string | undefined;
      cloudinary.uploadFile.mockImplementationOnce(async () => {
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

      expect(cloudinary.uploadFile).not.toHaveBeenCalled();
      // Released, so the retry redoes the query instead of returning an empty result.
      expect(claimsPrisma.rows.get('report:job-1')).toMatchObject({ state: 'RELEASED' });

      const retry = await processor.process(makeJob(ExportJobType.WEEKLY_TASKS_REPORT, weeklyData));

      expect(prisma.task.findMany).toHaveBeenCalledTimes(2);
      expect(cloudinary.uploadFile).toHaveBeenCalledTimes(1);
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
      expect(cloudinary.uploadFile).toHaveBeenCalledTimes(1);
    });

    it('fails a permanent upload rejection on the first attempt and frees the claim', async () => {
      cloudinary.uploadFile.mockRejectedValueOnce(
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

      expect(cloudinary.uploadFile).toHaveBeenCalledTimes(1);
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

      expect(prisma.project.count).toHaveBeenCalled();
      expect(prisma.task.groupBy).toHaveBeenCalled();
      expect(mailer.sendReportEmail).toHaveBeenCalledWith(
        expect.objectContaining({ reportType: 'Monthly Organization Report' }),
      );
      expect(result).toHaveProperty('downloadUrl');
    });
  });

  describe('process - bounded reads', () => {
    const utils = jest.requireMock('../utils') as {
      streamTasksSheet: jest.Mock;
      createStreamingWorkbook: jest.Mock;
    };

    // The fixture is in the order the export asks for: createdAt DESC, then id DESC,
    // so the ids descend inside a timestamp tie exactly as the query returns them.
    function task(i: number) {
      return {
        id: `t-${String(99_999 - i).padStart(5, '0')}`,
        title: `Task ${i}`,
        status: i % 4 === 0 ? 'DONE' : i % 4 === 1 ? 'IN_PROGRESS' : 'TODO',
        priority: 'MEDIUM',
        dueDate: null,
        tags: ['alpha'],
        createdAt: new Date(Date.UTC(2026, 11, 20) - Math.floor(i / 5) * 60_000),
        updatedAt: new Date(Date.UTC(2026, 11, 20) - Math.floor(i / 5) * 60_000),
        assignee: { name: 'Ada' },
        _count: { comments: 1 },
      };
    }

    /** The cursor a page resumes from, read out of the keyset predicate it was sent. */
    function cursorOf(where: any): { at: Date; id: string } | null {
      const branch = where?.AND?.[1]?.OR?.[1];
      if (!branch) return null;
      return { at: branch.createdAt, id: branch.id.lt };
    }

    /**
     * Pages the fixture the way `findMany` would: it honours the predicate the
     * processor sent, then returns the next `take` rows. A fake that ignored the
     * predicate would pass even if the processor resumed from the wrong row.
     */
    function pageThrough(dataset: ReturnType<typeof task>[]) {
      prisma.task.findMany.mockImplementation(
        async ({ where, take }: { where: any; take: number }) => {
          const cursor = cursorOf(where);
          const start = cursor
            ? dataset.findIndex(
                (row) => row.id === cursor.id && row.createdAt.getTime() === cursor.at.getTime(),
              ) + 1
            : 0;

          return dataset.slice(start, start + take);
        },
      );
    }

    const projectExportJob = () =>
      makeJob(ExportJobType.PROJECT_TASKS, {
        projectId: 'p-1',
        requesterId: 'u-1',
        orgId: 'o-1',
        requestId: 'req-1',
      });

    it('asks for one page at a time, with the keyset cursor on the second read', async () => {
      pageThrough(Array.from({ length: 1_200 }, (_, i) => task(i)));

      await processor.process(projectExportJob());

      const calls = prisma.task.findMany.mock.calls.map(
        ([args]) => args as { where: any; take: number; orderBy: any },
      );
      expect(calls.length).toBeGreaterThan(1);
      expect(calls[0].take).toBe(500);
      expect(calls[0].where).toEqual({ projectId: 'p-1', deletedAt: null });
      expect(calls[0].orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);

      // Every read after the first resumes after the previous page's last row.
      expect(calls[1].where).toEqual({
        AND: [
          { projectId: 'p-1', deletedAt: null },
          {
            OR: [
              { createdAt: { lt: task(499).createdAt } },
              { createdAt: task(499).createdAt, id: { lt: task(499).id } },
            ],
          },
        ],
      });
    });

    it('streams the whole fixture once, in order, without duplication or omission', async () => {
      const dataset = Array.from({ length: 1_237 }, (_, i) => task(i));
      pageThrough(dataset);

      const titles: string[] = [];
      utils.streamTasksSheet.mockImplementationOnce(
        async (_workbook: unknown, _name: string, batches: AsyncIterable<{ title: string }[]>) => {
          let rows = 0;
          for await (const batch of batches) {
            titles.push(...batch.map((row) => row.title));
            rows += batch.length;
          }
          return rows;
        },
      );

      const result = await processor.process(projectExportJob());

      expect(titles).toEqual(dataset.map((row) => row.title));
      expect(new Set(titles).size).toBe(1_237);
      expect(result.rowCount).toBe(1_237);
    });

    it('fails once, permanently, when the export passes the row limit', async () => {
      const previous = process.env.EXPORT_MAX_ROWS;
      process.env.EXPORT_MAX_ROWS = '5';
      pageThrough(Array.from({ length: 12 }, (_, i) => task(i)));

      let streamed = 0;
      utils.streamTasksSheet.mockImplementationOnce(
        async (_workbook: unknown, _name: string, batches: AsyncIterable<unknown[]>) => {
          for await (const batch of batches) streamed += batch.length;
          return streamed;
        },
      );

      try {
        await expect(processor.process(projectExportJob())).rejects.toBeInstanceOf(
          UnrecoverableError,
        );

        // The read stops on the row that crosses the limit, so no row is ever streamed,
        // nothing is uploaded, and the claim is free for a corrected run.
        expect(streamed).toBe(0);
        expect(cloudinary.uploadFile).not.toHaveBeenCalled();
        expect(claimsPrisma.rows.get('report:job-1')?.state).toBe('RELEASED');

        await expect(processor.process(projectExportJob())).rejects.toThrow(/5-row limit/);
      } finally {
        if (previous === undefined) delete process.env.EXPORT_MAX_ROWS;
        else process.env.EXPORT_MAX_ROWS = previous;
      }
    });

    it('fails promptly, frees the claim and removes the file when the file stream errors mid-read', async () => {
      const tempPath = '/tmp/velo-export-spec.xlsx';
      await writeFile(tempPath, 'partial workbook');

      // A stream that has already failed never emits `finish`, and ExcelJS's commit
      // waits for exactly that. Committing it again would park the job here forever
      // while it still holds the claim, so `commit` never settles in this test.
      const neverSettles = jest.fn(() => new Promise<never>(() => undefined));
      const stream = Object.assign(new EventEmitter(), {
        destroyed: false,
        errored: null as Error | null,
        destroy: jest.fn(),
      });
      utils.createStreamingWorkbook.mockReturnValueOnce({
        workbook: { commit: neverSettles },
        stream,
        failure: new Promise<never>((_resolve, reject) => {
          stream.once('error', reject);
        }),
      });

      // The write side fails while rows are still being read, so the export has not
      // started finalizing yet: that is the window the guard covers.
      utils.streamTasksSheet.mockImplementationOnce(async () => {
        const failure = Object.assign(new Error('ENOSPC: no space left on device'), {
          code: 'ENOSPC',
        });
        stream.destroyed = true;
        stream.errored = failure;
        stream.emit('error', failure);
        await new Promise((resolve) => setTimeout(resolve, 50));
        return 0;
      });

      await expect(processor.process(projectExportJob())).rejects.toThrow(/ENOSPC/);

      expect(neverSettles).not.toHaveBeenCalled();
      await expect(access(tempPath)).rejects.toThrow();
      expect(cloudinary.uploadFile).not.toHaveBeenCalled();
      // The failure happened before dispatch, so the claim is free for a retry.
      expect(claimsPrisma.rows.get('report:job-1')?.state).toBe('RELEASED');
    });

    it('stops paging when the file stream fails instead of reading on in the background', async () => {
      pageThrough(Array.from({ length: 1_200 }, (_, i) => task(i)));

      const stream = Object.assign(new EventEmitter(), {
        destroyed: false,
        errored: null as Error | null,
        destroy: jest.fn(),
      });
      utils.createStreamingWorkbook.mockReturnValueOnce({
        workbook: { commit: jest.fn(() => new Promise<never>(() => undefined)) },
        stream,
        failure: new Promise<never>((_resolve, reject) => {
          stream.once('error', reject);
        }),
      });

      // The sheet writer keeps pulling pages, as the real one does while it waits for
      // the next batch: without cancellation it reads on after the failure.
      utils.streamTasksSheet.mockImplementationOnce(
        async (_workbook: unknown, _name: string, batches: AsyncIterable<unknown[]>) => {
          const pages = batches[Symbol.asyncIterator]();
          await pages.next();

          const failure = Object.assign(new Error('ENOSPC: no space left on device'), {
            code: 'ENOSPC',
          });
          stream.destroyed = true;
          stream.errored = failure;
          stream.emit('error', failure);

          await new Promise((resolve) => setTimeout(resolve, 30));
          await pages.next();
          return 500;
        },
      );

      await expect(processor.process(projectExportJob())).rejects.toThrow(/ENOSPC/);
      await new Promise((resolve) => setTimeout(resolve, 30));

      // One page was in flight; the next one is never asked for.
      expect(prisma.task.findMany).toHaveBeenCalledTimes(1);
    });

    it('uploads the temp file the streamed workbook was written to', async () => {
      pageThrough([task(0), task(1)]);

      await processor.process(projectExportJob());

      expect(cloudinary.uploadFile).toHaveBeenCalledWith(
        '/tmp/velo-export-spec.xlsx',
        expect.stringMatching(/^tasks-.*\.xlsx$/),
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'velo/exports',
      );
      expect(cloudinary.uploadBuffer).not.toHaveBeenCalled();
    });
  });

  describe('process - BIWEEKLY_PROJECTS_REPORT aggregation', () => {
    it('counts tasks per batch instead of loading every task of every project', async () => {
      prisma.project.findMany.mockResolvedValue([
        {
          id: 'p-1',
          name: 'One',
          status: 'ACTIVE',
          createdAt: new Date('2026-12-01'),
          _count: { members: 4 },
        },
        {
          id: 'p-2',
          name: 'Two',
          status: 'ACTIVE',
          createdAt: new Date('2026-12-02'),
          _count: { members: 2 },
        },
      ]);
      prisma.task.groupBy
        .mockResolvedValueOnce([
          { projectId: 'p-1', status: 'DONE', _count: { _all: 3 } },
          { projectId: 'p-1', status: 'TODO', _count: { _all: 1 } },
        ])
        .mockResolvedValueOnce([{ projectId: 'p-2', _count: { _all: 1 } }]);

      const job = makeJob(ExportJobType.BIWEEKLY_PROJECTS_REPORT, {
        orgId: 'o-1',
        ownerEmail: 'o@a.com',
        ownerName: 'Owner',
        orgName: 'Acme',
      });

      const result = await processor.process(job);

      // No task rows are read at all: the counters come from two grouped queries per batch.
      expect(prisma.task.findMany).not.toHaveBeenCalled();
      expect(prisma.task.groupBy).toHaveBeenCalledTimes(2);
      expect(prisma.task.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          by: ['projectId', 'status'],
          where: { projectId: { in: ['p-1', 'p-2'] }, deletedAt: null },
        }),
      );
      expect(result.rowCount).toBe(2);
      expect(mailer.sendReportEmail).toHaveBeenCalledWith(
        expect.objectContaining({ reportType: 'Bi-Weekly Projects Report', rowCount: 2 }),
      );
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
