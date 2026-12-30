import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import ExcelJS from 'exceljs';
import { unlink } from 'node:fs/promises';
import { finished } from 'node:stream/promises';
import { EXPORT_QUEUE, ExportJobType } from '../constants';
import { EXPORT_BATCH_SIZE, EXPORT_WORKBOOK_MIME } from '../constants/export.constants';
import { PrismaService } from 'src/prisma/prisma.service';
import { CloudinaryService } from 'src/cloudinary/cloudinary.service';
import { Prisma, TaskStatus } from '@prisma/client';
import {
  BiweeklyProjectsReportJobData,
  ExportClaimContext,
  ExportJobResult,
  MonthlyOrgReportJobData,
  ProjectExportJobData,
  TaskRow,
  WeeklyTasksReportJobData,
} from '../interfaces';
import {
  BatchCursor,
  ExportRowLimitExceededError,
  createStreamingWorkbook,
  exportTempPath,
  readInBatches,
  resolveExportRowLimit,
  sanitizeFilename,
  streamSummarySheet,
  streamTasksSheet,
  workbookToBuffer,
} from '../utils';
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

/** The columns a task export reads. Nothing outside the sheet and its counters. */
const TASK_EXPORT_SELECT = {
  id: true,
  title: true,
  status: true,
  priority: true,
  dueDate: true,
  tags: true,
  createdAt: true,
  updatedAt: true,
  assignee: { select: { name: true } },
  _count: { select: { comments: true } },
} satisfies Prisma.TaskSelect;

type TaskExportRow = Prisma.TaskGetPayload<{ select: typeof TASK_EXPORT_SELECT }>;

/** The columns a projects report reads. */
const PROJECT_EXPORT_SELECT = {
  id: true,
  name: true,
  status: true,
  createdAt: true,
  _count: { select: { members: true } },
} satisfies Prisma.ProjectSelect;

type ProjectExportRow = Prisma.ProjectGetPayload<{ select: typeof PROJECT_EXPORT_SELECT }>;

/** The columns a members sheet reads. */
const MEMBER_EXPORT_SELECT = {
  id: true,
  role: true,
  joinedAt: true,
  user: { select: { name: true, email: true } },
} satisfies Prisma.OrgMemberSelect;

type MemberExportRow = Prisma.OrgMemberGetPayload<{ select: typeof MEMBER_EXPORT_SELECT }>;

/** What the summary sheet reports, accumulated one batch at a time. */
interface TaskTotals {
  total: number;
  done: number;
  inProgress: number;
  overdue: number;
}

