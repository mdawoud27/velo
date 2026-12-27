import { OrgRole } from '@prisma/client';

export const STRIPE_CLIENT = 'STRIPE_CLIENT';

export const BILLING_MANAGE_ROLES: readonly OrgRole[] = [OrgRole.OWNER];
