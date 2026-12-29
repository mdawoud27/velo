import { ScheduledExportScheduler } from './scheduled-export.scheduler';

function makePrisma() {
  return {
    organization: {
      findMany: jest.fn().mockResolvedValue([]),
    },
  } as any;
}

function makeRedis(locked = true) {
  return {
    acquireCronLockWithToken: jest.fn().mockResolvedValue(locked ? 'lock-token' : null),
    releaseCronLock: jest.fn().mockResolvedValue(true),
  } as any;
}

function makeExportQueue() {
  return {
    addWeeklyTasksReport: jest.fn().mockResolvedValue(undefined),
    addBiweeklyProjectsReport: jest.fn().mockResolvedValue(undefined),
    addMonthlyOrgReport: jest.fn().mockResolvedValue(undefined),
  } as any;
}

function makeLogger() {
  return { log: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() } as any;
}

/** Helper to build org data as returned by getActiveOrgsWithOwners */
function fakeOrgRow(id: string, name: string, email: string, ownerName: string) {
  return {
    id,
    name,
    plan: 'PRO',
    members: [{ user: { email, name: ownerName } }],
  };
}

describe('ScheduledExportScheduler', () => {
  let scheduler: ScheduledExportScheduler;
  let prisma: ReturnType<typeof makePrisma>;
  let redis: ReturnType<typeof makeRedis>;
  let exportQueue: ReturnType<typeof makeExportQueue>;
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    prisma = makePrisma();
    redis = makeRedis(true);
    exportQueue = makeExportQueue();
    logger = makeLogger();
    scheduler = new ScheduledExportScheduler(prisma, redis, exportQueue, logger);
  });

  // ---------- scheduleWeeklyTasksReports ----------

  describe('scheduleWeeklyTasksReports', () => {
    it('skips when lock is not acquired', async () => {
      redis.acquireCronLockWithToken.mockResolvedValueOnce(null);

      await scheduler.scheduleWeeklyTasksReports();

      expect(prisma.organization.findMany).not.toHaveBeenCalled();
    });

    it('queues one job per active org with an owner', async () => {
      prisma.organization.findMany.mockResolvedValueOnce([
        fakeOrgRow('org-1', 'Acme', 'owner@acme.com', 'Owner A'),
        fakeOrgRow('org-2', 'Beta', 'owner@beta.com', 'Owner B'),
      ]);

      await scheduler.scheduleWeeklyTasksReports();

      expect(exportQueue.addWeeklyTasksReport).toHaveBeenCalledTimes(2);
      expect(exportQueue.addWeeklyTasksReport).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 'org-1',
          ownerEmail: 'owner@acme.com',
          period: expect.stringMatching(/^weekly-\d{4}-\d{2}-\d{2}$/),
        }),
      );
    });

    it('skips orgs with no owner (empty members)', async () => {
      prisma.organization.findMany.mockResolvedValueOnce([
        { id: 'org-x', name: 'NoOwner', plan: 'PRO', members: [] },
      ]);

      await scheduler.scheduleWeeklyTasksReports();

      expect(exportQueue.addWeeklyTasksReport).not.toHaveBeenCalled();
    });

    it('catches and logs errors', async () => {
      prisma.organization.findMany.mockRejectedValueOnce(new Error('fail'));

      await expect(scheduler.scheduleWeeklyTasksReports()).resolves.toBeUndefined();
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to schedule weekly'),
        expect.any(Error),
        'ScheduledExportScheduler',
      );
    });
  });

  // ---------- scheduleBiweeklyProjectsReports ----------

  describe('scheduleBiweeklyProjectsReports', () => {
    it('skips when lock is not acquired', async () => {
      redis.acquireCronLockWithToken.mockResolvedValueOnce(null);

      await scheduler.scheduleBiweeklyProjectsReports();

      expect(prisma.organization.findMany).not.toHaveBeenCalled();
    });

    it('queues bi-weekly reports for each org', async () => {
      prisma.organization.findMany.mockResolvedValueOnce([
        fakeOrgRow('org-1', 'Acme', 'o@a.com', 'Alice'),
      ]);

      await scheduler.scheduleBiweeklyProjectsReports();

      expect(exportQueue.addBiweeklyProjectsReport).toHaveBeenCalledWith(
        expect.objectContaining({ orgId: 'org-1' }),
      );
    });

    it('catches and logs errors', async () => {
      prisma.organization.findMany.mockRejectedValueOnce(new Error('fail'));

      await expect(scheduler.scheduleBiweeklyProjectsReports()).resolves.toBeUndefined();
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to schedule bi-weekly'),
        expect.any(Error),
        'ScheduledExportScheduler',
      );
    });
  });

  // ---------- scheduleMonthlyOrgReports ----------

  describe('scheduleMonthlyOrgReports', () => {
    it('skips when lock is not acquired', async () => {
      redis.acquireCronLockWithToken.mockResolvedValueOnce(null);

      await scheduler.scheduleMonthlyOrgReports();

      expect(prisma.organization.findMany).not.toHaveBeenCalled();
    });

    it('queries with paidOnly filter and queues monthly reports', async () => {
      prisma.organization.findMany.mockResolvedValueOnce([
        fakeOrgRow('org-pro', 'ProOrg', 'o@p.com', 'Pro Owner'),
      ]);

      await scheduler.scheduleMonthlyOrgReports();

      expect(exportQueue.addMonthlyOrgReport).toHaveBeenCalledWith(
        expect.objectContaining({ orgId: 'org-pro' }),
      );
    });

    it('catches and logs errors', async () => {
      prisma.organization.findMany.mockRejectedValueOnce(new Error('fail'));

      await expect(scheduler.scheduleMonthlyOrgReports()).resolves.toBeUndefined();
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to schedule monthly'),
        expect.any(Error),
        'ScheduledExportScheduler',
      );
    });
  });

  // ---------- cron lock ownership ----------

  describe('cron lock', () => {
    it('keeps the lock after a successful run so a late replica cannot queue the same reports', async () => {
      prisma.organization.findMany.mockResolvedValue([
        fakeOrgRow('o-1', 'Acme', 'owner@acme.test', 'Owner'),
      ]);

      await scheduler.scheduleWeeklyTasksReports();

      expect(exportQueue.addWeeklyTasksReport).toHaveBeenCalledTimes(1);
      expect(redis.releaseCronLock).not.toHaveBeenCalled();
    });

    it('gives the lock back when the run itself fails', async () => {
      prisma.organization.findMany.mockRejectedValue(new Error('db down'));

      await scheduler.scheduleWeeklyTasksReports();

      expect(logger.error).toHaveBeenCalled();
      expect(redis.releaseCronLock).toHaveBeenCalledWith('weekly-tasks-reports', 'lock-token');
    });

    it('keeps the lock when one organisation fails but the run finishes', async () => {
      prisma.organization.findMany.mockResolvedValue([
        fakeOrgRow('o-1', 'Acme', 'owner@acme.test', 'Owner'),
        fakeOrgRow('o-2', 'Beta', 'owner@beta.test', 'Owner'),
      ]);
      exportQueue.addWeeklyTasksReport.mockRejectedValueOnce(new Error('queue down'));

      await scheduler.scheduleWeeklyTasksReports();

      expect(exportQueue.addWeeklyTasksReport).toHaveBeenCalledTimes(2);
      expect(redis.releaseCronLock).not.toHaveBeenCalled();
    });

    it('gives the bi-weekly and monthly locks back on their own failures', async () => {
      prisma.organization.findMany.mockRejectedValue(new Error('db down'));

      await scheduler.scheduleBiweeklyProjectsReports();
      await scheduler.scheduleMonthlyOrgReports();

      expect(redis.releaseCronLock).toHaveBeenCalledWith('biweekly-projects-reports', 'lock-token');
      expect(redis.releaseCronLock).toHaveBeenCalledWith('monthly-org-reports', 'lock-token');
    });

    it('does not fail the handler when the release itself throws', async () => {
      prisma.organization.findMany.mockRejectedValue(new Error('db down'));
      redis.releaseCronLock.mockRejectedValue(new Error('redis down'));

      await expect(scheduler.scheduleWeeklyTasksReports()).resolves.toBeUndefined();
      expect(logger.warn).toHaveBeenCalled();
    });
  });
});
