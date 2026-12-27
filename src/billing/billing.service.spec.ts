import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { OrgRole, Plan } from '@prisma/client';
import { BillingService } from './billing.service';
import { createStripeClient, STRIPE_REQUEST_TIMEOUT_MS } from './billing.module';

function makeConfig(configMap: Record<string, string> = {}) {
  const defaults = {
    STRIPE_PRO_PRICE_ID: 'price_pro_123',
    STRIPE_BUSINESS_PRICE_ID: 'price_biz_456',
    FRONTEND_URL: 'https://app.example.com',
    STRIPE_WEBHOOK_SECRET: 'whsec_test',
    ...configMap,
  };
  return {
    getOrThrow: jest.fn().mockImplementation((key: string) => {
      if (key in defaults) return defaults[key as keyof typeof defaults];
      throw new Error(`Missing config: ${key}`);
    }),
  } as any;
}

function makeStripe() {
  return {
    checkout: {
      sessions: {
        create: jest.fn().mockResolvedValue({ url: 'https://checkout.stripe.com/pay/cs_123' }),
      },
    },
    billingPortal: {
      sessions: {
        create: jest.fn().mockResolvedValue({ url: 'https://billing.stripe.com/portal' }),
      },
    },
    webhooks: {
      constructEvent: jest.fn(),
    },
  } as any;
}

function makePrisma() {
  return {
    organization: {
      findUniqueOrThrow: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
    },
    orgMember: {
      findUnique: jest.fn(),
    },
    stripeEvent: {
      findUnique: jest.fn(),
      create: jest.fn(),
    },
  } as any;
}

function makeRedis() {
  return {
    acquireLock: jest.fn().mockResolvedValue('token-123'),
    releaseLock: jest.fn().mockResolvedValue(true),
  } as any;
}

function makeActivity() {
  return { log: jest.fn() } as any;
}

