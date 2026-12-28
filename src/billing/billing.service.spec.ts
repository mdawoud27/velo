import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { OrgRole, Plan } from '@prisma/client';
import Stripe from 'stripe';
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
    subscriptions: {
      retrieve: jest.fn(),
    },
    webhooks: {
      constructEvent: jest.fn(),
    },
  } as any;
}

function makePrisma() {
  const prisma = {
    organization: {
      findUniqueOrThrow: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    orgMember: {
      findUnique: jest.fn(),
    },
    stripeEvent: {
      findUnique: jest.fn(),
      create: jest.fn(),
      createMany: jest.fn(),
    },
    // Interactive transactions run the callback with the same mock, so a test can see
    // exactly which writes the transaction performed.
    $transaction: jest.fn(),
  } as any;

  prisma.$transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) =>
    callback(prisma),
  );

  return prisma;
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

function makeSubscription(overrides: Record<string, unknown> = {}): Stripe.Subscription {
  return {
    id: 'sub_123',
    object: 'subscription',
    status: 'active',
    metadata: { orgId: 'org-1' },
    items: {
      data: [{ price: { id: 'price_pro_123' }, current_period_end: 1_800_000_000 }],
    },
    ...overrides,
  } as unknown as Stripe.Subscription;
}

function makeStripeEvent(overrides: Partial<Stripe.Event> = {}): Stripe.Event {
  return {
    id: 'evt_test_1',
    object: 'event',
    api_version: '2026-08-26.dahlia',
    created: 1_700_000_000,
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    type: 'customer.subscription.updated',
    data: { object: makeSubscription(), previous_attributes: undefined },
    ...overrides,
  } as unknown as Stripe.Event;
}

function makeInvoicePaidEvent(
  overrides: Partial<Stripe.Event> = {},
  subscriptionId = 'sub_123',
): Stripe.Event {
  return makeStripeEvent({
    type: 'invoice.paid',
    data: {
      object: {
        id: 'in_test_1',
        object: 'invoice',
        parent: { subscription_details: { subscription: subscriptionId } },
      },
      previous_attributes: undefined,
    },
    ...overrides,
  } as unknown as Partial<Stripe.Event>);
}

function makeCheckoutCompletedEvent(
  overrides: Partial<Stripe.Event> = {},
  subscriptionId = 'sub_123',
): Stripe.Event {
  return makeStripeEvent({
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_test_1',
        object: 'checkout.session',
        subscription: subscriptionId,
        metadata: { orgId: 'org-1' },
      },
      previous_attributes: undefined,
    },
    ...overrides,
  } as unknown as Partial<Stripe.Event>);
}

