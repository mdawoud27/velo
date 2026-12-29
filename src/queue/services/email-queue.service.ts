import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { NotifPreferences } from 'src/notifications/types';
import { EMAIL_JOB_OPTIONS, EMAIL_QUEUE, EmailJobType } from '../constants';
import {
  AssignableTask,
  CommentPayload,
  DueReminderPayload,
  InvitationPayload,
  MentionPayload,
  PasswordResetPayload,
  SubscriptionExpiryWarningPayload,
  TaskAssignedPayload,
  VerifyEmailPayload,
  WelcomeEmailPayload,
} from '../interfaces';

@Injectable()
export class EmailQueueService {
  constructor(@InjectQueue(EMAIL_QUEUE) private readonly queue: Queue) {}

  /**
   * Every email enqueues under its own durable job id.
   *
   * The processor keys a side-effect claim by the job id (`email:<jobId>`), so the id
   * has to identify this enqueue and nothing else. Left to BullMQ, the id is a counter
   * kept in Redis: a Redis reset that keeps Postgres restarts that counter, and a new
   * job then lands on an id whose claim a previous run already recorded as `DONE`.
   * The processor reads that claim as "already sent" and the email is silently
   * skipped. A UUID generated at enqueue time cannot be handed out twice, so the
   * claim always belongs to the job that took it.
   *
   * A retry of the same job keeps the id it was queued with, so it still collapses
   * onto the claim its first attempt took.
   */
  private enqueue<Payload extends object>(type: EmailJobType, payload: Payload) {
    return this.queue.add(type, payload, { ...EMAIL_JOB_OPTIONS, jobId: randomUUID() });
  }

  addWelcomeEmail(payload: WelcomeEmailPayload) {
    return this.enqueue(EmailJobType.WELCOME, payload);
  }

  addVerifyEmail(payload: VerifyEmailPayload) {
    return this.enqueue(EmailJobType.VERIFY_EMAIL, payload);
  }

  addPasswordResetEmail(payload: PasswordResetPayload) {
    return this.enqueue(EmailJobType.PASSWORD_RESET, payload);
  }

  addInvitationEmail(payload: InvitationPayload) {
    return this.enqueue(EmailJobType.INVITATION, payload);
  }

  async addTaskAssignedEmail(task: AssignableTask): Promise<void> {
    if (!task.assignee) return;

    const prefs = task.assignee.notifPreferences as NotifPreferences | null;
    if (prefs?.emailOnTaskAssigned === false) return;

    await this.enqueue(EmailJobType.TASK_ASSIGNED, {
      to: task.assignee.email,
      name: task.assignee.name,
      taskTitle: task.title,
      taskUrl: `${process.env.FRONTEND_URL}/tasks/${task.id}`,
    } satisfies TaskAssignedPayload);
  }

  async addMentionEmail(
    recipient: { email: string; name: string; notifPreferences: unknown },
    payload: Omit<MentionPayload, 'to' | 'name'>,
  ): Promise<void> {
    const prefs = recipient.notifPreferences as NotifPreferences | null;
    if (prefs?.emailOnMention === false) return;

    await this.enqueue(EmailJobType.MENTION, {
      to: recipient.email,
      name: recipient.name,
      ...payload,
    } satisfies MentionPayload);
  }

  async addCommentEmail(
    recipient: { email: string; name: string; notifPreferences: unknown },
    payload: Omit<CommentPayload, 'to' | 'name'>,
  ): Promise<void> {
    const prefs = recipient.notifPreferences as NotifPreferences | null;
    if (prefs?.emailOnComment === false) return;

    await this.enqueue(EmailJobType.COMMENT, {
      to: recipient.email,
      name: recipient.name,
      ...payload,
    } satisfies CommentPayload);
  }

  async addDueReminderEmail(
    recipient: { email: string; name: string; notifPreferences: unknown },
    payload: Omit<DueReminderPayload, 'to' | 'name'>,
  ): Promise<void> {
    const prefs = recipient.notifPreferences as NotifPreferences | null;
    if (prefs?.emailOnDueReminder === false) return; // explicit opt-out only

    await this.enqueue(EmailJobType.DUE_REMINDER, {
      to: recipient.email,
      name: recipient.name,
      ...payload,
    } satisfies DueReminderPayload);
  }

  addSubscriptionExpiryWarning(payload: SubscriptionExpiryWarningPayload) {
    return this.enqueue(EmailJobType.SUBSCRIPTION_EXPIRY_WARNING, payload);
  }
}