/** The task-list exports: the two that read every task matching a filter. */
interface TaskWorkbookOptions {
  job: Job;
  where: Prisma.TaskWhereInput;
  /** The column the export is ordered by, descending, with `id` as the tiebreak. */
  orderColumn: 'createdAt' | 'updatedAt';
  sheetName: string;
  filename: string;
  period: string;
  /** Progress to report once the workbook file is complete. */
  progress: number;
}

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

        const file = await this.writeTaskWorkbook({
          job,
          where: { projectId, deletedAt: null },
          orderColumn: 'createdAt',
          sheetName: 'Tasks',
          filename,
          period: `As of ${new Date().toLocaleDateString()}`,
          progress: 70,
        });

        try {
          await markDispatched();
          const result = await this.cloudinary.uploadFile(
            file.path,
            filename,
            EXPORT_WORKBOOK_MIME,
            'velo/exports',
          );

          this.logger.log(`Project export complete: ${result.secureUrl}`);

          return {
            downloadUrl: result.secureUrl,
            filename,
            rowCount: file.rowCount,
          };
        } finally {
          await removeTempFile(file.path);
        }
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

    // One clock reading for the whole report. The window is closed at the top by this
    // `asOf`, so a task edited while the report runs moves out of the window instead of
    // moving above the cursor and being skipped: the pages stay over a set whose order
    // key cannot change underneath them.
    const asOf = new Date();
    const weekAgo = new Date(asOf.getTime() - 7 * 24 * 60 * 60 * 1000);
    const reportPeriod = `${weekAgo.toLocaleDateString()} – ${asOf.toLocaleDateString()}`;
    const filename = `weekly-tasks-${sanitizeFilename(orgName)}-${job.id}.xlsx`;

    return this.runGuarded(job, this.reportKeys(job, orgId, period), async (markDispatched) => {
      const file = await this.writeTaskWorkbook({
        job,
        where: {
          project: { team: { orgId } },
          deletedAt: null,
          // Created or edited this week, up to the instant the report started. A task
          // created in the window has updatedAt == createdAt, so this covers both
          // without a second OR branch that the cursor could contradict.
          updatedAt: { gte: weekAgo, lte: asOf },
        },
        orderColumn: 'updatedAt',
        sheetName: 'Tasks This Week',
        filename,
        period: `Week of ${weekAgo.toLocaleDateString()} – ${asOf.toLocaleDateString()}`,
        progress: 70,
      });

      try {
        await markDispatched();
        const { downloadUrl } = await this.uploadAndNotify(
          file.path,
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
              rowCount: file.rowCount,
            });
          },
        );

        return {
          downloadUrl,
          filename,
          rowCount: file.rowCount,
        };
      } finally {
        await removeTempFile(file.path);
      }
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
      // One row per project, so the workbook itself stays small; the task counts are
      // aggregated per batch instead of loading every task of every project.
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

      const limit = resolveExportRowLimit();
      let projects = 0;

      const batches = readInBatches<ProjectExportRow>({
        batchSize: EXPORT_BATCH_SIZE,
        limit,
        cursorOf: (project: ProjectExportRow) => ({ at: project.createdAt, id: project.id }),
        fetchBatch: (cursor, take) =>
          this.prisma.project.findMany({
            where: keysetWhere({ team: { orgId }, deletedAt: null }, 'createdAt', cursor),
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take,
            select: PROJECT_EXPORT_SELECT,
          }),
      });

      for await (const batch of batches) {
        const ids = batch.map((project) => project.id);
        // Both counts come from one snapshot: read separately, a task created between
        // them could be overdue without being counted as a task, and the row would
        // report more overdue work than total work.
        const [statusCounts, overdueCounts] = await this.prisma.$transaction(
          [
            this.prisma.task.groupBy({
              by: ['projectId', 'status'],
              where: { projectId: { in: ids }, deletedAt: null },
              _count: { _all: true },
            }),
            this.prisma.task.groupBy({
              by: ['projectId'],
              where: {
                projectId: { in: ids },
                deletedAt: null,
                dueDate: { lt: now },
                status: { not: TaskStatus.DONE },
              },
              _count: { _all: true },
            }),
          ],
          { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
        );

        const byStatus = new Map<string, Map<TaskStatus, number>>();
        for (const row of statusCounts) {
          const counts = byStatus.get(row.projectId) ?? new Map<TaskStatus, number>();
          counts.set(row.status, row._count?._all ?? 0);
          byStatus.set(row.projectId, counts);
        }
        const overdueByProject = new Map(
          overdueCounts.map((row) => [row.projectId, row._count?._all ?? 0]),
        );

        for (const project of batch) {
          const counts = byStatus.get(project.id);
          const total = counts ? [...counts.values()].reduce((sum, n) => sum + n, 0) : 0;
          const done = counts?.get(TaskStatus.DONE) ?? 0;

          sheet.addRow({
            name: project.name,
            status: project.status,
            totalTasks: total,
            doneTasks: done,
            inProgress: counts?.get(TaskStatus.IN_PROGRESS) ?? 0,
            overdue: overdueByProject.get(project.id) ?? 0,
            completion: total > 0 ? `${Math.round((done / total) * 100)}%` : 'N/A',
            members: project._count.members,
          });
          projects += 1;
        }
      }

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
            rowCount: projects,
          });
        },
      );

      return {
        downloadUrl,
        filename,
        rowCount: projects,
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
      const projects = await this.prisma.project.count({
        where: { team: { orgId }, deletedAt: null },
      });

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
        // Filled from the roster rows once they are written, so the summary cannot
        // disagree with the sheet under it.
        ['Total Members', 0],
        ['Active Projects', projects],
        ['Total Tasks', totalTasks],
        ['Tasks Done', statusMap['DONE'] ?? 0],
        ['In Progress', statusMap['IN_PROGRESS'] ?? 0],
        [
          'Completion Rate',
          totalTasks > 0 ? `${Math.round(((statusMap['DONE'] ?? 0) / totalTasks) * 100)}%` : 'N/A',
        ],
      ];

      let membersCell: ExcelJS.Cell | undefined;
      summaryRows.forEach(([label, value]) => {
        const row = summarySheet.addRow([label, value]);
        row.getCell(1).font = { bold: true };
        if (label === 'Total Members') membersCell = row.getCell(2);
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

      // Members are read in batches too: an organization's roster is unbounded in the
      // same way a task list is, and the summary above already has the count it needs.
      const limit = resolveExportRowLimit();
      let members = 0;

      const batches = readInBatches<MemberExportRow>({
        batchSize: EXPORT_BATCH_SIZE,
        limit,
        cursorOf: (member: MemberExportRow) => ({ at: member.joinedAt, id: member.id }),
        fetchBatch: (cursor, take) =>
          this.prisma.orgMember.findMany({
            where: keysetWhere({ orgId }, 'joinedAt', cursor),
            orderBy: [{ joinedAt: 'desc' }, { id: 'desc' }],
            take,
            select: MEMBER_EXPORT_SELECT,
          }),
      });

      for await (const batch of batches) {
        for (const member of batch) {
          membersSheet.addRow({
            name: member.user.name,
            email: member.user.email,
            role: member.role,
            joinedAt: member.joinedAt.toLocaleDateString(),
          });
          members += 1;
        }
      }

      if (membersCell) membersCell.value = members;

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
            rowCount: members,
          });
        },
      );

      return {
        downloadUrl,
        filename,
        rowCount: members,
      };
    });
  }

  /**
   * Streams one task-list workbook to a temp file, reading its rows in bounded batches.
   *
   * Nothing survives between batches except the four counters the summary needs, so
   * peak memory is one batch of rows plus the writer's zip buffers rather than the whole
   * export. The file is what gets uploaded, and the caller removes it.
   *
   * A read that passes the row limit throws `ExportRowLimitExceededError`, which the
   * caller turns into a permanent failure: nothing was dispatched, so the claim is
   * released and the temp file is removed.
   */
  private async writeTaskWorkbook(
    options: TaskWorkbookOptions,
  ): Promise<{ path: string; rowCount: number }> {
    const limit = resolveExportRowLimit();
    const path = exportTempPath(options.filename);
    const { workbook, stream, failure } = createStreamingWorkbook(path);
    const now = new Date();
    const totals: TaskTotals = { total: 0, done: 0, inProgress: 0, overdue: 0 };

    // Set when the write side fails. The paging loop asks before every read, so a
    // failed export stops instead of reading rows it can no longer write.
    let cancelled = false;

    const batches = readInBatches<TaskExportRow>({
      batchSize: EXPORT_BATCH_SIZE,
      limit,
      isCancelled: () => cancelled,
      cursorOf: (task: TaskExportRow) => ({ at: task[options.orderColumn], id: task.id }),
      fetchBatch: (cursor, take) =>
        this.prisma.task.findMany({
          where: keysetWhere(options.where, options.orderColumn, cursor),
          orderBy: [{ [options.orderColumn]: 'desc' }, { id: 'desc' }],
          take,
          select: TASK_EXPORT_SELECT,
        }),
    });

    const work = (async () => {
      await streamTasksSheet(workbook, options.sheetName, this.taskRows(batches, totals, now));
      if (cancelled) return;

      streamSummarySheet(workbook, { ...totals, period: options.period });
      if (cancelled) return;

      await workbook.commit();
      await finished(stream);
    })();

    // The file's failure can win the race and leave `work` running. When it then fails
    // on the destroyed stream that rejection would belong to nobody, and an unhandled
    // rejection takes the whole process down, so it is observed here.
    work.catch(() => undefined);

    try {
      await Promise.race([work, failure]);
    } catch (err) {
      cancelled = true;
      // Nothing is committed on the way out. Destroying the stream closes the file
      // handle, and committing a writer whose stream has failed can never settle —
      // ExcelJS waits for a `finish` that will not come — while a second finalize on an
      // archive that is already finalizing leaves a rejection ExcelJS discards. Either
      // one would hang or leak the job while it still holds its claim.
      stream.destroy();
      await removeTempFile(path);
      throw err;
    }

    // Progress is reported while this method still owns the file: a rejected update
    // must not skip the caller's cleanup with the file already written.
    await this.reportProgress(options.job, options.progress);

    return { path, rowCount: totals.total };
  }

  /** Maps a batch of tasks to sheet rows, counting what the summary reports. */
  private async *taskRows(
    batches: AsyncIterable<TaskExportRow[]>,
    totals: TaskTotals,
    now: Date,
  ): AsyncIterable<TaskRow[]> {
    for await (const batch of batches) {
      for (const task of batch) {
        totals.total += 1;
        if (task.status === TaskStatus.DONE) totals.done += 1;
        if (task.status === TaskStatus.IN_PROGRESS) totals.inProgress += 1;
        if (task.dueDate && task.dueDate < now && task.status !== TaskStatus.DONE) {
          totals.overdue += 1;
        }
      }

      yield batch.map((task) => ({
        title: task.title,
        status: task.status,
        priority: task.priority,
        assigneeName: task.assignee?.name ?? 'Unassigned',
        dueDate: task.dueDate ? task.dueDate.toLocaleDateString() : '—',
        tags: task.tags.join(', '),
        commentsCount: task._count.comments,
        createdAt: task.createdAt.toLocaleDateString(),
      }));
    }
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
      // An export that is too large to build is not retryable: the same rows come back.
      const failure =
        err instanceof ExportRowLimitExceededError ? permanentJobError(err.message) : err;

      if (!dispatched) {
        const released = await this.claims.release(acquisition.acquired, token);
        if (!released) throw leaseLostError(acquisition.acquired, failure);
        this.logger.warn(
          `Export failed before dispatch (${describe(failure)}); claim released so the retry redoes it`,
        );
        throw failure;
      }
      return await this.claims.fail(acquisition.acquired, token, failure);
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

  /** Uploads a workbook file and hands its URL to the report's email. */
  private async uploadAndNotify(
    file: string | Buffer,
    filename: string,
    folder: string,
    emailFn: (downloadUrl: string) => Promise<void>,
  ): Promise<{ downloadUrl: string; filename: string }> {
    const result =
      typeof file === 'string'
        ? await this.cloudinary.uploadFile(file, filename, EXPORT_WORKBOOK_MIME, folder)
        : await this.cloudinary.uploadBuffer(file, filename, EXPORT_WORKBOOK_MIME, folder);

    await emailFn(result.secureUrl);

    return { downloadUrl: result.secureUrl, filename };
  }
}

/**
 * The keyset predicate for a page after `cursor`, in the same descending order the
 * query is ordered by. A null cursor is the first page, which needs no predicate.
 */
function keysetWhere<TWhere>(where: TWhere, column: string, cursor: BatchCursor | null): TWhere {
  if (!cursor) return where;

  return {
    AND: [
      where,
      {
        OR: [{ [column]: { lt: cursor.at } }, { [column]: cursor.at, id: { lt: cursor.id } }],
      },
    ],
  } as TWhere;
}

async function removeTempFile(path: string): Promise<void> {
  await unlink(path).catch(() => undefined);
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
