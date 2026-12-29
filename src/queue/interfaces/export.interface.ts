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

export interface JobStatusResponse {
  jobId: string;
  status: 'waiting' | 'active' | 'completed' | 'failed' | 'delayed';
  progress: number | object;
  downloadUrl: string | null;
  filename: string | null;
  rowCount: number | null;
  failedReason: string | null;
}
