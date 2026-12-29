export interface ProjectExportJobData {
  projectId: string;
  requesterId: string;
  orgId: string;
  /**
   * Identity of this export request, added by `ExportQueueService` and part of the
   * job id. It makes each new request its own job (and its own claim), while a retry
   * of the same job keeps the id it was queued with.
   */
  requestId: string;
}

export interface WeeklyTasksReportJobData {
  orgId: string;
  ownerEmail: string;
  ownerName: string;
  orgName: string;
  /** Business identifier for the side-effect claim (`report:<orgId>:<period>`). */
  period?: string;
}

export interface BiweeklyProjectsReportJobData {
  orgId: string;
  ownerEmail: string;
  ownerName: string;
  orgName: string;
  /** Business identifier for the side-effect claim (`report:<orgId>:<period>`). */
  period?: string;
}

export interface MonthlyOrgReportJobData {
  orgId: string;
  ownerEmail: string;
  ownerName: string;
  orgName: string;
  /** Business identifier for the side-effect claim (`report:<orgId>:<period>`). */
  period?: string;
}

export interface ExportJobResult {
  downloadUrl: string;
  filename: string;
  rowCount: number;
}

/**
 * The request an export belongs to, stored with its claim result. The queue drops a
 * completed job after `removeOnComplete` jobs, and the status endpoint still has to
 * answer for it, so the identity it authorizes with has to outlive the job.
 */
export interface ExportClaimContext {
  projectId: string;
  requesterId: string;
}

/** What a completed export leaves behind once its job is gone. */
export interface StoredExportResult extends ExportJobResult {
  context?: ExportClaimContext;
}

export interface JobStatusResponse {
  jobId: string;
  status: 'waiting' | 'active' | 'completed' | 'failed' | 'delayed';
  progress: number | object;
  downloadUrl: string | null;
  filename: string | null;
  rowCount: number | null;
  failedReason: string | null;
}
