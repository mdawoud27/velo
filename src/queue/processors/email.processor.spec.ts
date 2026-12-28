import { UnrecoverableError } from 'bullmq';
import { EmailProcessor } from './email.processor';
import { EmailJobType } from '../constants/constants';
import { SideEffectClaimService } from '../services/side-effect-claim.service';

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

function makeLogger() {
  return { log: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() } as any;
}

/** In-memory stand-in for the SideEffectClaim table. */
function makePrisma() {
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

describe('EmailProcessor', () => {
  let processor: EmailProcessor;
  let mail: ReturnType<typeof makeMail>;
  let logger: ReturnType<typeof makeLogger>;
  let prisma: ReturnType<typeof makePrisma>;
  let claims: SideEffectClaimService;

  beforeEach(() => {
    mail = makeMail();
    logger = makeLogger();
    prisma = makePrisma();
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
      }) as any;

    it('does not send twice when the effect succeeded and the processor threw', async () => {
      // The mail is accepted, then the connection drops before the reply is read.
      mail.sendWelcomeEmail.mockImplementation(async () => {
        throw Object.assign(new Error('socket closed'), { code: 'ETIMEDOUT' });
      });

      await expect(processor.process(welcomeJob())).rejects.toThrow('socket closed');
      // Retry of the same job: the claim is kept, so the send is not repeated.
      await processor.process(welcomeJob());

      expect(mail.sendWelcomeEmail).toHaveBeenCalledTimes(1);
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

    it('fails a permanent rejection on the first attempt and frees the claim', async () => {
      mail.sendWelcomeEmail.mockRejectedValue(
        Object.assign(new Error('Mailbox not found'), { responseCode: 550 }),
      );

      await expect(processor.process(welcomeJob())).rejects.toBeInstanceOf(UnrecoverableError);
      expect(mail.sendWelcomeEmail).toHaveBeenCalledTimes(1);
      expect(prisma.rows.size).toBe(0);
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
  });
});
