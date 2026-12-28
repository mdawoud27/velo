import { OrgRole } from '@prisma/client';

export const STRIPE_CLIENT = 'STRIPE_CLIENT';

export const BILLING_MANAGE_ROLES: readonly OrgRole[] = [OrgRole.OWNER];

// A webhook transaction holds a connection for the handler round trip (one Stripe
// retrieve on invoice.paid), so it needs more than Prisma's 5s default.
export const STRIPE_WEBHOOK_TRANSACTION_TIMEOUT_MS = 20_000;
