import { UnrecoverableError } from 'bullmq';
import { ExportProcessor } from './export.processor';
import { ExportJobType } from '../constants/constants';
import { SideEffectClaimService } from '../services/side-effect-claim.service';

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

function makeLogger() {
  return { log: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() } as any;
}

/** In-memory stand-in for the SideEffectClaim table. */
function makePrismaClaims() {
  const rows = new Map<string, string | null>();
  return {
    rows,
    sideEffectClaim: {
      create: async ({ data }: { data: { key: string } }) => {
        if (rows.has(data.key)) {
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        rows.set(data.key, null);
        return { key: data.key };
      },
      update: async ({ where, data }: { where: { key: string }; data: { result: string } }) => {
        rows.set(where.key, data.result);
        return { key: where.key };
      },
      findUnique: async ({ where }: { where: { key: string } }) =>
        rows.has(where.key) ? { key: where.key, result: rows.get(where.key) } : null,
      deleteMany: async ({ where }: { where: { key: { in: string[] } } }) => {
        let count = 0;
        for (const key of where.key.in) if (rows.delete(key)) count += 1;
        return { count };
      },
    },
  } as any;
}

function makeJob(name: string, data: any, id = 'job-1') {
  return {
    id,
    name,
    data,
    updateProgress: jest.fn().mockResolvedValue(undefined),
  } as any;
}

describe('ExportProcessor', () => {
  let processor: ExportProcessor;
  let prisma: ReturnType<typeof makePrisma>;
  let cloudinary: ReturnType<typeof makeCloudinary>;
  let mailer: ReturnType<typeof makeMailer>;
  let claimsPrisma: ReturnType<typeof makePrismaClaims>;
  let claims: SideEffectClaimService;

  beforeEach(() => {
    prisma = makePrisma();
    cloudinary = makeCloudinary();
    mailer = makeMailer();
    claimsPrisma = makePrismaClaims();
    claims = new SideEffectClaimService(claimsPrisma, makeLogger());
    processor = new ExportProcessor(prisma, cloudinary, mailer, makeLogger(), claims);
  });

  describe('process - PROJECT_TASKS', () => {
    it('fetches tasks, uploads workbook, and returns result', async () => {
      const job = makeJob(ExportJobType.PROJECT_TASKS, { projectId: 'p-1', requesterId: 'u-1' });

      const result = await processor.process(job);

      expect(prisma.task.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ projectId: 'p-1' }) }),
      );
      expect(cloudinary.uploadBuffer).toHaveBeenCalled();
      expect(result).toHaveProperty('downloadUrl');
      expect(result).toHaveProperty('filename');
      expect(result.rowCount).toBe(0);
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

    it('skips upload+email when the claim is already taken and returns the recorded result', async () => {
      await claims.claim('report:job-1');
      await claims.succeed('report:job-1', {
        downloadUrl: 'https://cached.url',
        filename: 'cached.xlsx',
        rowCount: 3,
      });

      const job = makeJob(ExportJobType.WEEKLY_TASKS_REPORT, {
        orgId: 'o-1',
        ownerEmail: 'o@a.com',
        ownerName: 'Owner',
        orgName: 'Acme',
        period: 'weekly-2026-12-28',
      });

      const result = await processor.process(job);

      expect(cloudinary.uploadBuffer).not.toHaveBeenCalled();
      expect(mailer.sendReportEmail).not.toHaveBeenCalled();
      expect(result.downloadUrl).toBe('https://cached.url');
    });

    it('does not re-upload or re-send when the email failed after the upload', async () => {
      mailer.sendReportEmail.mockRejectedValueOnce(
        Object.assign(new Error('socket closed'), { code: 'ETIMEDOUT' }),
      );

      const data = {
        orgId: 'o-1',
        ownerEmail: 'o@a.com',
        ownerName: 'Owner',
        orgName: 'Acme',
        period: 'weekly-2026-12-28',
      };

      await expect(
        processor.process(makeJob(ExportJobType.WEEKLY_TASKS_REPORT, data)),
      ).rejects.toThrow('socket closed');
      await processor.process(makeJob(ExportJobType.WEEKLY_TASKS_REPORT, data));

      expect(cloudinary.uploadBuffer).toHaveBeenCalledTimes(1);
      expect(mailer.sendReportEmail).toHaveBeenCalledTimes(1);
    });

    it('fails a permanent upload rejection on the first attempt', async () => {
      cloudinary.uploadBuffer.mockRejectedValueOnce(
        Object.assign(new Error('Cloudinary rejected the file'), { providerStatus: 400 }),
      );

      await expect(
        processor.process(
          makeJob(ExportJobType.WEEKLY_TASKS_REPORT, {
            orgId: 'o-1',
            ownerEmail: 'o@a.com',
            ownerName: 'Owner',
            orgName: 'Acme',
            period: 'weekly-2026-12-28',
          }),
        ),
      ).rejects.toBeInstanceOf(UnrecoverableError);

      expect(mailer.sendReportEmail).not.toHaveBeenCalled();
      expect(claimsPrisma.rows.size).toBe(0);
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
