import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import ExcelJS from 'exceljs';
import { EXPORT_QUEUE, ExportJobType } from '../constants';
import { PrismaService } from 'src/prisma/prisma.service';
import { CloudinaryService } from 'src/cloudinary/cloudinary.service';
import { TaskStatus } from '@prisma/client';
import {
  BiweeklyProjectsReportJobData,
  ExportClaimContext,
  ExportJobResult,
  MonthlyOrgReportJobData,
  ProjectExportJobData,
  TaskRow,
  WeeklyTasksReportJobData,
} from '../interfaces';
import { addSummarySheet, buildTasksSheet, sanitizeFilename, workbookToBuffer } from '../utils';
import { MailService } from 'src/mail/mail.service';
import { LoggerService } from 'src/logger/logger.service';
import { SideEffectClaimService } from 'src/queue/services/side-effect-claim.service';
import { permanentJobError } from '../utils/failure-classification';
import {
  claimUncertainError,
  delayHeldClaim,
  exportClaimKey,
  leaseLostError,
} from '../utils/claim-errors';

/**
 * Called once the external effect (the upload) is about to be dispatched. It records
 * the dispatch marker first and rejects when that write fails, so the upload is not
 * attempted under a claim that says nothing about it.
 */
type MarkDispatched = () => Promise<void>;

