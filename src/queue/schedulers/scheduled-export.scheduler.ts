import { Injectable } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from 'src/prisma/prisma.service';
import { RedisService } from 'src/redis/redis.service';
import { OrgRole, Plan } from '@prisma/client';
import { ExportQueueService } from '../services';
import { LoggerService } from 'src/logger/logger.service';

const WEEKLY_LOCK_KEY = 'weekly-tasks-reports';
const BIWEEKLY_LOCK_KEY = 'biweekly-projects-reports';
const MONTHLY_LOCK_KEY = 'monthly-org-reports';

@Injectable()
export class ScheduledExportScheduler {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly exportQueue: ExportQueueService,
    private readonly logger: LoggerService,
  ) {}

  // Every Monday 07:00 UTC - weekly tasks report
  @Cron('0 7 * * 1', { timeZone: 'UTC' })
  async scheduleWeeklyTasksReports(): Promise<void> {
    const lockToken = await this.redis.acquireCronLockWithToken(WEEKLY_LOCK_KEY, 3600);
    if (!lockToken) return;

    this.logger.log('Scheduling weekly tasks reports');

    try {
      const orgs = await this.getActiveOrgsWithOwners();
      const period = this.periodKey('weekly');

      let queued = 0;
      let skipped = 0;
      for (const org of orgs) {
        // One organisation's failure must not stop the rest of the run.
        try {
          await this.exportQueue.addWeeklyTasksReport({
            orgId: org.id,
            ownerEmail: org.owner.email,
            ownerName: org.owner.name,
            orgName: org.name,
            period,
          });
          queued++;
        } catch (err: unknown) {
          skipped++;
          this.logger.error(
            `Failed to queue weekly tasks report for org ${org.id}`,
            err instanceof Error ? err : undefined,
            ScheduledExportScheduler.name,
          );
        }
      }

      this.logger.log(`Weekly tasks reports: ${queued} jobs queued, ${skipped} skipped`);
    } catch (err: unknown) {
      this.logger.error(
        'Failed to schedule weekly tasks reports',
        err instanceof Error ? err : undefined,
        ScheduledExportScheduler.name,
      );
      await this.releaseFailedRun(WEEKLY_LOCK_KEY, lockToken);
    }
  }

  //  1st and 15th of each month at 07:30 UTC - bi-weekly projects report
  @Cron('30 7 1,15 * *', { timeZone: 'UTC' })
  async scheduleBiweeklyProjectsReports(): Promise<void> {
    const lockToken = await this.redis.acquireCronLockWithToken(BIWEEKLY_LOCK_KEY, 3600);
    if (!lockToken) return;

    this.logger.log('Scheduling bi-weekly projects reports');

    try {
      const orgs = await this.getActiveOrgsWithOwners();
      const period = this.periodKey('biweekly');

      let queued = 0;
      let skipped = 0;
      for (const org of orgs) {
        try {
          await this.exportQueue.addBiweeklyProjectsReport({
            orgId: org.id,
            ownerEmail: org.owner.email,
            ownerName: org.owner.name,
            orgName: org.name,
            period,
          });
          queued++;
        } catch (err: unknown) {
          skipped++;
          this.logger.error(
            `Failed to queue bi-weekly projects report for org ${org.id}`,
            err instanceof Error ? err : undefined,
            ScheduledExportScheduler.name,
          );
        }
      }

      this.logger.log(`Bi-weekly project reports: ${queued} jobs queued, ${skipped} skipped`);
    } catch (err: unknown) {
      this.logger.error(
        'Failed to schedule bi-weekly projects reports',
        err instanceof Error ? err : undefined,
        ScheduledExportScheduler.name,
      );
      await this.releaseFailedRun(BIWEEKLY_LOCK_KEY, lockToken);
    }
  }

  // 1st of each month at 08:00 UTC - monthly org report
  @Cron('0 8 1 * *', { timeZone: 'UTC' })
  async scheduleMonthlyOrgReports(): Promise<void> {
    const lockToken = await this.redis.acquireCronLockWithToken(MONTHLY_LOCK_KEY, 3600);
    if (!lockToken) return;

    this.logger.log('Scheduling monthly org reports');

    try {
      // Monthly report: only PRO and BUSINESS orgs - free orgs don't get analytics
      const orgs = await this.getActiveOrgsWithOwners(true);
      const period = this.periodKey('monthly');

      let queued = 0;
      let skipped = 0;
      for (const org of orgs) {
        try {
          await this.exportQueue.addMonthlyOrgReport({
            orgId: org.id,
            ownerEmail: org.owner.email,
            ownerName: org.owner.name,
            orgName: org.name,
            period,
          });
          queued++;
        } catch (err: unknown) {
          skipped++;
          this.logger.error(
            `Failed to queue monthly org report for org ${org.id}`,
            err instanceof Error ? err : undefined,
            ScheduledExportScheduler.name,
          );
        }
      }

      this.logger.log(`Monthly org reports: ${queued} jobs queued, ${skipped} skipped`);
    } catch (err: unknown) {
      this.logger.error(
        'Failed to schedule monthly org reports',
        err instanceof Error ? err : undefined,
        ScheduledExportScheduler.name,
      );
      await this.releaseFailedRun(MONTHLY_LOCK_KEY, lockToken);
    }
  }

  /**
   * Gives the lock back only when the run produced nothing. A successful run keeps it
   * until its TTL runs out: the reports are already queued, and a replica that reaches
   * the cron late must not queue the same reports a second time.
   */
  private async releaseFailedRun(key: string, token: string): Promise<void> {
    try {
      await this.redis.releaseCronLock(key, token);
    } catch (err: unknown) {
      // The TTL is the fallback, so a failed release must not fail the handler.
      this.logger.warn(
        `Could not release cron lock ${key}: ${err instanceof Error ? err.message : String(err)}; it will expire with its TTL`,
        ScheduledExportScheduler.name,
      );
    }
  }

  /**
   * Business period for a report run: `weekly-2026-12-28`. A scheduler run and its
   * re-run on the same day share the period, so the side-effect claim dedupes them.
   */
  private periodKey(kind: 'weekly' | 'biweekly' | 'monthly', now = new Date()): string {
    return `${kind}-${now.toISOString().slice(0, 10)}`;
  }

  private async getActiveOrgsWithOwners(paidOnly = false) {
    const orgs = await this.prisma.organization.findMany({
      where: {
        deletedAt: null,
        ...(paidOnly && { plan: { not: Plan.FREE } }),
      },
      select: {
        id: true,
        name: true,
        plan: true,
        members: {
          where: { role: OrgRole.OWNER },
          select: { user: { select: { email: true, name: true } } },
          take: 1,
        },
      },
    });

    return orgs
      .filter((org) => org.members[0]?.user) // skip orgs with no owner
      .map((org) => ({
        id: org.id,
        name: org.name,
        owner: {
          email: org.members[0].user.email,
          name: org.members[0].user.name,
        },
      }));
  }
}
