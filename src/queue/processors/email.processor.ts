import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { LoggerService } from '../../logger/logger.service';
import { MailService } from '../../mail/mail.service';
import { EMAIL_QUEUE, EmailJobType } from '../constants/constants';
import { EmailJob } from '../types';
import { DueReminderPayload } from '../interfaces';
import { SideEffectClaimService } from '../services/side-effect-claim.service';
import { permanentJobError } from '../utils/failure-classification';
import { claimUncertainError, delayHeldClaim } from '../utils/claim-errors';

@Processor(EMAIL_QUEUE, { concurrency: 5 })
export class EmailProcessor extends WorkerHost {
  constructor(
    private readonly mail: MailService,
    private readonly logger: LoggerService,
    private readonly claims: SideEffectClaimService,
  ) {
    super();
  }

  async process(job: EmailJob): Promise<void> {
    const jobName: string = job.name;

    this.logger.log(`Processing job ${jobName} (id: ${job.id})`, 'EmailProcessor');

    const jobKey = `email:${job.id}`;

    switch (job.name) {
      case EmailJobType.WELCOME:
        await this.sendOnce(job, jobKey, () =>
          this.mail.sendWelcomeEmail(job.data.to, job.data.name),
        );
        break;

      case EmailJobType.VERIFY_EMAIL:
        await this.sendOnce(job, jobKey, () =>
          this.mail.sendVerifyEmail(job.data.to, job.data.name, job.data.verificationUrl),
        );
        break;

      case EmailJobType.PASSWORD_RESET:
        await this.sendOnce(job, jobKey, () =>
          this.mail.sendPasswordResetEmail(job.data.to, job.data.name, job.data.resetUrl),
        );
        break;

      case EmailJobType.INVITATION:
        await this.sendOnce(job, jobKey, () =>
          this.mail.sendInvitationEmail(
            job.data.to,
            job.data.orgName,
            job.data.role,
            job.data.inviterName,
            job.data.invitationUrl,
            job.data.declineInvitationUrl,
          ),
        );
        break;

      case EmailJobType.TASK_ASSIGNED:
        await this.sendOnce(job, jobKey, () =>
          this.mail.sendTaskAssignedEmail(
            job.data.to,
            job.data.name,
            job.data.taskTitle,
            job.data.taskUrl,
          ),
        );
        break;

      case EmailJobType.MENTION:
        await this.sendOnce(job, jobKey, () =>
          this.mail.sendMentionEmail(
            job.data.to,
            job.data.name,
            job.data.mentionedBy,
            job.data.taskTitle,
            job.data.commentBody,
            job.data.taskUrl,
          ),
        );
        break;

      case EmailJobType.COMMENT:
        await this.sendOnce(job, jobKey, () =>
          this.mail.sendCommentEmail(
            job.data.to,
            job.data.name,
            job.data.commenterName,
            job.data.taskTitle,
            job.data.commentBody,
            job.data.taskUrl,
          ),
        );
        break;

      case EmailJobType.DUE_REMINDER:
        await this.sendOnce(job, jobKey, () => this.handleDueReminder(job.data), [
          dueReminderKey(job.data),
        ]);
        break;

      case EmailJobType.SUBSCRIPTION_EXPIRY_WARNING:
        await this.sendOnce(
          job,
          jobKey,
          () =>
            this.mail.sendSubscriptionExpiryWarningEmail(
              job.data.email,
              job.data.orgName,
              job.data.expiresAt,
            ),
          [subscriptionExpiryKey(job.data.orgId, job.data.expiresAt)],
        );
        break;

      default:
        this.logger.error(`Unknown job type: ${jobName}`, undefined, 'EmailProcessor');
        throw permanentJobError(`Unsupported email job type: ${jobName}`);
    }
  }

  @OnWorkerEvent('failed')
  onFailed(job: EmailJob | undefined, error: Error) {
    if (!job) {
      this.logger.error(
        `Email job failed before job metadata was available: ${error.message}`,
        error,
        'EmailProcessor',
      );
      return;
    }
    this.logger.error(
      `Job ${job.name} (id: ${job.id}) failed after ${job.attemptsMade} attempts: ${error.message}`,
      error,
      'EmailProcessor',
    );
  }

  /**
   * Sends once per key. The job key closes the retry duplicate for every job type;
   * the business key closes a re-run that enqueued a new job for the same event.
   *
   * A business key is used only when every identifier it needs is present: jobs
   * queued before this deploy carry no `taskId`/`dueDateKey` or `orgId`, and a key
   * built from undefined parts would collide across unrelated reminders and silently
   * skip them. Those payloads keep the job-id claim alone, so they still deliver.
   *
   * The job never completes without its send: a claim still owned by another worker's
   * lease delays the job until that lease ends without consuming an attempt, and one
   * whose outcome an earlier attempt never recorded fails loudly instead of reporting a
   * send that may not have happened. The dispatch marker is written before the send, so
   * a worker that dies after the provider call leaves a claim that is never taken over.
   */
  private async sendOnce(
    job: EmailJob,
    jobKey: string,
    send: () => Promise<void>,
    businessKeys: (string | null)[] = [],
  ): Promise<void> {
    const keys = [jobKey, ...businessKeys.filter((key): key is string => Boolean(key))];

    const acquisition = await this.claims.acquire(keys);

    if (acquisition.outcome === 'done') {
      this.logger.log(
        `Skipping ${jobKey}: side effect ${keys.join(', ')} already performed`,
        'EmailProcessor',
      );
      return;
    }

    if (acquisition.outcome === 'held')
      return await delayHeldClaim(job, keys, acquisition.heldUntil);
    if (acquisition.outcome === 'uncertain') throw claimUncertainError(keys);

    // Written in its own update before the send; a failed write means no send.
    await this.claims.markDispatched(acquisition.acquired, acquisition.token);

    try {
      await send();
    } catch (err: unknown) {
      return await this.claims.fail(acquisition.acquired, acquisition.token, err);
    }

    await this.claims.complete(acquisition.acquired, acquisition.token);
  }

  private async handleDueReminder(data: DueReminderPayload): Promise<void> {
    await this.mail.sendDueReminderEmail(
      data.to,
      data.name,
      data.taskTitle,
      data.dueDate,
      data.taskUrl,
    );
  }
}

/**
 * `due-reminder:<taskId>:<dueDate>` — one reminder per task per due date. `null` when
 * the payload predates the business key, which would otherwise build `undefined`.
 */
export function dueReminderKey(
  data: Pick<DueReminderPayload, 'taskId' | 'dueDateKey'>,
): string | null {
  if (!data.taskId || !data.dueDateKey) return null;
  return `due-reminder:${data.taskId}:${data.dueDateKey}`;
}

/**
 * `subscription-expiry-warning:<orgId>:<period>` — one warning per org per billing
 * period. `null` when the payload predates the business key.
 */
export function subscriptionExpiryKey(
  orgId: string | undefined,
  expiresAt: Date | string | undefined,
): string | null {
  if (!orgId || !expiresAt) return null;
  const period = new Date(expiresAt);
  if (Number.isNaN(period.getTime())) return null;
  return `subscription-expiry-warning:${orgId}:${period.toISOString()}`;
}
