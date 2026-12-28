import { INestApplication } from '@nestjs/common';
import { Plan } from '@prisma/client';
import request from 'supertest';
import Stripe from 'stripe';
import { ActivityService } from 'src/activity/activity.service';
import { BillingService } from 'src/billing/billing.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { RedisService } from 'src/redis/redis.service';
import { createTestApp } from './support/test-app';
import { resetDatabase } from './support/db.helper';
import { createUser } from './support/factories/user.factory';
import { createOrganization } from './support/factories/organization.factory';
import { STRIPE_CLIENT } from 'src/billing/constants';

const WEBHOOK_PATH = '/api/v1/billing/webhook';
const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET ?? 'whsec_test_dummysecretforci';
const PRO_PRICE_ID = process.env.STRIPE_PRO_PRICE_ID ?? 'price_test_pro_dummy';
const BUSINESS_PRICE_ID = process.env.STRIPE_BUSINESS_PRICE_ID ?? 'price_test_business_dummy';

// Signs payloads locally so the suite never calls Stripe.
const signer = new Stripe('sk_test_dummykeyfortesting');

function sign(payload: string): string {
  return signer.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
}

function stripeEvent(params: {
  id: string;
  type: string;
  created: number;
  object: Record<string, unknown>;
}): string {
  return JSON.stringify({
    id: params.id,
    object: 'event',
    api_version: '2026-08-26.dahlia',
    created: params.created,
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    type: params.type,
    data: { object: params.object },
  });
}

function subscription(params: {
  id?: string;
  orgId: string;
  priceId?: string;
  periodEnd?: number;
  status?: string;
}): Record<string, unknown> {
  return {
    id: params.id ?? 'sub_test',
    object: 'subscription',
    status: params.status ?? 'active',
    metadata: { orgId: params.orgId },
    items: {
      data: [
        {
          price: { id: params.priceId ?? PRO_PRICE_ID },
          current_period_end: params.periodEnd ?? 1_800_000_000,
        },
      ],
    },
  };
}

