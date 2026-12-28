import { InjectQueue } from '@nestjs/bullmq';
import { ForbiddenException, Injectable } from '@nestjs/common';
import { SideEffectClaimState } from '@prisma/client';
import { Job, Queue } from 'bullmq';
import { randomUUID } from 'crypto';

import { ResourceNotFoundException } from 'src/common/exceptions';
import { EXPORT_JOB_OPTIONS, EXPORT_QUEUE, ExportJobType } from '../constants';
import {
  BiweeklyProjectsReportJobData,
  ExportJobResult,
  JobStatusResponse,
  MonthlyOrgReportJobData,
  ProjectExportJobData,
  WeeklyTasksReportJobData,
} from '../interfaces';
import { SideEffectClaimService } from './side-effect-claim.service';
import { claimUncertainMessage, exportClaimKey } from '../utils/claim-errors';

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
    await this.queue.add(ExportJobType.WEEKLY_TASKS_REPORT, data, EXPORT_JOB_OPTIONS);
  }

  async addBiweeklyProjectsReport(data: BiweeklyProjectsReportJobData): Promise<void> {
    await this.queue.add(ExportJobType.BIWEEKLY_PROJECTS_REPORT, data, EXPORT_JOB_OPTIONS);
  }

  async addMonthlyOrgReport(data: MonthlyOrgReportJobData): Promise<void> {
    await this.queue.add(ExportJobType.MONTHLY_ORG_REPORT, data, EXPORT_JOB_OPTIONS);
  }

  // Status polling
  async getJobStatus(
    jobId: string,
    projectId: string,
    requesterId: string,
  ): Promise<JobStatusResponse> {
    const job = await this.queue.getJob(jobId);
    if (!job) throw new ResourceNotFoundException('Export job', jobId);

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
}