describe('BillingService webhook handling', () => {
  let service: BillingService;
  let stripe: ReturnType<typeof makeStripe>;
  let prisma: ReturnType<typeof makePrisma>;
  let redis: ReturnType<typeof makeRedis>;
  let activity: ReturnType<typeof makeActivity>;
  let transactionRejected: boolean;
  let transactionOpen: boolean;
  let stripeCallsInsideTransaction: string[];

  const rawBody = Buffer.from('{"id":"evt_test_1"}');
  const signature = 't=1,v1=test';
  const eventCreated = new Date(1_700_000_000 * 1000);

  beforeEach(() => {
    transactionRejected = false;
    transactionOpen = false;
    stripeCallsInsideTransaction = [];
    stripe = makeStripe();
    prisma = makePrisma();
    redis = makeRedis();
    activity = makeActivity();
    service = new BillingService(stripe, prisma, redis, makeConfig(), activity, makeLogger());

    // Records any Stripe round trip that happens while the transaction is open. Holding a
    // pool connection across one is exactly what the transaction timeout used to hide.
    stripe.subscriptions.retrieve.mockImplementation(async () => {
      if (transactionOpen) stripeCallsInsideTransaction.push('subscriptions.retrieve');
      return makeSubscription();
    });

    // Mirrors Postgres: the callback runs against the same client, and a throw means
    // everything it wrote is rolled back.
    prisma.$transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => {
      transactionOpen = true;
      try {
        return await callback(prisma);
      } catch (err) {
        transactionRejected = true;
        throw err;
      } finally {
        transactionOpen = false;
      }
    });
  });

  it('claims the event and writes state inside one transaction', async () => {
    stripe.webhooks.constructEvent.mockReturnValue(makeStripeEvent());
    prisma.stripeEvent.createMany.mockResolvedValue({ count: 1 });
    prisma.organization.updateMany.mockResolvedValue({ count: 1 });

    const result = await service.handleStripeWebhook(rawBody, signature);

    expect(result).toEqual({ received: true });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.stripeEvent.createMany).toHaveBeenCalledWith({
      data: [{ id: 'evt_test_1', type: 'customer.subscription.updated' }],
      skipDuplicates: true,
    });
    expect(prisma.organization.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'org-1',
        OR: [{ stripeLastEventCreated: null }, { stripeLastEventCreated: { lte: eventCreated } }],
      },
      data: {
        plan: Plan.PRO,
        stripeSubscriptionId: 'sub_123',
        stripeCurrentPeriodEnd: new Date(1_800_000_000 * 1000),
        stripeLastEventCreated: eventCreated,
      },
    });
    expect(activity.log).toHaveBeenCalledTimes(1);
    expect(transactionRejected).toBe(false);
    expect(redis.acquireLock).not.toHaveBeenCalled();
  });

  it('leaves no claim behind when the handler fails, so a retry can apply it', async () => {
    stripe.webhooks.constructEvent.mockReturnValue(makeStripeEvent());
    prisma.stripeEvent.createMany.mockResolvedValue({ count: 1 });
    prisma.organization.updateMany.mockRejectedValueOnce(new Error('database is down'));

    await expect(service.handleStripeWebhook(rawBody, signature)).rejects.toThrow(
      'database is down',
    );

    expect(transactionRejected).toBe(true);
    expect(prisma.stripeEvent.createMany).toHaveBeenCalledTimes(1);
    expect(prisma.stripeEvent.create).not.toHaveBeenCalled();
  });

  it('answers retryably and leaves no claim when the organization is missing', async () => {
    stripe.webhooks.constructEvent.mockReturnValue(makeStripeEvent());
    prisma.stripeEvent.createMany.mockResolvedValue({ count: 1 });
    prisma.organization.updateMany.mockResolvedValue({ count: 0 });
    prisma.organization.findUnique.mockResolvedValue(null);

    // A 200 here is how the event used to be lost: Stripe stops retrying.
    await expect(service.handleStripeWebhook(rawBody, signature)).rejects.toThrow(
      'matched no organization',
    );

    expect(transactionRejected).toBe(true);
    expect(activity.log).not.toHaveBeenCalled();
  });

  it('answers retryably for a subscription with no organization, without opening a transaction', async () => {
    stripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent({
        data: { object: makeSubscription({ metadata: {} }), previous_attributes: undefined },
      } as unknown as Partial<Stripe.Event>),
    );

    await expect(service.handleStripeWebhook(rawBody, signature)).rejects.toThrow(
      'matched no organization',
    );

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.stripeEvent.createMany).not.toHaveBeenCalled();
  });

  it('does not regress state when an older event arrives', async () => {
    const olderCreated = 1_699_999_000;
    stripe.webhooks.constructEvent.mockReturnValue(makeStripeEvent({ created: olderCreated }));
    prisma.stripeEvent.createMany.mockResolvedValue({ count: 1 });
    prisma.organization.updateMany.mockResolvedValue({ count: 0 });
    prisma.organization.findUnique.mockResolvedValue({ id: 'org-1' });

    await expect(service.handleStripeWebhook(rawBody, signature)).resolves.toEqual({
      received: true,
    });

    expect(transactionRejected).toBe(false);
    expect(activity.log).not.toHaveBeenCalled();
    expect(prisma.organization.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'org-1',
          OR: [
            { stripeLastEventCreated: null },
            { stripeLastEventCreated: { lte: new Date(olderCreated * 1000) } },
          ],
        },
      }),
    );
  });

  it('treats a duplicate delivery as already processed', async () => {
    stripe.webhooks.constructEvent.mockReturnValue(makeStripeEvent());
    prisma.stripeEvent.createMany.mockResolvedValue({ count: 0 });

    await expect(service.handleStripeWebhook(rawBody, signature)).resolves.toEqual({
      received: true,
    });

    expect(prisma.organization.updateMany).not.toHaveBeenCalled();
    expect(transactionRejected).toBe(false);
  });

  it('rejects an invalid signature without touching the database', async () => {
    stripe.webhooks.constructEvent.mockImplementation(() => {
      throw new Error('No signatures found matching the expected signature');
    });

    await expect(service.handleStripeWebhook(rawBody, signature)).rejects.toThrow(
      BadRequestException,
    );

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.stripeEvent.createMany).not.toHaveBeenCalled();
    expect(prisma.organization.updateMany).not.toHaveBeenCalled();
  });

  it('resolves invoice.paid from Stripe before the transaction and writes the whole state', async () => {
    stripe.webhooks.constructEvent.mockReturnValue(makeInvoicePaidEvent());
    prisma.stripeEvent.createMany.mockResolvedValue({ count: 1 });
    prisma.organization.updateMany.mockResolvedValue({ count: 1 });

    await expect(service.handleStripeWebhook(rawBody, signature)).resolves.toEqual({
      received: true,
    });

    expect(stripe.subscriptions.retrieve).toHaveBeenCalledWith('sub_123');
    expect(stripeCallsInsideTransaction).toEqual([]);
    expect(prisma.organization.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'org-1',
        OR: [{ stripeLastEventCreated: null }, { stripeLastEventCreated: { lte: eventCreated } }],
      },
      data: {
        plan: Plan.PRO,
        stripeSubscriptionId: 'sub_123',
        stripeCurrentPeriodEnd: new Date(1_800_000_000 * 1000),
        stripeLastEventCreated: eventCreated,
      },
    });
  });

  it('resolves the subscription for checkout.session.completed and writes the whole state', async () => {
    stripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent({
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_test_1',
            object: 'checkout.session',
            subscription: 'sub_123',
            metadata: { orgId: 'org-1' },
          },
          previous_attributes: undefined,
        },
      } as unknown as Partial<Stripe.Event>),
    );
    prisma.stripeEvent.createMany.mockResolvedValue({ count: 1 });
    prisma.organization.updateMany.mockResolvedValue({ count: 1 });

    await expect(service.handleStripeWebhook(rawBody, signature)).resolves.toEqual({
      received: true,
    });

    expect(stripe.subscriptions.retrieve).toHaveBeenCalledWith('sub_123');
    expect(stripeCallsInsideTransaction).toEqual([]);
    expect(prisma.organization.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          plan: Plan.PRO,
          stripeSubscriptionId: 'sub_123',
          stripeCurrentPeriodEnd: new Date(1_800_000_000 * 1000),
          stripeLastEventCreated: eventCreated,
        },
      }),
    );
  });

  it('writes only the subscription id when a checkout lands on a subscription that is not active yet', async () => {
    stripe.webhooks.constructEvent.mockReturnValue(makeCheckoutCompletedEvent());
    stripe.subscriptions.retrieve.mockResolvedValue(makeSubscription({ status: 'incomplete' }));
    prisma.stripeEvent.createMany.mockResolvedValue({ count: 1 });
    prisma.organization.updateMany.mockResolvedValue({ count: 1 });

    await expect(service.handleStripeWebhook(rawBody, signature)).resolves.toEqual({
      received: true,
    });

    // The partial write carries no plan, no period end and above all no watermark. An
    // incomplete subscription resolves to FREE, and writing that with the watermark dropped
    // a paying organization to FREE until activation and suppressed the older
    // subscription.updated that would have restored the plan.
    expect(prisma.organization.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'org-1',
        OR: [{ stripeLastEventCreated: null }, { stripeLastEventCreated: { lte: eventCreated } }],
      },
      data: { stripeSubscriptionId: 'sub_123' },
    });
  });

  it('writes the whole state and advances the watermark when the activation event follows', async () => {
    const activated = 1_700_000_400;
    stripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent({ id: 'evt_activated', created: activated }),
    );
    prisma.stripeEvent.createMany.mockResolvedValue({ count: 1 });
    prisma.organization.updateMany.mockResolvedValue({ count: 1 });

    await expect(service.handleStripeWebhook(rawBody, signature)).resolves.toEqual({
      received: true,
    });

    expect(prisma.organization.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'org-1',
        OR: [
          { stripeLastEventCreated: null },
          { stripeLastEventCreated: { lte: new Date(activated * 1000) } },
        ],
      },
      data: {
        plan: Plan.PRO,
        stripeSubscriptionId: 'sub_123',
        stripeCurrentPeriodEnd: new Date(1_800_000_000 * 1000),
        stripeLastEventCreated: new Date(activated * 1000),
      },
    });
  });

  it('writes only the subscription id when invoice.paid reads a subscription that is not active', async () => {
    stripe.webhooks.constructEvent.mockReturnValue(makeInvoicePaidEvent());
    stripe.subscriptions.retrieve.mockResolvedValue(makeSubscription({ status: 'past_due' }));
    prisma.stripeEvent.createMany.mockResolvedValue({ count: 1 });
    prisma.organization.updateMany.mockResolvedValue({ count: 1 });

    await expect(service.handleStripeWebhook(rawBody, signature)).resolves.toEqual({
      received: true,
    });

    expect(prisma.organization.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'org-1',
        OR: [{ stripeLastEventCreated: null }, { stripeLastEventCreated: { lte: eventCreated } }],
      },
      data: { stripeSubscriptionId: 'sub_123' },
    });
  });

  it('still downgrades to FREE and advances the watermark when subscription.updated is not active', async () => {
    stripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent({
        data: { object: makeSubscription({ status: 'past_due' }), previous_attributes: undefined },
      } as unknown as Partial<Stripe.Event>),
    );
    prisma.stripeEvent.createMany.mockResolvedValue({ count: 1 });
    prisma.organization.updateMany.mockResolvedValue({ count: 1 });

    await expect(service.handleStripeWebhook(rawBody, signature)).resolves.toEqual({
      received: true,
    });

    // Authoritative for status: a complete write, FREE included.
    expect(prisma.organization.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'org-1',
        OR: [{ stripeLastEventCreated: null }, { stripeLastEventCreated: { lte: eventCreated } }],
      },
      data: {
        plan: Plan.FREE,
        stripeSubscriptionId: 'sub_123',
        stripeCurrentPeriodEnd: new Date(1_800_000_000 * 1000),
        stripeLastEventCreated: eventCreated,
      },
    });
  });

  it('claims an older subscription.updated that a newer invoice.paid already outranks', async () => {
    const newer = 1_700_000_500;
    const older = 1_700_000_100;

    stripe.webhooks.constructEvent.mockReturnValueOnce(
      makeInvoicePaidEvent({ id: 'evt_invoice_paid', created: newer }),
    );
    prisma.stripeEvent.createMany.mockResolvedValueOnce({ count: 1 });
    prisma.organization.updateMany.mockResolvedValueOnce({ count: 1 });

    await service.handleStripeWebhook(rawBody, signature);

    // invoice.paid stored the plan it read from the live subscription, which is the point:
    // the watermark it advanced no longer hides a plan it never wrote.
    expect(prisma.organization.updateMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ data: expect.objectContaining({ plan: Plan.PRO }) }),
    );

    stripe.webhooks.constructEvent.mockReturnValueOnce(
      makeStripeEvent({ id: 'evt_older_update', created: older }),
    );
    prisma.stripeEvent.createMany.mockResolvedValueOnce({ count: 1 });
    prisma.organization.updateMany.mockResolvedValueOnce({ count: 0 });
    prisma.organization.findUnique.mockResolvedValue({ id: 'org-1' });

    await expect(service.handleStripeWebhook(rawBody, signature)).resolves.toEqual({
      received: true,
    });

    // The older event is claimed (it was processed, the answer was "already newer"), so it
    // is not retried forever, and the guarded write it attempted carried the whole state.
    expect(prisma.stripeEvent.createMany).toHaveBeenNthCalledWith(2, {
      data: [{ id: 'evt_older_update', type: 'customer.subscription.updated' }],
      skipDuplicates: true,
    });
    expect(prisma.organization.updateMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: expect.objectContaining({
          plan: Plan.PRO,
          stripeSubscriptionId: 'sub_123',
          stripeLastEventCreated: new Date(older * 1000),
        }),
      }),
    );
    expect(transactionRejected).toBe(false);
    expect(activity.log).not.toHaveBeenCalled();
  });

  it('logs a failed payment without reading or advancing the watermark', async () => {
    stripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent({
        type: 'invoice.payment_failed',
        data: {
          object: {
            id: 'in_test_failed',
            object: 'invoice',
            customer: 'cus_123',
            attempt_count: 2,
          },
          previous_attributes: undefined,
        },
      } as unknown as Partial<Stripe.Event>),
    );
    prisma.organization.findFirst.mockResolvedValue({ id: 'org-1' });
    prisma.stripeEvent.createMany.mockResolvedValue({ count: 1 });

    await expect(service.handleStripeWebhook(rawBody, signature)).resolves.toEqual({
      received: true,
    });

    expect(prisma.organization.updateMany).not.toHaveBeenCalled();
    expect(activity.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'org.payment.failed' }),
    );
  });

  it('answers 200 for an event type it has no handler for and claims nothing', async () => {
    stripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent({ type: 'customer.created' } as unknown as Partial<Stripe.Event>),
    );

    await expect(service.handleStripeWebhook(rawBody, signature)).resolves.toEqual({
      received: true,
    });

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.stripeEvent.createMany).not.toHaveBeenCalled();
  });
});