describe('Billing webhook (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: RedisService;
  let activity: { log: jest.Mock };
  let billing: BillingService;
  let stripe: Stripe;

  beforeAll(async () => {
    // rawBody mirrors src/main.ts: Stripe signature verification needs the exact bytes.
    app = await createTestApp({ rawBody: true });
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    activity = app.get(ActivityService) as unknown as { log: jest.Mock };
    billing = app.get(BillingService);
    stripe = app.get<Stripe>(STRIPE_CLIENT);
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
    await resetDatabase(prisma, redis);
    activity.log.mockClear();
  });

  afterAll(async () => {
    await app.close();
  });

  function post(payload: string, signature = sign(payload)) {
    return request(app.getHttpServer())
      .post(WEBHOOK_PATH)
      .set('Content-Type', 'application/json')
      .set('stripe-signature', signature)
      .send(payload);
  }

  function appliedSubscriptionUpdates(): unknown[] {
    return activity.log.mock.calls
      .map((call) => call[0] as { action?: string })
      .filter((entry) => entry?.action === 'org.subscription.updated');
  }

  it('applies a concurrently duplicated event exactly once', async () => {
    // Redis is a mock here (test/support/e2e-setup.ts) whose set() ignores NX and EX, so
    // the lock can never deduplicate in this suite. The guarantee has to come from Postgres.
    //
    // The four deliveries enter the service directly instead of going through supertest:
    // the HTTP client can serialize the requests, which would hide the race. Four
    // overlapping calls each open their own transaction against the real database, which is
    // the contention this test is about.
    const user = await createUser(prisma);
    const org = await createOrganization(prisma, user.id);
    const created = 1_700_000_000;
    const payload = stripeEvent({
      id: 'evt_parallel_duplicate',
      type: 'customer.subscription.updated',
      created,
      object: subscription({ id: 'sub_parallel', orgId: org.id }),
    });

    const signature = sign(payload);
    const results = await Promise.all(
      [0, 1, 2, 3].map(() => billing.handleStripeWebhook(Buffer.from(payload), signature)),
    );

    expect(results).toEqual([
      { received: true },
      { received: true },
      { received: true },
      { received: true },
    ]);
    expect(await prisma.stripeEvent.count({ where: { id: 'evt_parallel_duplicate' } })).toBe(1);
    expect(appliedSubscriptionUpdates()).toHaveLength(1);

    const stored = await prisma.organization.findUniqueOrThrow({ where: { id: org.id } });
    expect(stored.plan).toBe(Plan.PRO);
    expect(stored.stripeSubscriptionId).toBe('sub_parallel');
    expect(stored.stripeLastEventCreated).toEqual(new Date(created * 1000));
  });

  it('rolls the claim back when the handler fails, then applies on retry', async () => {
    const user = await createUser(prisma);
    const org = await createOrganization(prisma, user.id);
    const otherUser = await createUser(prisma);
    const otherOrg = await createOrganization(prisma, otherUser.id, {
      stripeSubscriptionId: 'sub_conflict',
    });

    const created = 1_700_000_100;
    const payload = stripeEvent({
      id: 'evt_retry_after_failure',
      type: 'customer.subscription.updated',
      created,
      object: subscription({ id: 'sub_conflict', orgId: org.id }),
    });
    const signature = sign(payload);

    // The write collides with the unique index on Organization.stripeSubscriptionId, so the
    // handler throws. P2002 maps to 409 through the Prisma exception filter; any non-2xx
    // here means Stripe retries.
    const failed = await post(payload, signature);
    expect([409, 500]).toContain(failed.status);

    expect(await prisma.stripeEvent.count({ where: { id: 'evt_retry_after_failure' } })).toBe(0);
    const unchanged = await prisma.organization.findUniqueOrThrow({ where: { id: org.id } });
    expect(unchanged.plan).toBe(Plan.FREE);
    expect(unchanged.stripeSubscriptionId).toBeNull();
    expect(unchanged.stripeLastEventCreated).toBeNull();

    // Clear the conflicting row, then replay the same delivery.
    await prisma.organization.update({
      where: { id: otherOrg.id },
      data: { stripeSubscriptionId: null },
    });

    await post(payload, signature).expect(200);

    expect(await prisma.stripeEvent.count({ where: { id: 'evt_retry_after_failure' } })).toBe(1);
    const applied = await prisma.organization.findUniqueOrThrow({ where: { id: org.id } });
    expect(applied.plan).toBe(Plan.PRO);
    expect(applied.stripeSubscriptionId).toBe('sub_conflict');
    expect(applied.stripeLastEventCreated).toEqual(new Date(created * 1000));
  });

  it('does not regress stored state when an older event arrives', async () => {
    const user = await createUser(prisma);
    const org = await createOrganization(prisma, user.id);

    const newer = 1_700_000_500;
    const older = 1_700_000_100;

    const newerPayload = stripeEvent({
      id: 'evt_newer_state',
      type: 'customer.subscription.updated',
      created: newer,
      object: subscription({
        id: 'sub_newer',
        orgId: org.id,
        priceId: PRO_PRICE_ID,
        periodEnd: 1_900_000_000,
      }),
    });
    await post(newerPayload).expect(200);

    const olderPayload = stripeEvent({
      id: 'evt_older_state',
      type: 'customer.subscription.updated',
      created: older,
      object: subscription({
        id: 'sub_older',
        orgId: org.id,
        priceId: BUSINESS_PRICE_ID,
        periodEnd: 1_700_500_000,
      }),
    });
    await post(olderPayload).expect(200);

    const stored = await prisma.organization.findUniqueOrThrow({ where: { id: org.id } });
    expect(stored.plan).toBe(Plan.PRO);
    expect(stored.stripeSubscriptionId).toBe('sub_newer');
    expect(stored.stripeCurrentPeriodEnd).toEqual(new Date(1_900_000_000 * 1000));
    expect(stored.stripeLastEventCreated).toEqual(new Date(newer * 1000));
    expect(appliedSubscriptionUpdates()).toHaveLength(1);
  });

  it('keeps a cancelled subscription cancelled when a checkout event arrives late', async () => {
    const user = await createUser(prisma);
    const org = await createOrganization(prisma, user.id);

    const deletedAt = 1_700_000_900;
    await post(
      stripeEvent({
        id: 'evt_subscription_deleted',
        type: 'customer.subscription.deleted',
        created: deletedAt,
        object: { id: 'sub_cancelled', object: 'subscription', metadata: { orgId: org.id } },
      }),
    ).expect(200);

    // checkout.session.completed created before the deletion: it must not restore the id.
    // The handler reads the subscription from Stripe, so stub that read.
    jest
      .spyOn(stripe.subscriptions, 'retrieve')
      .mockResolvedValue(
        subscription({ id: 'sub_cancelled', orgId: org.id, status: 'canceled' }) as never,
      );

    await post(
      stripeEvent({
        id: 'evt_late_checkout',
        type: 'checkout.session.completed',
        created: 1_700_000_600,
        object: {
          id: 'cs_test_late',
          object: 'checkout.session',
          subscription: 'sub_cancelled',
          metadata: { orgId: org.id },
        },
      }),
    ).expect(200);

    const stored = await prisma.organization.findUniqueOrThrow({ where: { id: org.id } });
    expect(stored.plan).toBe(Plan.FREE);
    expect(stored.stripeSubscriptionId).toBeNull();
    expect(stored.stripeCurrentPeriodEnd).toBeNull();
    expect(stored.stripeLastEventCreated).toEqual(new Date(deletedAt * 1000));
  });

  it('keeps an existing plan when a checkout lands on a subscription that is not active yet', async () => {
    const user = await createUser(prisma);
    const started = 1_700_000_000;
    const org = await createOrganization(prisma, user.id, {
      plan: Plan.PRO,
      stripeSubscriptionId: 'sub_current',
      stripeCurrentPeriodEnd: new Date(1_750_000_000 * 1000),
      stripeLastEventCreated: new Date(started * 1000),
    });

    jest
      .spyOn(stripe.subscriptions, 'retrieve')
      .mockResolvedValue(
        subscription({ id: 'sub_renewal', orgId: org.id, status: 'incomplete' }) as never,
      );

    const checkoutCreated = started + 100;
    await post(
      stripeEvent({
        id: 'evt_checkout_incomplete',
        type: 'checkout.session.completed',
        created: checkoutCreated,
        object: {
          id: 'cs_test_incomplete',
          object: 'checkout.session',
          subscription: 'sub_renewal',
          metadata: { orgId: org.id },
        },
      }),
    ).expect(200);

    // The subscription id is stored so the activation event can be matched to this org, but
    // plan and period end stay the ones the PRO subscription left, and the watermark has not
    // moved: the organization keeps the plan it paid for while the checkout settles.
    const afterCheckout = await prisma.organization.findUniqueOrThrow({ where: { id: org.id } });
    expect(afterCheckout.plan).toBe(Plan.PRO);
    expect(afterCheckout.stripeSubscriptionId).toBe('sub_renewal');
    expect(afterCheckout.stripeCurrentPeriodEnd).toEqual(new Date(1_750_000_000 * 1000));
    expect(afterCheckout.stripeLastEventCreated).toEqual(new Date(started * 1000));

    // Activation is authoritative for status: it writes the whole state and moves the
    // watermark, which is why the partial write above could leave it alone.
    const activatedCreated = started + 200;
    await post(
      stripeEvent({
        id: 'evt_renewal_active',
        type: 'customer.subscription.updated',
        created: activatedCreated,
        object: subscription({
          id: 'sub_renewal',
          orgId: org.id,
          status: 'active',
          periodEnd: 1_900_000_000,
        }),
      }),
    ).expect(200);

    const activated = await prisma.organization.findUniqueOrThrow({ where: { id: org.id } });
    expect(activated.plan).toBe(Plan.PRO);
    expect(activated.stripeSubscriptionId).toBe('sub_renewal');
    expect(activated.stripeCurrentPeriodEnd).toEqual(new Date(1_900_000_000 * 1000));
    expect(activated.stripeLastEventCreated).toEqual(new Date(activatedCreated * 1000));
  });

  it('returns 400 for an invalid signature and writes nothing', async () => {
    const user = await createUser(prisma);
    const org = await createOrganization(prisma, user.id);
    const payload = stripeEvent({
      id: 'evt_bad_signature',
      type: 'customer.subscription.updated',
      created: 1_700_001_000,
      object: subscription({ id: 'sub_bad_sig', orgId: org.id }),
    });

    await post(payload, 't=1,v1=deadbeef').expect(400);

    expect(await prisma.stripeEvent.count()).toBe(0);
    expect(activity.log).not.toHaveBeenCalled();

    const stored = await prisma.organization.findUniqueOrThrow({ where: { id: org.id } });
    expect(stored.plan).toBe(Plan.FREE);
    expect(stored.stripeSubscriptionId).toBeNull();
    expect(stored.stripeLastEventCreated).toBeNull();
  });
  it('answers retryably when the organization is missing, then applies it once it exists', async () => {
    const user = await createUser(prisma);
    const orgId = 'c0ffee00-0000-4000-8000-000000000001';
    const created = 1_700_004_000;
    const payload = stripeEvent({
      id: 'evt_orphan_subscription',
      type: 'customer.subscription.updated',
      created,
      object: subscription({ id: 'sub_orphan', orgId }),
    });

    // Nothing to apply yet. A 200 here would make Stripe stop retrying and lose the event.
    const first = await post(payload);
    expect(first.status).toBeGreaterThanOrEqual(500);
    expect(await prisma.stripeEvent.count({ where: { id: 'evt_orphan_subscription' } })).toBe(0);

    await createOrganization(prisma, user.id, { id: orgId });

    await post(payload).expect(200);

    expect(await prisma.stripeEvent.count({ where: { id: 'evt_orphan_subscription' } })).toBe(1);
    const stored = await prisma.organization.findUniqueOrThrow({ where: { id: orgId } });
    expect(stored.plan).toBe(Plan.PRO);
    expect(stored.stripeLastEventCreated).toEqual(new Date(created * 1000));
  });

  it('keeps the plan a stale subscription.updated carries because invoice.paid wrote it first', async () => {
    const user = await createUser(prisma);
    const org = await createOrganization(prisma, user.id);

    const invoiceCreated = 1_700_006_000;
    const updateCreated = 1_700_005_000;

    // The plan changed in Stripe before the invoice was issued, so the live subscription
    // invoice.paid reads is already on BUSINESS.
    jest.spyOn(stripe.subscriptions, 'retrieve').mockResolvedValue(
      subscription({
        id: 'sub_paid',
        orgId: org.id,
        priceId: BUSINESS_PRICE_ID,
        periodEnd: 1_900_000_000,
      }) as never,
    );

    await post(
      stripeEvent({
        id: 'evt_invoice_paid_first',
        type: 'invoice.paid',
        created: invoiceCreated,
        object: {
          id: 'in_paid',
          object: 'invoice',
          parent: { subscription_details: { subscription: 'sub_paid' } },
        },
      }),
    ).expect(200);

    // The subscription.updated that carried the plan change is older, so it is skipped as
    // stale and claimed. The plan is still stored, because invoice.paid wrote all of it.
    await post(
      stripeEvent({
        id: 'evt_update_after_invoice',
        type: 'customer.subscription.updated',
        created: updateCreated,
        object: subscription({
          id: 'sub_paid',
          orgId: org.id,
          priceId: BUSINESS_PRICE_ID,
          periodEnd: 1_800_000_000,
        }),
      }),
    ).expect(200);

    const stored = await prisma.organization.findUniqueOrThrow({ where: { id: org.id } });
    expect(stored.plan).toBe(Plan.BUSINESS);
    expect(stored.stripeSubscriptionId).toBe('sub_paid');
    expect(stored.stripeCurrentPeriodEnd).toEqual(new Date(1_900_000_000 * 1000));
    expect(stored.stripeLastEventCreated).toEqual(new Date(invoiceCreated * 1000));
    expect(await prisma.stripeEvent.count()).toBe(2);
  });
});
