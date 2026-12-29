import { DueDateScheduler } from './due-date.scheduler';

function makePrisma() {
  return {
    task: { findMany: jest.fn().mockResolvedValue([]) },
  } as any;
}

function makeEmailQueue() {
  return { addDueReminderEmail: jest.fn().mockResolvedValue(undefined) } as any;
}

function makeRedis(locked = true) {
  return {
    acquireCronLockWithToken: jest.fn().mockResolvedValue(locked ? 'lock-token' : null),
    releaseCronLock: jest.fn().mockResolvedValue(true),
  } as any;
}

function makeLogger() {
  return { log: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() } as any;
}

describe('DueDateScheduler', () => {
  let scheduler: DueDateScheduler;
  let prisma: ReturnType<typeof makePrisma>;
  let emailQueue: ReturnType<typeof makeEmailQueue>;
  let redis: ReturnType<typeof makeRedis>;
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    prisma = makePrisma();
    emailQueue = makeEmailQueue();
    redis = makeRedis(true);
    logger = makeLogger();
    scheduler = new DueDateScheduler(prisma, emailQueue, redis, logger);
  });

  it('skips execution if cron lock acquisition fails', async () => {
    redis.acquireCronLockWithToken.mockResolvedValueOnce(null);
    await scheduler.runNow();

    expect(prisma.task.findMany).not.toHaveBeenCalled();
  });

  it('queries tasks due in the next 24 hours and enqueues reminder emails', async () => {
    const task = {
      id: 't-1',
      title: 'Finish report',
      dueDate: new Date(Date.now() + 12 * 3600 * 1000),
      assignee: { id: 'u-1', email: 'u1@test.com', name: 'User 1' },
    };
    prisma.task.findMany.mockResolvedValueOnce([task]);

    await scheduler.runNow();

    expect(emailQueue.addDueReminderEmail).toHaveBeenCalledWith(
      task.assignee,
      expect.objectContaining({
        taskTitle: 'Finish report',
        taskId: 't-1',
        dueDateKey: task.dueDate.toISOString().slice(0, 10),
      }),
    );
  });

  // ---------- cron lock ownership ----------

  describe('cron lock', () => {
    const task = () => ({
      id: 't-1',
      title: 'Finish report',
      dueDate: new Date(Date.now() + 12 * 3600 * 1000),
      assignee: { id: 'u-1', email: 'u1@test.com', name: 'User 1' },
    });

    it('keeps the lock after a successful run so a late replica cannot repeat the reminders', async () => {
      prisma.task.findMany.mockResolvedValueOnce([task()]);

      await scheduler.runNow();

      expect(emailQueue.addDueReminderEmail).toHaveBeenCalledTimes(1);
      expect(redis.releaseCronLock).not.toHaveBeenCalled();
    });

    it('keeps the lock when the run found nothing to send', async () => {
      prisma.task.findMany.mockResolvedValueOnce([]);

      await scheduler.runNow();

      expect(redis.releaseCronLock).not.toHaveBeenCalled();
    });

    it('gives the lock back when the run fails', async () => {
      prisma.task.findMany.mockRejectedValueOnce(new Error('DB down'));

      await scheduler.runNow();

      expect(logger.error).toHaveBeenCalled();
      expect(redis.releaseCronLock).toHaveBeenCalledWith('due-date-reminders', 'lock-token');
    });

    it('keeps the lock when one task fails but the run finishes', async () => {
      prisma.task.findMany.mockResolvedValueOnce([task(), { ...task(), id: 't-2' }]);
      emailQueue.addDueReminderEmail.mockRejectedValueOnce(new Error('queue down'));

      await scheduler.runNow();

      expect(emailQueue.addDueReminderEmail).toHaveBeenCalledTimes(2);
      expect(redis.releaseCronLock).not.toHaveBeenCalled();
    });

    it('does not fail the handler when the release itself throws', async () => {
      prisma.task.findMany.mockRejectedValueOnce(new Error('DB down'));
      redis.releaseCronLock.mockRejectedValueOnce(new Error('redis down'));

      await expect(scheduler.runNow()).resolves.toBeUndefined();
      expect(logger.warn).toHaveBeenCalled();
    });
  });
});