function makeLogger() {
  return { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as any;
}

describe('BillingService', () => {
  let service: BillingService;
  let stripe: ReturnType<typeof makeStripe>;
  let prisma: ReturnType<typeof makePrisma>;
  let redis: ReturnType<typeof makeRedis>;

  beforeEach(() => {
    stripe = makeStripe();
    prisma = makePrisma();
    redis = makeRedis();
    service = new BillingService(stripe, prisma, redis, makeConfig(), makeActivity(), makeLogger());
  });

  describe('authorization', () => {
    it('rejects checkout when org context is missing', async () => {
      await expect(service.createCheckoutSession(undefined, Plan.PRO, 'u-1')).rejects.toThrow(
        ForbiddenException,
      );
      expect(prisma.orgMember.findUnique).not.toHaveBeenCalled();
    });

    it('rejects checkout when actor is not a current org member', async () => {
      prisma.orgMember.findUnique.mockResolvedValueOnce(null);

      await expect(service.createCheckoutSession('org-1', Plan.PRO, 'u-1')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('rejects checkout when organization is deleted', async () => {
      prisma.orgMember.findUnique.mockResolvedValueOnce({
        role: OrgRole.OWNER,
        org: { deletedAt: new Date() },
        user: { deletedAt: null, bannedAt: null },
      });

      await expect(service.createCheckoutSession('org-1', Plan.PRO, 'u-1')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('rejects checkout for MEMBER and ADMIN roles', async () => {
      prisma.orgMember.findUnique.mockResolvedValueOnce({
        role: OrgRole.MEMBER,
        org: { deletedAt: null },
        user: { deletedAt: null, bannedAt: null },
      });
      await expect(service.createCheckoutSession('org-1', Plan.PRO, 'u-1')).rejects.toThrow(
        ForbiddenException,
      );

      prisma.orgMember.findUnique.mockResolvedValueOnce({
        role: OrgRole.ADMIN,
        org: { deletedAt: null },
        user: { deletedAt: null, bannedAt: null },
      });
      await expect(service.createCheckoutSession('org-1', Plan.PRO, 'u-1')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('rejects portal for non-OWNER role', async () => {
      prisma.orgMember.findUnique.mockResolvedValueOnce({
        role: OrgRole.ADMIN,
        org: { deletedAt: null },
        user: { deletedAt: null, bannedAt: null },
      });

      await expect(service.createPortalSession('org-1', 'u-1')).rejects.toThrow(ForbiddenException);
    });

    it('rejects subscription status for non-member', async () => {
      prisma.orgMember.findUnique.mockResolvedValueOnce(null);

      await expect(service.getSubscriptionStatus('org-1', 'u-1')).rejects.toThrow(
        ForbiddenException,
      );
    });
  });

  describe('createCheckoutSession', () => {
    beforeEach(() => {
      prisma.orgMember.findUnique.mockResolvedValue({
        role: OrgRole.OWNER,
        org: { deletedAt: null },
        user: { deletedAt: null, bannedAt: null },
      });
    });

    it('throws BadRequestException for FREE plan', async () => {
      await expect(service.createCheckoutSession('org-1', Plan.FREE, 'u-1')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('throws BadRequestException if organization is already on that plan', async () => {
      prisma.organization.findUniqueOrThrow.mockResolvedValueOnce({
        id: 'org-1',
        plan: Plan.PRO,
        stripeCustomerId: 'cus_123',
      });

      await expect(service.createCheckoutSession('org-1', Plan.PRO, 'u-1')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('creates a checkout session and returns URL', async () => {
      prisma.organization.findUniqueOrThrow.mockResolvedValueOnce({
        id: 'org-1',
        plan: Plan.FREE,
        stripeCustomerId: 'cus_123',
      });

      const result = await service.createCheckoutSession('org-1', Plan.PRO, 'u-1');

      expect(result).toEqual({ url: 'https://checkout.stripe.com/pay/cs_123' });
      expect(stripe.checkout.sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          customer: 'cus_123',
          mode: 'subscription',
        }),
      );
    });
  });

  describe('createPortalSession', () => {
    beforeEach(() => {
      prisma.orgMember.findUnique.mockResolvedValue({
        role: OrgRole.OWNER,
        org: { deletedAt: null },
        user: { deletedAt: null, bannedAt: null },
      });
    });

    it('throws BadRequestException if org has no stripeCustomerId', async () => {
      prisma.organization.findUniqueOrThrow.mockResolvedValueOnce({
        id: 'org-1',
        stripeCustomerId: null,
      });

      await expect(service.createPortalSession('org-1', 'u-1')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('creates a billing portal session and returns URL', async () => {
      prisma.organization.findUniqueOrThrow.mockResolvedValueOnce({
        id: 'org-1',
        stripeCustomerId: 'cus_123',
      });

      const result = await service.createPortalSession('org-1', 'u-1');

      expect(result).toEqual({ url: 'https://billing.stripe.com/portal' });
      expect(stripe.billingPortal.sessions.create).toHaveBeenCalledWith({
        customer: 'cus_123',
        return_url: 'https://app.example.com/settings/billing',
      });
    });
  });

  describe('getSubscriptionStatus', () => {
    it('returns org subscription status for current org member', async () => {
      prisma.orgMember.findUnique.mockResolvedValueOnce({
        role: OrgRole.MEMBER,
        org: { deletedAt: null },
        user: { deletedAt: null, bannedAt: null },
      });
      prisma.organization.findUniqueOrThrow.mockResolvedValueOnce({
        plan: Plan.PRO,
        stripeSubscriptionId: 'sub_123',
        stripeCurrentPeriodEnd: new Date('2026-12-31'),
      });

      const result = await service.getSubscriptionStatus('org-1', 'u-1');

      expect(result).toEqual({
        plan: Plan.PRO,
        subscriptionId: 'sub_123',
        currentPeriodEnd: new Date('2026-12-31'),
        isActive: true,
      });
    });
  });
});

describe('Stripe client configuration', () => {
  it('sets an explicit request timeout and disables retries', () => {
    const config = makeConfig({ STRIPE_SECRET_KEY: 'sk_test_timeout' });
    const stripe = createStripeClient(config);

    expect(stripe.getApiField('timeout')).toBe(STRIPE_REQUEST_TIMEOUT_MS);
    expect(stripe.getApiField('maxNetworkRetries')).toBe(0);
  });
});