@Processor(EXPORT_QUEUE)
export class ExportProcessor extends WorkerHost {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cloudinary: CloudinaryService,
    private readonly mailer: MailService,
    private readonly logger: LoggerService,
    private readonly claims: SideEffectClaimService,
  ) {
    super();
  }

  async process(job: Job): Promise<ExportJobResult> {
    this.logger.log(`Processing export job: ${job.name} [id=${job.id}]`);

    const jobType = job.name as ExportJobType;

    switch (jobType) {
      case ExportJobType.PROJECT_TASKS:
        return this.processProjectExport(job as Job<ProjectExportJobData>);
      case ExportJobType.WEEKLY_TASKS_REPORT:
        return this.processWeeklyTasksReport(job as Job<WeeklyTasksReportJobData>);
      case ExportJobType.BIWEEKLY_PROJECTS_REPORT:
        return this.processBiweeklyProjectsReport(job as Job<BiweeklyProjectsReportJobData>);
      case ExportJobType.MONTHLY_ORG_REPORT:
        return this.processMonthlyOrgReport(job as Job<MonthlyOrgReportJobData>);
      default:
        throw permanentJobError(`Unknown export job type: ${job.name}`);
    }
  }

  // On-demand: project task export
  private async processProjectExport(job: Job<ProjectExportJobData>): Promise<ExportJobResult> {
    const { projectId } = job.data;

    const project = await this.prisma.project.findUnique({
      where: { id: projectId },
      select: { name: true },
    });
    const safeName = project?.name ? sanitizeFilename(project.name) : projectId;
    const filename = `tasks-${safeName}-${Date.now()}.xlsx`;

    // The job id carries the request discriminator, so a retry of this job collapses
    // onto this claim while a new request gets its own.
    return this.runGuarded(
      job,
      [exportClaimKey(String(job.id))],
      async (markDispatched) => {
        await job.updateProgress(10);

        const tasks = await this.prisma.task.findMany({
          where: { projectId, deletedAt: null },
          include: {
            assignee: { select: { name: true, email: true } },
            creator: { select: { name: true } },
            _count: { select: { comments: true } },
          },
          orderBy: { createdAt: 'desc' },
        });

        await job.updateProgress(40);

        const rows: TaskRow[] = tasks.map((t) => ({
          title: t.title,
          status: t.status,
          priority: t.priority,
          assigneeName: t.assignee?.name ?? 'Unassigned',
          dueDate: t.dueDate ? t.dueDate.toLocaleDateString() : '—',
          tags: t.tags.join(', '),
          commentsCount: t._count.comments,
          createdAt: t.createdAt.toLocaleDateString(),
        }));

        const workbook = new ExcelJS.Workbook();
        workbook.creator = 'Velo';
        workbook.created = new Date();

        buildTasksSheet(workbook, 'Tasks', rows);
        addSummarySheet(workbook, {
          total: tasks.length,
          done: tasks.filter((t) => t.status === TaskStatus.DONE).length,
          inProgress: tasks.filter((t) => t.status === 'IN_PROGRESS').length,
          overdue: tasks.filter(
            (t) => t.dueDate && t.dueDate < new Date() && t.status !== TaskStatus.DONE,
          ).length,
          period: `As of ${new Date().toLocaleDateString()}`,
        });

        await job.updateProgress(70);

        const buffer = await workbookToBuffer(workbook);

        await markDispatched();
        const result = await this.cloudinary.uploadBuffer(
          buffer,
          filename,
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'velo/exports',
        );

        this.logger.log(`Project export complete: ${result.secureUrl}`);

        return {
          downloadUrl: result.secureUrl,
          filename,
          rowCount: tasks.length,
        };
      },
      // The status endpoint authorizes a poll from the job's data, which the queue
      // drops with the job, so the claim result keeps the request it belongs to.
      { projectId, requesterId: job.data.requesterId },
    );
  }

  // Scheduled: weekly tasks report
  private async processWeeklyTasksReport(
    job: Job<WeeklyTasksReportJobData>,
  ): Promise<ExportJobResult> {
    const { orgId, ownerEmail, ownerName, orgName, period } = job.data;

    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const reportPeriod = `${weekAgo.toLocaleDateString()} – ${new Date().toLocaleDateString()}`;
    const filename = `weekly-tasks-${sanitizeFilename(orgName)}-${job.id}.xlsx`;

    return this.runGuarded(job, this.reportKeys(job, orgId, period), async (markDispatched) => {
      const tasks = await this.prisma.task.findMany({
        where: {
          project: { team: { orgId } },
          deletedAt: null,
          // Tasks created OR updated this week
          OR: [{ createdAt: { gte: weekAgo } }, { updatedAt: { gte: weekAgo } }],
        },
        include: {
          assignee: { select: { name: true } },
          project: { select: { name: true } },
          _count: { select: { comments: true } },
        },
        orderBy: { updatedAt: 'desc' },
      });

      await job.updateProgress(40);

      const workbook = new ExcelJS.Workbook();
      workbook.creator = 'Velo';

      const rows: TaskRow[] = tasks.map((t) => ({
        title: t.title,
        status: t.status,
        priority: t.priority,
        assigneeName: t.assignee?.name ?? 'Unassigned',
        dueDate: t.dueDate ? t.dueDate.toLocaleDateString() : '—',
        tags: t.tags.join(', '),
        commentsCount: t._count.comments,
        createdAt: t.createdAt.toLocaleDateString(),
      }));

      buildTasksSheet(workbook, 'Tasks This Week', rows);
      addSummarySheet(workbook, {
        total: tasks.length,
        done: tasks.filter((t) => t.status === TaskStatus.DONE).length,
        inProgress: tasks.filter((t) => t.status === 'IN_PROGRESS').length,
        overdue: tasks.filter(
          (t) => t.dueDate && t.dueDate < new Date() && t.status !== TaskStatus.DONE,
        ).length,
        period: `Week of ${weekAgo.toLocaleDateString()} – ${new Date().toLocaleDateString()}`,
      });

      await job.updateProgress(70);

      const buffer = await workbookToBuffer(workbook);

      await markDispatched();
      const { downloadUrl } = await this.uploadAndNotify(
        buffer,
        filename,
        'velo/reports/weekly',
        async (url) => {
          await this.mailer.sendReportEmail({
            to: ownerEmail,
            name: ownerName,
            orgName,
            reportType: 'Weekly Tasks Report',
            period: reportPeriod,
            downloadUrl: url,
            rowCount: tasks.length,
          });
        },
      );

      return {
        downloadUrl,
        filename,
        rowCount: tasks.length,
      };
    });
  }

  // Scheduled: bi-weekly projects report
  private async processBiweeklyProjectsReport(
    job: Job<BiweeklyProjectsReportJobData>,
  ): Promise<ExportJobResult> {
    const { orgId, ownerEmail, ownerName, orgName, period } = job.data;

    const now = new Date();
    const filename = `projects-report-${sanitizeFilename(orgName)}-${job.id}.xlsx`;

    return this.runGuarded(job, this.reportKeys(job, orgId, period), async (markDispatched) => {
      const projects = await this.prisma.project.findMany({
        where: { team: { orgId }, deletedAt: null },
        include: {
          _count: {
            select: {
              tasks: { where: { deletedAt: null } },
              members: true,
            },
          },
          tasks: {
            where: { deletedAt: null },
            select: { status: true, dueDate: true },
          },
        },
      });

      await job.updateProgress(40);

      const workbook = new ExcelJS.Workbook();
      workbook.creator = 'Velo';
      const sheet = workbook.addWorksheet('Projects');

      sheet.columns = [
        { header: 'Project Name', key: 'name', width: 35 },
        { header: 'Status', key: 'status', width: 12 },
        { header: 'Total Tasks', key: 'totalTasks', width: 14 },
        { header: 'Done', key: 'doneTasks', width: 10 },
        { header: 'In Progress', key: 'inProgress', width: 14 },
        { header: 'Overdue Tasks', key: 'overdue', width: 14 },
        { header: '% Complete', key: 'completion', width: 13 },
        { header: 'Members', key: 'members', width: 10 },
      ];

      sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
      sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2D3748' } };
      sheet.views = [{ state: 'frozen', ySplit: 1 }];

      projects.forEach((p) => {
        const total = p.tasks.length;
        const done = p.tasks.filter((t) => t.status === TaskStatus.DONE).length;
        const inProg = p.tasks.filter((t) => t.status === 'IN_PROGRESS').length;
        const overdue = p.tasks.filter(
          (t) => t.dueDate && t.dueDate < now && t.status !== TaskStatus.DONE,
        ).length;
        const pct = total > 0 ? `${Math.round((done / total) * 100)}%` : 'N/A';

        sheet.addRow({
          name: p.name,
          status: p.status,
          totalTasks: total,
          doneTasks: done,
          inProgress: inProg,
          overdue,
          completion: pct,
          members: p._count.members,
        });
      });

      await job.updateProgress(70);

      const buffer = await workbookToBuffer(workbook);

      await markDispatched();
      const { downloadUrl } = await this.uploadAndNotify(
        buffer,
        filename,
        'velo/reports/biweekly',
        async (url) => {
          await this.mailer.sendReportEmail({
            to: ownerEmail,
            name: ownerName,
            orgName,
            reportType: 'Bi-Weekly Projects Report',
            period: `${now.toLocaleDateString()}`,
            downloadUrl: url,
            rowCount: projects.length,
          });
        },
      );

      return {
        downloadUrl,
        filename,
        rowCount: projects.length,
      };
    });
  }

  // Scheduled: monthly org report

  private async processMonthlyOrgReport(
    job: Job<MonthlyOrgReportJobData>,
  ): Promise<ExportJobResult> {
    const { orgId, ownerEmail, ownerName, orgName, period } = job.data;

    const monthAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const filename = `monthly-org-report-${sanitizeFilename(orgName)}-${job.id}.xlsx`;

    return this.runGuarded(job, this.reportKeys(job, orgId, period), async (markDispatched) => {
      const [members, projects] = await this.prisma.$transaction([
        this.prisma.orgMember.findMany({
          where: { orgId },
          select: {
            role: true,
            joinedAt: true,
            user: { select: { name: true, email: true } },
          },
        }),
        this.prisma.project.count({ where: { team: { orgId }, deletedAt: null } }),
      ]);

      const taskStats = await this.prisma.task.groupBy({
        by: ['status'],
        where: { project: { team: { orgId } }, deletedAt: null },
        _count: { _all: true },
        orderBy: { status: 'asc' },
      });

      await job.updateProgress(40);

      const workbook = new ExcelJS.Workbook();
      workbook.creator = 'Velo';

      const summarySheet = workbook.addWorksheet('Organization Summary');
      summarySheet.columns = [{ width: 30 }, { width: 20 }];

      const statusMap = Object.fromEntries(taskStats.map((s) => [s.status, s._count?._all ?? 0]));
      const totalTasks = Object.values(statusMap).reduce((a, b) => a + b, 0);

      const summaryRows: [string, string | number][] = [
        ['Organization', orgName],
        ['Report Period', `${monthAgo.toLocaleDateString()} – ${new Date().toLocaleDateString()}`],
        ['Total Members', members.length],
        ['Active Projects', projects],
        ['Total Tasks', totalTasks],
        ['Tasks Done', statusMap['DONE'] ?? 0],
        ['In Progress', statusMap['IN_PROGRESS'] ?? 0],
        [
          'Completion Rate',
          totalTasks > 0 ? `${Math.round(((statusMap['DONE'] ?? 0) / totalTasks) * 100)}%` : 'N/A',
        ],
      ];

      summaryRows.forEach(([label, value]) => {
        const row = summarySheet.addRow([label, value]);
        row.getCell(1).font = { bold: true };
      });

      const membersSheet = workbook.addWorksheet('Members');
      membersSheet.columns = [
        { header: 'Name', key: 'name', width: 30 },
        { header: 'Email', key: 'email', width: 35 },
        { header: 'Role', key: 'role', width: 12 },
        { header: 'Joined', key: 'joinedAt', width: 15 },
      ];
      membersSheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
      membersSheet.getRow(1).fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FF2D3748' },
      };

      members.forEach((m) => {
        membersSheet.addRow({
          name: m.user.name,
          email: m.user.email,
          role: m.role,
          joinedAt: m.joinedAt.toLocaleDateString(),
        });
      });

      await job.updateProgress(70);

      const buffer = await workbookToBuffer(workbook);

      await markDispatched();
      const { downloadUrl } = await this.uploadAndNotify(
        buffer,
        filename,
        'velo/reports/monthly',
        async (url) => {
          await this.mailer.sendReportEmail({
            to: ownerEmail,
            name: ownerName,
            orgName,
            reportType: 'Monthly Organization Report',
            period: `${monthAgo.toLocaleDateString()} – ${new Date().toLocaleDateString()}`,
            downloadUrl: url,
            rowCount: members.length,
          });
        },
      );

      return {
        downloadUrl,
        filename,
        rowCount: members.length,
      };
    });
  }

  /**
   * Keys for one report: the job key closes the retry duplicate, the business key
   * (`report:<orgId>:<period>`) closes a re-run that enqueued a brand new job.
   */
  private reportKeys(job: Job, orgId: string, period?: string): string[] {
    const keys = [exportClaimKey(String(job.id))];
    if (period) keys.push(`report:${orgId}:${period}`);
    return keys;
  }

  /**
   * Runs the effect at most once per key set.
   *
   * The claim is taken before any work, so a failure after the upload does not
   * re-upload or re-send. Failures are split by whether the external effect was
   * dispatched: before dispatch nothing left the process, so the claims are released
   * and the retry redoes the preparation; after dispatch the failure classifier
   * decides, releasing the claim when the effect cannot have landed and marking it
   * uncertain when it may have.
   *
   * A key set that is not this invocation's to run never completes the job: a live
   * lease delays the job until that lease ends without consuming an attempt, a done
   * claim returns the recorded outcome, and an uncertain one fails the job instead of
   * publishing an empty download URL.
   */
  private async runGuarded(
    job: Job,
    keys: string[],
    produce: (markDispatched: MarkDispatched) => Promise<ExportJobResult>,
    context?: ExportClaimContext,
  ): Promise<ExportJobResult> {
    // The job carries the request identity, and retention drops the job, so the claim
    // records it as well: once the job is gone the status endpoint can only authorize a
    // poll from the row.
    const acquisition = await this.claims.acquire(keys, {
      identity: context
        ? { projectId: context.projectId, requesterId: context.requesterId }
        : undefined,
    });

    if (acquisition.outcome === 'done') {
      this.logger.debug(`Export skipped: side effect ${keys.join(', ')} is already performed`);
      return await this.claimedResult(keys);
    }

    if (acquisition.outcome === 'held')
      return await delayHeldClaim(job, keys, acquisition.heldUntil);
    if (acquisition.outcome === 'uncertain') throw claimUncertainError(keys);

    const token = acquisition.token;
    let dispatched = false;
    let result: ExportJobResult;

    try {
      result = await produce(async () => {
        // The marker is written immediately before the provider call. When that write
        // fails nothing is dispatched and the claim is released below, so a retry
        // redoes the preparation instead of skipping an effect that never ran.
        await this.claims.markDispatched(acquisition.acquired, token);
        dispatched = true;
      });
    } catch (err: unknown) {
      if (!dispatched) {
        const released = await this.claims.release(acquisition.acquired, token);
        if (!released) throw leaseLostError(acquisition.acquired, err);
        this.logger.warn(
          `Export failed before dispatch (${describe(err)}); claim released so the retry redoes it`,
        );
        throw err;
      }
      return await this.claims.fail(acquisition.acquired, token, err);
    }

    // The workbook exists, so its URL is persisted before anything else that can
    // fail. A failed write releases the claim instead of leaving it done with no
    // result, so a retry republishes rather than returning an empty download URL.
    await this.claims.complete(
      acquisition.acquired,
      token,
      context ? { ...result, context } : result,
    );
    await this.reportProgress(job, 100);

    return result;
  }

  /**
   * What a skipped duplicate returns: the outcome the effect recorded. A done claim
   * with no recorded outcome cannot be reported as a finished export, so it fails
   * with the same reason as a claim whose effect is uncertain.
   */
  private async claimedResult(keys: string[]): Promise<ExportJobResult> {
    for (const key of keys) {
      const stored = await this.claims.result<ExportJobResult>(key);
      if (stored) return stored;
    }

    throw claimUncertainError(keys);
  }

  /**
   * Progress reporting after the effect has landed must not fail the job: the upload
   * succeeded and its result is already persisted.
   */
  private async reportProgress(job: Job, value: number): Promise<void> {
    try {
      await job.updateProgress(value);
    } catch (err: unknown) {
      this.logger.warn(
        `Could not report progress ${value} for export job ${job.id}: ${describe(err)}`,
      );
    }
  }

  private async uploadAndNotify(
    buffer: Buffer,
    filename: string,
    folder: string,
    emailFn: (downloadUrl: string) => Promise<void>,
  ): Promise<{ downloadUrl: string; filename: string }> {
    const result = await this.cloudinary.uploadBuffer(
      buffer,
      filename,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      folder,
    );

    await emailFn(result.secureUrl);

    return { downloadUrl: result.secureUrl, filename };
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
