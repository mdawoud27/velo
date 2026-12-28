export interface SubscriptionExpiryWarningPayload {
  email: string;
  orgName: string;
  expiresAt: Date | string;
  /** Business identifier for the side-effect claim, with `expiresAt` as the period. */
  orgId: string;
}
