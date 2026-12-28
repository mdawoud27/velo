import { OrgRole } from '@prisma/client';

export const STRIPE_CLIENT = 'STRIPE_CLIENT';

export const BILLING_MANAGE_ROLES: readonly OrgRole[] = [OrgRole.OWNER];

// There is no webhook transaction timeout here any more. Every Stripe API call now happens
// before the transaction opens, so the transaction only does local database work and runs
// on Prisma's default interactive timeout.
