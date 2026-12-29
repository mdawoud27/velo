import { InjectQueue } from '@nestjs/bullmq';
import { ForbiddenException, Injectable } from '@nestjs/common';
import { SideEffectClaimState } from '@prisma/client';
import { Job, JobsOptions, Queue } from 'bullmq';
import { randomUUID } from 'crypto';

import { ResourceNotFoundException } from 'src/common/exceptions';
import { EXPORT_JOB_OPTIONS, EXPORT_QUEUE, ExportJobType } from '../constants';
import {
  BiweeklyProjectsReportJobData,
  ExportClaimContext,
  ExportJobResult,
  JobStatusResponse,
  MonthlyOrgReportJobData,
  ProjectExportJobData,
  StoredExportResult,
  WeeklyTasksReportJobData,
} from '../interfaces';
import { SideEffectClaimService } from './side-effect-claim.service';
import { claimUncertainMessage, exportClaimKey } from '../utils/claim-errors';

/**
 * Options for a scheduled report, with a job id of its own.
 *
 * The processor keys the report's claim by the job id (`report:<jobId>`) as well as by
 * the report's period, so the job id has to belong to this enqueue alone. Left to
 * BullMQ, the id is a counter kept in Redis: a Redis reset that keeps Postgres restarts
 * it, and a new report would land on an id whose claim a previous run already recorded
 * as `DONE` and be skipped without sending. A re-run of the same period is still held
 * back by the period key, so the report is not sent twice.
 */
function scheduledReportOptions(): JobsOptions {
  return { ...EXPORT_JOB_OPTIONS, jobId: randomUUID() };
}

@Injectable()
export class ExportQueueService {
  constructor(
    @InjectQueue(EXPORT_QUEUE) private readonly queue: Queue,
    private readonly claims: SideEffectClaimService,
  ) {}

  /**
   * On-demand project export.
   *
   * The job id carries a discriminator for this request, so a second export request
   * for the same project and requester is a new job with a new claim and re-reads the
   * current tasks. A retry of the same job keeps the id it was queued with, so the
   * retry still collapses onto the claim its first attempt took. Without the
   * discriminator, BullMQ's finished-job retention (50 completed) would let a later
   * request reuse the id of an evicted job and inherit its claim and workbook.
   */
  async addProjectExportJob(data: Omit<ProjectExportJobData, 'requestId'>): Promise<Job> {
    const requestId = randomUUID();

    return this.queue.add(
      ExportJobType.PROJECT_TASKS,
      { ...data, requestId },
      {
        ...EXPORT_JOB_OPTIONS,
        jobId: `project-export-${data.projectId}-${data.requesterId}-${requestId}`,
      },
    );
  }

  // Scheduled report jobs (called by schedulers)
  async addWeeklyTasksReport(data: WeeklyTasksReportJobData): Promise<void> {
    await this.queue.add(ExportJobType.WEEKLY_TASKS_REPORT, data, scheduledReportOptions());
  }

  async addBiweeklyProjectsReport(data: BiweeklyProjectsReportJobData): Promise<void> {
    await this.queue.add(ExportJobType.BIWEEKLY_PROJECTS_REPORT, data, scheduledReportOptions());
  }

  async addMonthlyOrgReport(data: MonthlyOrgReportJobData): Promise<void> {
    await this.queue.add(ExportJobType.MONTHLY_ORG_REPORT, data, scheduledReportOptions());
  }

  // Status polling
  async getJobStatus(
    jobId: string,
    projectId: string,
    requesterId: string,
  ): Promise<JobStatusResponse> {
    const job = await this.queue.getJob(jobId);

    // The queue drops a completed job after `removeOnComplete` completions. The file is
    // still on Cloudinary, so the claim result answers the poll instead of a 404.
    if (!job) return this.completedFromClaim(jobId, projectId, requesterId);

    const jobData = job.data as Partial<ProjectExportJobData>;

    if (jobData.projectId !== projectId) {
      throw new ResourceNotFoundException('Export job', jobId);
    }

    if (jobData.requesterId !== requesterId) {
      throw new ForbiddenException('You do not have access to this export job');
    }

    const state = await job.getState();
    const result = job.returnvalue as ExportJobResult | null;
    const progress = typeof job.progress === 'number' ? job.progress : 0;

    // An attempt that failed after the upload may or may not have published the file.
    // Its claim says so, and that outranks the queue state: the job is not completed,
    // and a retry will not produce the file without someone checking first.
    const claimKey = exportClaimKey(jobId);
    const claim = await this.claims.lookup(claimKey);
    if (claim?.state === SideEffectClaimState.UNCERTAIN) {
      return {
        jobId,
        status: 'failed',
        progress,
        downloadUrl: null,
        filename: null,
        rowCount: null,
        failedReason: claimUncertainMessage([claimKey]),
      };
    }

    return {
      jobId,
      status: state as JobStatusResponse['status'],
      progress,
      downloadUrl: state === 'completed' ? (result?.downloadUrl ?? null) : null,
      filename: state === 'completed' ? (result?.filename ?? null) : null,
      rowCount: state === 'completed' ? (result?.rowCount ?? null) : null,
      failedReason: state === 'failed' ? job.failedReason : null,
    };
  }

  /**
   * Status for a job the queue no longer holds. Only a completed export can answer: its
   * claim recorded the URL and the request it belongs to. Anything else is the same 404
   * the endpoint gave before, because there is nothing left to report.
   */
  private async completedFromClaim(
    jobId: string,
    projectId: string,
    requesterId: string,
  ): Promise<JobStatusResponse> {
    const claimKey = exportClaimKey(jobId);
    const claim = await this.claims.lookup(claimKey);
    if (!claim) throw new ResourceNotFoundException('Export job', jobId);

    // The queue no longer holds the job, so the row is the only record of whose request
    // this is. A claim taken before the identity was recorded cannot be tied to the
    // caller, and is reported as missing instead of answered.
    if (claim.state === SideEffectClaimState.UNCERTAIN) {
      if (!claim.projectId || claim.projectId !== projectId) {
        throw new ResourceNotFoundException('Export job', jobId);
      }
      if (claim.requesterId !== requesterId) {
        throw new ForbiddenException('You do not have access to this export job');
      }

      return {
        jobId,
        status: 'failed',
        progress: 0,
        downloadUrl: null,
        filename: null,
        rowCount: null,
        failedReason: claimUncertainMessage([claimKey]),
      };
    }

    const stored = await this.claims.result<StoredExportResult>(claimKey);
    if (claim.state !== SideEffectClaimState.DONE || !stored) {
      throw new ResourceNotFoundException('Export job', jobId);
    }

    const context: Partial<ExportClaimContext> = stored.context ?? {};
    if (context.projectId !== projectId) {
      throw new ResourceNotFoundException('Export job', jobId);
    }
    if (context.requesterId !== requesterId) {
      throw new ForbiddenException('You do not have access to this export job');
    }

    return {
      jobId,
      status: 'completed',
      progress: 100,
      downloadUrl: stored.downloadUrl,
      filename: stored.filename,
      rowCount: stored.rowCount,
      failedReason: null,
    };
  }
}
