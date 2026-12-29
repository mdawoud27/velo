import { EmailQueueService } from './email-queue.service';
import { EmailJobType, EMAIL_JOB_OPTIONS } from '../constants/constants';

function makeQueue() {
  return { add: jest.fn().mockResolvedValue({ id: 'job-1' }) } as any;
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Every email enqueue carries its own job id, so the options carry one too. */
const emailOptions = () => ({ ...EMAIL_JOB_OPTIONS, jobId: expect.any(String) });

describe('EmailQueueService', () => {
  let service: EmailQueueService;
  let queue: ReturnType<typeof makeQueue>;

  beforeEach(() => {
    queue = makeQueue();
    service = new EmailQueueService(queue);
  });

  it('addWelcomeEmail enqueues a WELCOME job', async () => {
    const payload = { to: 'a@b.com', name: 'Alice' };
    await service.addWelcomeEmail(payload as any);
    expect(queue.add).toHaveBeenCalledWith(EmailJobType.WELCOME, payload, emailOptions());
  });

  it('addVerifyEmail enqueues a VERIFY_EMAIL job', async () => {
    const payload = { to: 'a@b.com', name: 'Alice', verificationUrl: 'https://v.url' };
    await service.addVerifyEmail(payload as any);
    expect(queue.add).toHaveBeenCalledWith(EmailJobType.VERIFY_EMAIL, payload, emailOptions());
  });

  it('addPasswordResetEmail enqueues a PASSWORD_RESET job', async () => {
    const payload = { to: 'a@b.com', name: 'Alice', resetUrl: 'https://r.url' };
    await service.addPasswordResetEmail(payload as any);
    expect(queue.add).toHaveBeenCalledWith(EmailJobType.PASSWORD_RESET, payload, emailOptions());
  });

  it('addInvitationEmail enqueues an INVITATION job', async () => {
    const payload = { to: 'a@b.com', inviterName: 'Bob', orgName: 'Acme' };
    await service.addInvitationEmail(payload as any);
    expect(queue.add).toHaveBeenCalledWith(EmailJobType.INVITATION, payload, emailOptions());
  });

  it('addSubscriptionExpiryWarning enqueues correct job', async () => {
    const payload = { email: 'o@a.com', orgName: 'Acme', expiresAt: new Date() };
    await service.addSubscriptionExpiryWarning(payload as any);
    expect(queue.add).toHaveBeenCalledWith(
      EmailJobType.SUBSCRIPTION_EXPIRY_WARNING,
      payload,
      emailOptions(),
    );
  });

  describe('addTaskAssignedEmail', () => {
    it('enqueues when assignee exists', async () => {
      const task = {
        id: 't-1',
        title: 'My Task',
        assignee: { email: 'a@b.com', name: 'Alice', notifPreferences: null },
      };
      await service.addTaskAssignedEmail(task as any);
      expect(queue.add).toHaveBeenCalledWith(
        EmailJobType.TASK_ASSIGNED,
        expect.objectContaining({ to: 'a@b.com', taskTitle: 'My Task' }),
        emailOptions(),
      );
    });

    it('does not enqueue when there is no assignee', async () => {
      await service.addTaskAssignedEmail({ id: 't-1', title: 'X', assignee: null } as any);
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('does not enqueue when assignee opted out', async () => {
      const task = {
        id: 't-1',
        title: 'X',
        assignee: {
          email: 'a@b.com',
          name: 'Alice',
          notifPreferences: { emailOnTaskAssigned: false },
        },
      };
      await service.addTaskAssignedEmail(task as any);
      expect(queue.add).not.toHaveBeenCalled();
    });
  });

  describe('addMentionEmail', () => {
    it('enqueues when prefs allow', async () => {
      const recipient = { email: 'a@b.com', name: 'Alice', notifPreferences: null };
      await service.addMentionEmail(recipient, { commentBody: 'Hi' } as any);
      expect(queue.add).toHaveBeenCalledWith(
        EmailJobType.MENTION,
        expect.objectContaining({ to: 'a@b.com' }),
        emailOptions(),
      );
    });

    it('does not enqueue when opted out', async () => {
      const recipient = {
        email: 'a@b.com',
        name: 'Alice',
        notifPreferences: { emailOnMention: false },
      };
      await service.addMentionEmail(recipient, { commentBody: 'Hi' } as any);
      expect(queue.add).not.toHaveBeenCalled();
    });
  });

  describe('addCommentEmail', () => {
    it('enqueues when prefs allow', async () => {
      const recipient = { email: 'a@b.com', name: 'Alice', notifPreferences: null };
      await service.addCommentEmail(recipient, { commentBody: 'Nice!' } as any);
      expect(queue.add).toHaveBeenCalledWith(
        EmailJobType.COMMENT,
        expect.objectContaining({ to: 'a@b.com' }),
        emailOptions(),
      );
    });

    it('does not enqueue when opted out', async () => {
      const recipient = {
        email: 'a@b.com',
        name: 'Alice',
        notifPreferences: { emailOnComment: false },
      };
      await service.addCommentEmail(recipient, { commentBody: 'Nice!' } as any);
      expect(queue.add).not.toHaveBeenCalled();
    });
  });

  describe('addDueReminderEmail', () => {
    it('enqueues when prefs allow', async () => {
      const recipient = { email: 'a@b.com', name: 'Alice', notifPreferences: null };
      await service.addDueReminderEmail(recipient, { taskTitle: 'T1' } as any);
      expect(queue.add).toHaveBeenCalledWith(
        EmailJobType.DUE_REMINDER,
        expect.objectContaining({ to: 'a@b.com' }),
        emailOptions(),
      );
    });

    it('does not enqueue when opted out', async () => {
      const recipient = {
        email: 'a@b.com',
        name: 'Alice',
        notifPreferences: { emailOnDueReminder: false },
      };
      await service.addDueReminderEmail(recipient, { taskTitle: 'T1' } as any);
      expect(queue.add).not.toHaveBeenCalled();
    });
  });

  describe('job ids', () => {
    it('gives two enqueues of the same email type different ids', async () => {
      await service.addWelcomeEmail({ to: 'a@b.com', name: 'Alice' } as any);
      await service.addWelcomeEmail({ to: 'a@b.com', name: 'Alice' } as any);

      const first = queue.add.mock.calls[0][2].jobId as string;
      const second = queue.add.mock.calls[1][2].jobId as string;

      expect(first).toMatch(UUID_V4);
      expect(second).toMatch(UUID_V4);
      // A Redis-generated counter would hand out the first id again after a reset,
      // and the second email would be skipped as already sent.
      expect(second).not.toBe(first);
    });

    it('sets its own id on every email it enqueues', async () => {
      const recipient = { email: 'a@b.com', name: 'Alice', notifPreferences: null };

      await service.addWelcomeEmail({ to: 'a@b.com', name: 'Alice' } as any);
      await service.addVerifyEmail({
        to: 'a@b.com',
        name: 'Alice',
        verificationUrl: 'https://v.url',
      } as any);
      await service.addPasswordResetEmail({
        to: 'a@b.com',
        name: 'Alice',
        resetUrl: 'https://r.url',
      } as any);
      await service.addInvitationEmail({
        to: 'a@b.com',
        inviterName: 'Bob',
        orgName: 'Acme',
      } as any);
      await service.addTaskAssignedEmail({ id: 't-1', title: 'T', assignee: recipient } as any);
      await service.addMentionEmail(recipient, { commentBody: 'Hi' } as any);
      await service.addCommentEmail(recipient, { commentBody: 'Hi' } as any);
      await service.addDueReminderEmail(recipient, { taskTitle: 'T' } as any);
      await service.addSubscriptionExpiryWarning({
        email: 'o@a.com',
        orgName: 'Acme',
        expiresAt: new Date(),
      } as any);

      const ids = queue.add.mock.calls.map((call: any[]) => call[2].jobId as string);

      expect(ids).toHaveLength(9);
      ids.forEach((id) => expect(id).toMatch(UUID_V4));
      expect(new Set(ids).size).toBe(9);
    });
  });
});
