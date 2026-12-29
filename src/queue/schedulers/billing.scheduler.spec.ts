import { BillingScheduler } from './billing.scheduler';

function makePrisma() {
  return {
    organization: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  } as any;
}

function makeEmailQueue() {
  return { addSubscriptionExpiryWarning: jest.fn().mockResolvedValue(undefined) } as any;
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

describe('BillingScheduler', () => {
  let scheduler: BillingScheduler;
  let prisma: ReturnType<typeof makePrisma>;
  let emailQueue: ReturnType<typeof makeEmailQueue>;
  let redis: ReturnType<typeof makeRedis>;
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    prisma = makePrisma();
    emailQueue = makeEmailQueue();
    redis = makeRedis(true);
    logger = makeLogger();
    scheduler = new BillingScheduler(prisma, emailQueue, redis, logger);
  });

  // ---------- warnExpiringSubscriptions ----------

  describe('warnExpiringSubscriptions', () => {
    it('skips execution when cron lock acquisition fails', async () => {
      redis.acquireCronLockWithToken.mockResolvedValueOnce(null);

      await scheduler.warnExpiringSubscriptions();

      expect(prisma.organization.findMany).not.toHaveBeenCalled();
    });

    it('sends expiry warnings for each org with an owner', async () => {
      const expiresAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
      prisma.organization.findMany.mockResolvedValueOnce([
        {
          id: 'org-1',
          name: 'Acme',
          plan: 'PRO',
          stripeCurrentPeriodEnd: expiresAt,
          members: [{ user: { email: 'owner@acme.com', name: 'Owner', notifPreferences: null } }],
        },
      ]);

      await scheduler.warnExpiringSubscriptions();

      expect(emailQueue.addSubscriptionExpiryWarning).toHaveBeenCalledWith({
        email: 'owner@acme.com',
        orgName: 'Acme',
        expiresAt,
        orgId: 'org-1',
      });
    });

    it('skips orgs without an owner and logs a warning', async () => {
      prisma.organization.findMany.mockResolvedValueOnce([
        {
          id: 'org-2',
          name: 'EmptyOrg',
          plan: 'BUSINESS',
          stripeCurrentPeriodEnd: new Date(),
          members: [],
        },
      ]);

      await scheduler.warnExpiringSubscriptions();

      expect(emailQueue.addSubscriptionExpiryWarning).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('org-2'));
    });

    it('catches and logs errors without rethrowing', async () => {
      prisma.organization.findMany.mockRejectedValueOnce(new Error('DB down'));

      await expect(scheduler.warnExpiringSubscriptions()).resolves.toBeUndefined();
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Subscription expiry warning cron failed'),
        expect.any(Error),
        'BillingScheduler',
      );
    });
  });

  // ---------- downgradeExpiredSubscriptions ----------

  describe('downgradeExpiredSubscriptions', () => {
    it('skips execution when cron lock acquisition fails', async () => {
      redis.acquireCronLockWithToken.mockResolvedValueOnce(null);

      await scheduler.downgradeExpiredSubscriptions();

      expect(prisma.organization.updateMany).not.toHaveBeenCalled();
    });

    it('downgrades expired orgs and logs count', async () => {
      prisma.organization.updateMany.mockResolvedValueOnce({ count: 3 });

      await scheduler.downgradeExpiredSubscriptions();

      expect(prisma.organization.updateMany).toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Downgraded 3'));
    });

    it('does not log when no orgs are downgraded', async () => {
      prisma.organization.updateMany.mockResolvedValueOnce({ count: 0 });

      await scheduler.downgradeExpiredSubscriptions();

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('catches and logs errors without rethrowing', async () => {
      prisma.organization.updateMany.mockRejectedValueOnce(new Error('DB error'));

      await expect(scheduler.downgradeExpiredSubscriptions()).resolves.toBeUndefined();
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Subscription downgrade cron failed'),
        expect.any(Error),
        'BillingScheduler',
      );
    });
  });

  // ---------- cron lock ownership ----------

  describe('cron lock', () => {
    const org = (id: string, email: string) => ({
      id,
      name: `Org ${id}`,
      plan: 'PRO',
      stripeCurrentPeriodEnd: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
      members: [{ user: { email, name: 'Owner', notifPreferences: null } }],
    });

    it('keeps the expiry-warning lock after a successful run', async () => {
      prisma.organization.findMany.mockResolvedValueOnce([org('org-1', 'owner@acme.test')]);

      await scheduler.warnExpiringSubscriptions();

      expect(emailQueue.addSubscriptionExpiryWarning).toHaveBeenCalledTimes(1);
      expect(redis.releaseCronLock).not.toHaveBeenCalled();
    });

    it('gives the expiry-warning lock back when the run fails', async () => {
      prisma.organization.findMany.mockRejectedValueOnce(new Error('DB down'));

      await scheduler.warnExpiringSubscriptions();

      expect(redis.releaseCronLock).toHaveBeenCalledWith(
        'subscription-expiry-warnings',
        'lock-token',
      );
    });

    it('keeps the expiry-warning lock when one org fails but the run finishes', async () => {
      prisma.organization.findMany.mockResolvedValueOnce([
        org('org-1', 'owner@acme.test'),
        org('org-2', 'owner@beta.test'),
      ]);
      emailQueue.addSubscriptionExpiryWarning.mockRejectedValueOnce(new Error('queue down'));

      await scheduler.warnExpiringSubscriptions();

      expect(emailQueue.addSubscriptionExpiryWarning).toHaveBeenCalledTimes(2);
      expect(redis.releaseCronLock).not.toHaveBeenCalled();
    });

    it('keeps the downgrade lock after a successful run', async () => {
      prisma.organization.updateMany.mockResolvedValueOnce({ count: 2 });

      await scheduler.downgradeExpiredSubscriptions();

      expect(redis.releaseCronLock).not.toHaveBeenCalled();
    });

    it('gives the downgrade lock back when the run fails', async () => {
      prisma.organization.updateMany.mockRejectedValueOnce(new Error('DB down'));

      await scheduler.downgradeExpiredSubscriptions();

      expect(redis.releaseCronLock).toHaveBeenCalledWith('subscription-downgrade', 'lock-token');
    });

    it('does not fail the handler when the release itself throws', async () => {
      prisma.organization.updateMany.mockRejectedValueOnce(new Error('DB down'));
      redis.releaseCronLock.mockRejectedValueOnce(new Error('redis down'));

      await expect(scheduler.downgradeExpiredSubscriptions()).resolves.toBeUndefined();
      expect(logger.warn).toHaveBeenCalled();
    });
  });
});
