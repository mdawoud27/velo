import { ExportQueueService } from './export-queue.service';
import { SideEffectClaimService } from './side-effect-claim.service';
import { ExportJobType, EXPORT_JOB_OPTIONS } from '../constants/constants';
import { ForbiddenException } from '@nestjs/common';
import { ResourceNotFoundException } from 'src/common/exceptions';
import { makeClaimLogger, makeClaimPrisma } from '../../../test/support/side-effect-claim.fake';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A scheduled report enqueues under its own job id, so the options carry one. */
const reportOptions = () => ({ ...EXPORT_JOB_OPTIONS, jobId: expect.any(String) });

function makeQueue() {
  return {
    add: jest.fn().mockResolvedValue({ id: 'job-1' }),
    getJob: jest.fn(),
  } as any;
}

describe('ExportQueueService', () => {
  let service: ExportQueueService;
  let queue: ReturnType<typeof makeQueue>;
  let claims: SideEffectClaimService;
  let claimsPrisma: ReturnType<typeof makeClaimPrisma>;

  beforeEach(() => {
    queue = makeQueue();
    claimsPrisma = makeClaimPrisma();
    claims = new SideEffectClaimService(claimsPrisma, makeClaimLogger());
    service = new ExportQueueService(queue, claims);
  });

  describe('addProjectExportJob', () => {
    const data = { projectId: 'p-1', requesterId: 'u-1', orgId: 'o-1' };

    it('gives every new request its own job id', async () => {
      await service.addProjectExportJob(data);
      await service.addProjectExportJob(data);

      const first = queue.add.mock.calls[0][2].jobId as string;
      const second = queue.add.mock.calls[1][2].jobId as string;

      expect(first).toMatch(/^project-export-p-1-u-1-.+/);
      expect(second).toMatch(/^project-export-p-1-u-1-.+/);
      // A new request is a new job, so it re-reads the tasks instead of reusing a
      // claim and workbook left by an earlier, already evicted job.
      expect(second).not.toBe(first);
    });

    it('records the request discriminator in the payload', async () => {
      await service.addProjectExportJob(data);

      const [name, payload, options] = queue.add.mock.calls[0];
      expect(name).toBe(ExportJobType.PROJECT_TASKS);
      expect(payload).toEqual({ ...data, requestId: expect.any(String) });
      expect(options.jobId).toContain(payload.requestId);
    });
  });

  describe('addWeeklyTasksReport', () => {
    it('enqueues a weekly tasks report job', async () => {
      const data = { orgId: 'o-1', ownerEmail: 'e@x.com', ownerName: 'A', orgName: 'Org' };
      await service.addWeeklyTasksReport(data);
      expect(queue.add).toHaveBeenCalledWith(
        ExportJobType.WEEKLY_TASKS_REPORT,
        data,
        reportOptions(),
      );
    });
  });

  describe('addBiweeklyProjectsReport', () => {
    it('enqueues a bi-weekly projects report job', async () => {
      const data = { orgId: 'o-1', ownerEmail: 'e@x.com', ownerName: 'A', orgName: 'Org' };
      await service.addBiweeklyProjectsReport(data);
      expect(queue.add).toHaveBeenCalledWith(
        ExportJobType.BIWEEKLY_PROJECTS_REPORT,
        data,
        reportOptions(),
      );
    });
  });

  describe('addMonthlyOrgReport', () => {
    it('enqueues a monthly org report job', async () => {
      const data = { orgId: 'o-1', ownerEmail: 'e@x.com', ownerName: 'A', orgName: 'Org' };
      await service.addMonthlyOrgReport(data);
      expect(queue.add).toHaveBeenCalledWith(
        ExportJobType.MONTHLY_ORG_REPORT,
        data,
        reportOptions(),
      );
    });
  });

  describe('scheduled report job ids', () => {
    const data = { orgId: 'o-1', ownerEmail: 'e@x.com', ownerName: 'A', orgName: 'Org' };

    it('gives each scheduler run of a report its own job id', async () => {
      await service.addWeeklyTasksReport(data);
      await service.addWeeklyTasksReport(data);

      const first = queue.add.mock.calls[0][2].jobId as string;
      const second = queue.add.mock.calls[1][2].jobId as string;

      expect(first).toMatch(UUID_V4);
      expect(second).toMatch(UUID_V4);
      // The period key still dedupes a re-run; the job id only has to belong to this
      // enqueue, so a Redis counter restart cannot hand it to a claim that is already done.
      expect(second).not.toBe(first);
    });

    it('sets an id on every scheduled report it enqueues', async () => {
      await service.addWeeklyTasksReport(data);
      await service.addBiweeklyProjectsReport(data);
      await service.addMonthlyOrgReport(data);

      const ids = queue.add.mock.calls.map((call: any[]) => call[2].jobId as string);

      expect(ids).toHaveLength(3);
      ids.forEach((id) => expect(id).toMatch(UUID_V4));
      expect(new Set(ids).size).toBe(3);
    });
  });

  describe('getJobStatus', () => {
    it('returns status for a valid completed job', async () => {
      queue.getJob.mockResolvedValueOnce({
        data: { projectId: 'p-1', requesterId: 'u-1' },
        getState: jest.fn().mockResolvedValue('completed'),
        returnvalue: { downloadUrl: 'https://dl.url', filename: 'f.xlsx', rowCount: 10 },
        progress: 100,
      });

      const result = await service.getJobStatus('job-1', 'p-1', 'u-1');

      expect(result).toEqual({
        jobId: 'job-1',
        status: 'completed',
        progress: 100,
        downloadUrl: 'https://dl.url',
        filename: 'f.xlsx',
        rowCount: 10,
        failedReason: null,
      });
    });

    it('throws ResourceNotFoundException when job not found', async () => {
      queue.getJob.mockResolvedValueOnce(null);

      await expect(service.getJobStatus('nope', 'p-1', 'u-1')).rejects.toThrow(
        ResourceNotFoundException,
      );
    });

    it('throws ResourceNotFoundException when projectId does not match', async () => {
      queue.getJob.mockResolvedValueOnce({
        data: { projectId: 'other-project', requesterId: 'u-1' },
      });

      await expect(service.getJobStatus('job-1', 'p-1', 'u-1')).rejects.toThrow(
        ResourceNotFoundException,
      );
    });

    it('throws ForbiddenException when requesterId does not match', async () => {
      queue.getJob.mockResolvedValueOnce({
        data: { projectId: 'p-1', requesterId: 'other-user' },
      });

      await expect(service.getJobStatus('job-1', 'p-1', 'u-1')).rejects.toThrow(ForbiddenException);
    });

    it('returns failedReason for failed jobs', async () => {
      queue.getJob.mockResolvedValueOnce({
        data: { projectId: 'p-1', requesterId: 'u-1' },
        getState: jest.fn().mockResolvedValue('failed'),
        returnvalue: null,
        progress: 40,
        failedReason: 'Upload timeout',
      });

      const result = await service.getJobStatus('job-1', 'p-1', 'u-1');

      expect(result.failedReason).toBe('Upload timeout');
      expect(result.downloadUrl).toBeNull();
    });

    it('reports an attempt whose effect may have landed as failed, not completed', async () => {
      // The queue still holds the job as completed, but the claim says the upload may
      // have landed without a recorded URL.
      queue.getJob.mockResolvedValueOnce({
        data: { projectId: 'p-1', requesterId: 'u-1' },
        getState: jest.fn().mockResolvedValue('completed'),
        returnvalue: null,
        progress: 100,
      });
      const { acquired, token } = await claims.acquire(['report:job-1']);
      const error = Object.assign(new Error('socket closed'), { code: 'ETIMEDOUT' });
      await expect(claims.fail(acquired, token, error)).rejects.toBe(error);

      const result = await service.getJobStatus('job-1', 'p-1', 'u-1');

      expect(result.status).toBe('failed');
      expect(result.downloadUrl).toBeNull();
      expect(result.filename).toBeNull();
      expect(result.rowCount).toBeNull();
      expect(result.failedReason).toMatch(/may have completed side effect report:job-1/);
    });

    it('answers from the claim result once the job has been removed from the queue', async () => {
      // Retention dropped the completed job; the file is still on Cloudinary.
      queue.getJob.mockResolvedValueOnce(null);
      const { acquired, token } = await claims.acquire(['report:job-1']);
      await claims.complete(acquired, token, {
        downloadUrl: 'https://dl.url',
        filename: 'f.xlsx',
        rowCount: 10,
        context: { projectId: 'p-1', requesterId: 'u-1' },
      });

      const result = await service.getJobStatus('job-1', 'p-1', 'u-1');

      expect(result.status).toBe('completed');
      expect(result.downloadUrl).toBe('https://dl.url');
      expect(result.filename).toBe('f.xlsx');
      expect(result.rowCount).toBe(10);
    });

    it('still refuses a removed job to another project or requester', async () => {
      queue.getJob.mockResolvedValue(null);
      const { acquired, token } = await claims.acquire(['report:job-2']);
      await claims.complete(acquired, token, {
        downloadUrl: 'https://dl.url',
        filename: 'f.xlsx',
        rowCount: 10,
        context: { projectId: 'p-1', requesterId: 'u-1' },
      });

      await expect(service.getJobStatus('job-2', 'other-project', 'u-1')).rejects.toThrow(
        ResourceNotFoundException,
      );
      await expect(service.getJobStatus('job-2', 'p-1', 'other-user')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('reports a completed job whose claim is done with its recorded result', async () => {
      queue.getJob.mockResolvedValueOnce({
        data: { projectId: 'p-1', requesterId: 'u-1' },
        getState: jest.fn().mockResolvedValue('completed'),
        returnvalue: { downloadUrl: 'https://dl.url', filename: 'f.xlsx', rowCount: 10 },
        progress: 100,
      });
      const { acquired, token } = await claims.acquire(['report:job-1']);
      await claims.complete(acquired, token, {
        downloadUrl: 'https://dl.url',
        filename: 'f.xlsx',
        rowCount: 10,
      });

      const result = await service.getJobStatus('job-1', 'p-1', 'u-1');

      expect(result.status).toBe('completed');
      expect(result.downloadUrl).toBe('https://dl.url');
    });

    it('answers an uncertain removed job to the request that owns it', async () => {
      // Retention dropped the job after an attempt whose upload may have landed.
      queue.getJob.mockResolvedValue(null);
      const { acquired, token } = await claims.acquire(['report:job-3'], {
        identity: { projectId: 'p-1', requesterId: 'u-1' },
      });
      const error = Object.assign(new Error('socket closed'), { code: 'ETIMEDOUT' });
      await expect(claims.fail(acquired, token, error)).rejects.toBe(error);

      const result = await service.getJobStatus('job-3', 'p-1', 'u-1');

      expect(result.status).toBe('failed');
      expect(result.downloadUrl).toBeNull();
      expect(result.failedReason).toMatch(/may have completed side effect report:job-3/);
    });

    it('refuses an uncertain removed job to another project or requester', async () => {
      queue.getJob.mockResolvedValue(null);
      const { acquired, token } = await claims.acquire(['report:job-4'], {
        identity: { projectId: 'p-1', requesterId: 'u-1' },
      });
      const error = Object.assign(new Error('socket closed'), { code: 'ETIMEDOUT' });
      await expect(claims.fail(acquired, token, error)).rejects.toBe(error);

      await expect(service.getJobStatus('job-4', 'other-project', 'u-1')).rejects.toThrow(
        ResourceNotFoundException,
      );
      await expect(service.getJobStatus('job-4', 'p-1', 'other-user')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('refuses an uncertain removed job whose claim recorded no identity', async () => {
      // A claim taken before the identity was recorded cannot be tied to the caller.
      queue.getJob.mockResolvedValue(null);
      const { acquired, token } = await claims.acquire(['report:job-5']);
      const error = Object.assign(new Error('socket closed'), { code: 'ETIMEDOUT' });
      await expect(claims.fail(acquired, token, error)).rejects.toBe(error);

      await expect(service.getJobStatus('job-5', 'p-1', 'u-1')).rejects.toThrow(
        ResourceNotFoundException,
      );
    });
  });
});
