export interface SubscriptionExpiryWarningPayload {
  email: string;
  orgName: string;
  expiresAt: Date | string;
  /**
   * Business identifier for the side-effect claim, with `expiresAt` as the period.
   * Optional because jobs queued before it existed are still in Redis and must still
   * deliver; those fall back to the job-id claim alone.
   */
  orgId?: string;
}
