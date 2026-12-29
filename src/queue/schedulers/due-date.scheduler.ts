import { Injectable } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from 'src/prisma/prisma.service';
import { EmailQueueService } from '../services/email-queue.service';
import { RedisService } from 'src/redis/redis.service';
import { TaskStatus } from '@prisma/client';
import { ASSIGNEE_WITH_PREFS_SELECT } from 'src/tasks/constants';
import { LoggerService } from 'src/logger/logger.service';

const LOCK_KEY = 'due-date-reminders';

@Injectable()
export class DueDateScheduler {
  constructor(
    private readonly prisma: PrismaService,
    private readonly emailQueue: EmailQueueService,
    private readonly redis: RedisService,
    private readonly logger: LoggerService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_8AM, { timeZone: 'UTC' })
  async sendDueDateReminders(): Promise<void> {
    // Multi-instance guard: only one instance processes this per day
    const lockToken = await this.redis.acquireCronLockWithToken(LOCK_KEY, 3600);
    if (!lockToken) {
      this.logger.debug('Due-date reminders already running on another instance — skipping');
      return;
    }

    try {
      this.logger.log('Running due-date reminder cron');

      // Window: tasks due in the NEXT 24 hours (not already overdue)
      const now = new Date();
      const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);

      const tasks = await this.prisma.task.findMany({
        where: {
          dueDate: { gte: now, lte: tomorrow },
          status: { notIn: [TaskStatus.DONE] },
          deletedAt: null,
          assigneeId: { not: null },
        },
        select: {
          id: true,
          title: true,
          dueDate: true,
          projectId: true,
          // notifPreferences from assignee — needed for gated email
          assignee: { select: ASSIGNEE_WITH_PREFS_SELECT },
          project: { select: { id: true, name: true } },
        },
      });

      if (tasks.length === 0) {
        this.logger.log('No due-date reminders to send today');
        return;
      }

      // Send individually so one failure doesn't block others
      let sent = 0;
      let skipped = 0;

      for (const task of tasks) {
        if (!task.assignee) continue;

        try {
          await this.emailQueue.addDueReminderEmail(task.assignee, {
            taskTitle: task.title,
            dueDate: task.dueDate!.toLocaleDateString('en-US', {
              weekday: 'long',
              month: 'long',
              day: 'numeric',
            }),
            taskUrl: `${process.env.FRONTEND_URL}/tasks/${task.id}`,
            // Business key: one reminder per task per due date, even if a later
            // scheduler run enqueues a brand new job for the same task.
            taskId: task.id,
            dueDateKey: task.dueDate!.toISOString().slice(0, 10),
          });
          sent++;
        } catch {
          skipped++;
          this.logger.warn(`Failed to enqueue due-date reminder for task ${task.id}`);
        }
      }

      this.logger.log(`Due-date reminders: ${sent} sent, ${skipped} skipped`);
    } catch (err: unknown) {
      this.logger.error(
        'Due-date reminder cron failed',
        err instanceof Error ? err : undefined,
        DueDateScheduler.name,
      );
      await this.releaseFailedRun(LOCK_KEY, lockToken);
    }
  }

  /**
   * Gives the lock back only when the run produced nothing. A successful run keeps it
   * until its TTL runs out: the reminders are already queued, and a replica that reaches
   * the cron late must not queue them a second time.
   */
  private async releaseFailedRun(key: string, token: string): Promise<void> {
    try {
      await this.redis.releaseCronLock(key, token);
    } catch (err: unknown) {
      // The TTL is the fallback, so a failed release must not fail the handler.
      this.logger.warn(
        `Could not release cron lock ${key}: ${err instanceof Error ? err.message : String(err)}; it will expire with its TTL`,
        DueDateScheduler.name,
      );
    }
  }

  // Testable: call directly without waiting for cron fire
  async runNow(): Promise<void> {
    return this.sendDueDateReminders();
  }
}
