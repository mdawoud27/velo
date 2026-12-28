export interface DueReminderPayload {
  to: string;
  name: string;
  taskTitle: string;
  dueDate: string;
  taskUrl: string;
  /** Business identifiers for the side-effect claim (`due-reminder:<taskId>:<dueDateKey>`). */
  taskId: string;
  dueDateKey: string;
}
