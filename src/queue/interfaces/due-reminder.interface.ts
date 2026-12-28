export interface DueReminderPayload {
  to: string;
  name: string;
  taskTitle: string;
  dueDate: string;
  taskUrl: string;
  /**
   * Business identifiers for the side-effect claim (`due-reminder:<taskId>:<dueDateKey>`).
   * Optional because jobs queued before they existed are still in Redis and must
   * still deliver; those fall back to the job-id claim alone.
   */
  taskId?: string;
  dueDateKey?: string;
}
