import { DelayedError, UnrecoverableError } from 'bullmq';
import { EmailProcessor } from './email.processor';
import { EmailJobType } from '../constants/constants';
import { SideEffectClaimService } from '../services/side-effect-claim.service';
import { makeClaimLogger, makeClaimPrisma } from '../../../test/support/side-effect-claim.fake';

function makeMail() {
  return {
    sendWelcomeEmail: jest.fn().mockResolvedValue(undefined),
    sendVerifyEmail: jest.fn().mockResolvedValue(undefined),
    sendPasswordResetEmail: jest.fn().mockResolvedValue(undefined),
    sendInvitationEmail: jest.fn().mockResolvedValue(undefined),
    sendTaskAssignedEmail: jest.fn().mockResolvedValue(undefined),
    sendMentionEmail: jest.fn().mockResolvedValue(undefined),
    sendCommentEmail: jest.fn().mockResolvedValue(undefined),
    sendDueReminderEmail: jest.fn().mockResolvedValue(undefined),
    sendSubscriptionExpiryWarningEmail: jest.fn().mockResolvedValue(undefined),
  } as any;
}

describe('EmailProcessor', () => {
  let processor: EmailProcessor;
  let mail: ReturnType<typeof makeMail>;
  let logger: ReturnType<typeof makeClaimLogger>;
  let prisma: ReturnType<typeof makeClaimPrisma>;
  let claims: SideEffectClaimService;

  beforeEach(() => {
    mail = makeMail();
    logger = makeClaimLogger();
    prisma = makeClaimPrisma();
    claims = new SideEffectClaimService(prisma, logger);
    processor = new EmailProcessor(mail, logger, claims);
  });

  it('processes WELCOME email job', async () => {
    const job = {
      id: '1',
      name: EmailJobType.WELCOME,
      data: { to: 'a@b.com', name: 'Alice' },
    } as any;
    await processor.process(job);

    expect(mail.sendWelcomeEmail).toHaveBeenCalledWith('a@b.com', 'Alice');
    expect(prisma.rows.get('email:1')).toMatchObject({ state: 'DONE' });
  });

  it('processes VERIFY_EMAIL job', async () => {
    const job = {
      id: '2',
      name: EmailJobType.VERIFY_EMAIL,
      data: { to: 'a@b.com', name: 'Alice', verificationUrl: 'https://v.url' },
    } as any;
    await processor.process(job);

    expect(mail.sendVerifyEmail).toHaveBeenCalledWith('a@b.com', 'Alice', 'https://v.url');
  });

  it('throws error for unknown job type', async () => {
    const job = { id: '9', name: 'UNKNOWN_JOB', data: {} } as any;
    await expect(processor.process(job)).rejects.toThrow('Unsupported email job type: UNKNOWN_JOB');
    await expect(processor.process(job)).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it('onFailed logs job failure details', () => {
    const job = { id: '1', name: EmailJobType.WELCOME, attemptsMade: 3 } as any;
    const err = new Error('SMTP connection refused');

    processor.onFailed(job, err);

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Job welcome (id: 1) failed after 3 attempts'),
      err,
      'EmailProcessor',
    );
  });

  describe('side-effect claim', () => {
    const welcomeJob = () =>
      ({
        id: 'job-1',
        name: EmailJobType.WELCOME,
        data: { to: 'a@b.com', name: 'Alice' },
        token: 'worker-token',
        moveToDelayed: jest.fn().mockResolvedValue(undefined),
        log: jest.fn().mockResolvedValue(1),
      }) as any;

    it('does not send twice when the effect succeeded and the processor threw', async () => {
      // The mail is accepted, then the connection drops before the reply is read.
      mail.sendWelcomeEmail.mockImplementation(async () => {
        throw Object.assign(new Error('socket closed'), { code: 'ETIMEDOUT' });
      });

      await expect(processor.process(welcomeJob())).rejects.toThrow('socket closed');
      // Retry of the same job: the send is not repeated, and the job does not report
      // a send whose outcome nobody knows as completed.
      await expect(processor.process(welcomeJob())).rejects.toThrow(
        /A previous attempt may have completed side effect email:job-1/,
      );

      expect(mail.sendWelcomeEmail).toHaveBeenCalledTimes(1);
      expect(prisma.rows.get('email:job-1')?.state).toBe('UNCERTAIN');
    });

    it('delays the job until the holding lease ends instead of failing the attempt', async () => {
      // Another worker took the claim and its lease is still running.
      await expect(claims.claim('email:job-1', { leaseMs: 60_000 })).resolves.toBe('acquired');
      const leaseEnd = prisma.rows.get('email:job-1')?.lockedUntil;
      const job = welcomeJob();

      await expect(processor.process(job)).rejects.toBeInstanceOf(DelayedError);

      expect(job.moveToDelayed).toHaveBeenCalledWith(leaseEnd?.getTime(), 'worker-token');
      expect(job.log).toHaveBeenCalledWith(
        expect.stringMatching(/is still owned by another worker/),
      );

      expect(mail.sendWelcomeEmail).not.toHaveBeenCalled();
      // The other worker's row is untouched, so it still completes its own send.
      expect(prisma.rows.get('email:job-1')?.state).toBe('PENDING');
    });

    it('writes the dispatch marker before the send', async () => {
      mail.sendWelcomeEmail.mockImplementationOnce(async () => {
        expect(prisma.rows.get('email:job-1')?.dispatchedAt).toBeInstanceOf(Date);
      });

      await processor.process(welcomeJob());

      expect(mail.sendWelcomeEmail).toHaveBeenCalledTimes(1);
    });

    it('does not send when the dispatch marker cannot be written', async () => {
      jest.spyOn(claims, 'markDispatched').mockRejectedValueOnce(new Error('database down'));

      await expect(processor.process(welcomeJob())).rejects.toThrow('database down');

      expect(mail.sendWelcomeEmail).not.toHaveBeenCalled();
    });

    it('never repeats a send whose dispatched worker died before completing', async () => {
      const { acquired, token } = await claims.acquire(['email:job-1'], {
        now: new Date(Date.now() - 10 * 60 * 1000),
      });
      await claims.markDispatched(acquired, token);

      await expect(processor.process(welcomeJob())).rejects.toThrow(
        /may have completed side effect email:job-1/,
      );

      expect(mail.sendWelcomeEmail).not.toHaveBeenCalled();
      expect(prisma.rows.get('email:job-1')?.state).toBe('UNCERTAIN');
    });

    it('takes over an expired lease and sends', async () => {
      await claims.claim('email:job-1', { now: new Date(Date.now() - 10 * 60 * 1000) });

      await processor.process(welcomeJob());

      expect(mail.sendWelcomeEmail).toHaveBeenCalledTimes(1);
      expect(prisma.rows.get('email:job-1')?.state).toBe('DONE');
    });

    it('releases the claim on a connection failure so the retry still sends', async () => {
      mail.sendWelcomeEmail
        .mockRejectedValueOnce(
          Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        )
        .mockResolvedValueOnce(undefined);

      await expect(processor.process(welcomeJob())).rejects.toThrow('ECONNREFUSED');
      await processor.process(welcomeJob());

      expect(mail.sendWelcomeEmail).toHaveBeenCalledTimes(2);
    });

    it('releases the claim when the failure is nested inside a fetch error', async () => {
      const nested = new TypeError('fetch failed');
      (nested as { cause?: unknown }).cause = Object.assign(new Error('connect ECONNREFUSED'), {
        code: 'ECONNREFUSED',
      });

      mail.sendWelcomeEmail.mockRejectedValueOnce(nested).mockResolvedValueOnce(undefined);

      await expect(processor.process(welcomeJob())).rejects.toThrow('fetch failed');
      await processor.process(welcomeJob());

      expect(mail.sendWelcomeEmail).toHaveBeenCalledTimes(2);
    });

    it('fails a permanent rejection on the first attempt and frees the claim', async () => {
      mail.sendWelcomeEmail.mockRejectedValue(
        Object.assign(new Error('Mailbox not found'), { responseCode: 550 }),
      );

      await expect(processor.process(welcomeJob())).rejects.toBeInstanceOf(UnrecoverableError);
      expect(mail.sendWelcomeEmail).toHaveBeenCalledTimes(1);
      expect(prisma.rows.get('email:job-1')?.state).toBe('RELEASED');
    });

    it('claims a due reminder by task and due date as well as by job id', async () => {
      const data = {
        to: 'a@b.com',
        name: 'Alice',
        taskTitle: 'Ship it',
        dueDate: 'Monday, December 28',
        taskUrl: 'https://app/tasks/t-1',
        taskId: 't-1',
        dueDateKey: '2026-12-28',
      };

      await processor.process({ id: 'job-a', name: EmailJobType.DUE_REMINDER, data } as any);
      // A new job from a later scheduler run for the same task and due date.
      await processor.process({ id: 'job-b', name: EmailJobType.DUE_REMINDER, data } as any);

      expect(mail.sendDueReminderEmail).toHaveBeenCalledTimes(1);
      expect(prisma.rows.has('due-reminder:t-1:2026-12-28')).toBe(true);
    });

    it('delivers a legacy due reminder that carries no business identifiers', async () => {
      const legacy = {
        to: 'a@b.com',
        name: 'Alice',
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

      // No shared `due-reminder:undefined:undefined` key: both reminders are delivered.
      expect(mail.sendDueReminderEmail).toHaveBeenCalledTimes(2);
      expect(prisma.rows.has('due-reminder:undefined:undefined')).toBe(false);
    });

    it('claims a subscription warning by org and period as well as by job id', async () => {
      const data = {
        email: 'owner@acme.com',
        orgName: 'Acme',
        expiresAt: '2027-01-04T00:00:00.000Z',
        orgId: 'org-1',
      };

      await processor.process({
        id: 'job-c',
        name: EmailJobType.SUBSCRIPTION_EXPIRY_WARNING,
        data,
      } as any);
      await processor.process({
        id: 'job-d',
        name: EmailJobType.SUBSCRIPTION_EXPIRY_WARNING,
        data,
      } as any);

      expect(mail.sendSubscriptionExpiryWarningEmail).toHaveBeenCalledTimes(1);
      expect(prisma.rows.has('subscription-expiry-warning:org-1:2027-01-04T00:00:00.000Z')).toBe(
        true,
      );
    });

    it('delivers a legacy subscription warning that carries no org id', async () => {
      const legacy = {
        email: 'owner@acme.com',
        orgName: 'Acme',
        expiresAt: '2027-01-04T00:00:00.000Z',
      };

      await processor.process({
        id: 'legacy-c',
        name: EmailJobType.SUBSCRIPTION_EXPIRY_WARNING,
        data: legacy,
      } as any);
      await processor.process({
        id: 'legacy-d',
        name: EmailJobType.SUBSCRIPTION_EXPIRY_WARNING,
        data: legacy,
      } as any);

      expect(mail.sendSubscriptionExpiryWarningEmail).toHaveBeenCalledTimes(2);
      expect(
        prisma.rows.has('subscription-expiry-warning:undefined:2027-01-04T00:00:00.000Z'),
      ).toBe(false);
    });
  });
});
