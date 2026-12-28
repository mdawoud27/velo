import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common';
import { OrgRole, Plan, Prisma } from '@prisma/client';
import { LoggerService } from 'src/logger/logger.service';
import Stripe from 'stripe';
import { PrismaService } from 'src/prisma/prisma.service';
import { RedisService } from 'src/redis/redis.service';
import { ConfigService } from '@nestjs/config';
import { ActivityService } from 'src/activity/activity.service';
import {
  BILLING_MANAGE_ROLES,
  STRIPE_CLIENT,
  STRIPE_WEBHOOK_TRANSACTION_TIMEOUT_MS,
} from './constants';

type StripeWebhookOutcome = 'applied' | 'stale' | 'unmatched';

class UnmatchedStripeEventError extends Error {
  constructor(eventId: string) {
    super(`Stripe event ${eventId} matched no organization`);
    this.name = 'UnmatchedStripeEventError';
  }
}

@Injectable()
export class BillingService {
  private readonly planMap: Record<string, Plan>;

  constructor(
    @Inject(STRIPE_CLIENT) private readonly stripe: Stripe,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly config: ConfigService,
    private readonly activity: ActivityService,
    private readonly logger: LoggerService,
  ) {
    this.planMap = {
      [config.getOrThrow('STRIPE_PRO_PRICE_ID')]: Plan.PRO,
      [config.getOrThrow('STRIPE_BUSINESS_PRICE_ID')]: Plan.BUSINESS,
    };
  }

  async createCheckoutSession(
    orgId: string | undefined,
    plan: Plan,
    actorId: string,
  ): Promise<{ url: string }> {
    const verifiedOrgId = await this.assertOrgBillingAccess(orgId, actorId, BILLING_MANAGE_ROLES);

    if (plan === Plan.FREE) {
      throw new BadRequestException('Cannot create a checkout session for the FREE plan');
    }

    const priceMap: Partial<Record<Plan, string>> = {
      [Plan.PRO]: this.config.getOrThrow('STRIPE_PRO_PRICE_ID'),
      [Plan.BUSINESS]: this.config.getOrThrow('STRIPE_BUSINESS_PRICE_ID'),
    };
    const priceId = priceMap[plan];
    if (!priceId) {
      throw new BadRequestException(`No price configured for plan: ${plan}`);
    }

    const org = await this.prisma.organization.findUniqueOrThrow({ where: { id: verifiedOrgId } });

    if (org.plan === plan) {
      throw new BadRequestException(`Organization is already on the ${plan} plan`);
    }

    // Lazy Stripe customer creation
    const customerId = org.stripeCustomerId ?? (await this.getOrCreateCustomer(verifiedOrgId, org));

    const session = await this.stripe.checkout.sessions.create({
      customer: customerId,
      mode: 'subscription',
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${this.config.getOrThrow('FRONTEND_URL')}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${this.config.getOrThrow('FRONTEND_URL')}/billing/cancelled`,
      metadata: { orgId: verifiedOrgId },
      subscription_data: {
        metadata: { orgId: verifiedOrgId }, // also on the subscription for lookup via subscription.updated
      },
    });

    if (!session.url) {
      throw new InternalServerErrorException('Stripe did not return a checkout URL');
    }

    return { url: session.url };
  }

  async createPortalSession(orgId: string | undefined, actorId: string): Promise<{ url: string }> {
    const verifiedOrgId = await this.assertOrgBillingAccess(orgId, actorId, BILLING_MANAGE_ROLES);
    const org = await this.prisma.organization.findUniqueOrThrow({ where: { id: verifiedOrgId } });

    if (!org.stripeCustomerId) {
      throw new BadRequestException('No billing account found. Start a subscription first.');
    }

    const session = await this.stripe.billingPortal.sessions.create({
      customer: org.stripeCustomerId,
      return_url: `${this.config.getOrThrow('FRONTEND_URL')}/settings/billing`,
    });

    return { url: session.url };
  }

  async getSubscriptionStatus(orgId: string | undefined, actorId: string) {
    const verifiedOrgId = await this.assertOrgBillingAccess(orgId, actorId);
    const org = await this.prisma.organization.findUniqueOrThrow({
      where: { id: verifiedOrgId },
      select: {
        plan: true,
        stripeSubscriptionId: true,
        stripeCurrentPeriodEnd: true,
      },
    });

    return {
      plan: org.plan,
      subscriptionId: org.stripeSubscriptionId,
      currentPeriodEnd: org.stripeCurrentPeriodEnd,
      isActive: org.plan !== Plan.FREE,
    };
  }

  async handleStripeWebhook(rawBody: Buffer, signature: string) {
    let event: Stripe.Event;
    try {
      event = this.stripe.webhooks.constructEvent(
        rawBody,
        signature,
        this.config.getOrThrow('STRIPE_WEBHOOK_SECRET'),
      );
    } catch (err) {
      this.logger.warn(`Stripe webhook signature verification failed: ${String(err)}`);
      throw new BadRequestException('Invalid Stripe signature');
    }

    const eventCreated = new Date(event.created * 1000);

    try {
      const outcome = await this.prisma.$transaction(
        async (tx) => {
          // Claim the event id first. The primary key on StripeEvent.id is the dedupe
          // guard: ON CONFLICT DO NOTHING makes a duplicate claim a no-op instead of an
          // aborted transaction, and a concurrent delivery of the same event waits on the
          // pending insert, then finds the row once the first transaction commits.
          const { count } = await tx.stripeEvent.createMany({
            data: [{ id: event.id, type: event.type }],
            skipDuplicates: true,
          });

          if (count === 0) return 'duplicate' as const;

          const result = await this.applyStripeEvent(event, tx, eventCreated);

          // Nothing to dedupe against yet: roll the claim back so a retry can process it.
          if (result === 'unmatched') throw new UnmatchedStripeEventError(event.id);

          return result;
        },
        { timeout: STRIPE_WEBHOOK_TRANSACTION_TIMEOUT_MS },
      );

      if (outcome === 'duplicate') {
        this.logger.debug(`Stripe event ${event.id} already processed - skipping`);
      }

      return { received: true };
    } catch (err: unknown) {
      if (err instanceof UnmatchedStripeEventError) {
        this.logger.warn(
          `Stripe event ${event.id} (${event.type}) matched no organization - left unclaimed`,
        );
        return { received: true };
      }

      this.logger.error(
        `Failed to process Stripe event ${event.id} (${event.type})`,
        err instanceof Error ? err : undefined,
      );
      // Re-throw so Stripe sees a 500 and retries. The transaction rolled back, so no claim
      // survives and the retry is free to process the event again.
      throw err;
    }
  }

  private async applyStripeEvent(
    event: Stripe.Event,
    tx: Prisma.TransactionClient,
    eventCreated: Date,
  ): Promise<StripeWebhookOutcome> {
    switch (event.type) {
      case 'checkout.session.completed':
        return this.handleCheckoutCompleted(event.data.object, tx, eventCreated);
      case 'customer.subscription.updated':
        return this.handleSubscriptionUpdated(event.data.object, tx, eventCreated);
      case 'customer.subscription.deleted':
        return this.handleSubscriptionDeleted(event.data.object, tx, eventCreated);
      case 'invoice.payment_failed':
        return this.handlePaymentFailed(event.data.object, tx);
      case 'invoice.paid':
        return this.handleInvoicePaid(event.data.object, tx, eventCreated);
      default:
        // Log unhandled events so you know what Stripe is sending
        this.logger.debug(`Unhandled Stripe event type: ${event.type}`);
        return 'applied';
    }
  }

  /**
   * Applies billing state only when the event is not older than the state already applied
   * to the organization. The comparison and the write are a single statement, so two
   * deliveries landing at the same time serialize on the row lock instead of racing.
   *
   * `lte` rather than `lt` on purpose: Stripe timestamps have second resolution, and two
   * distinct events created in the same second (an update and a delete, for example) must
   * both be able to apply, in arrival order.
   */
  private async applyOrganizationBillingState(
    tx: Prisma.TransactionClient,
    orgId: string,
    eventCreated: Date,
    data: Prisma.OrganizationUpdateManyMutationInput,
  ): Promise<StripeWebhookOutcome> {
    const { count } = await tx.organization.updateMany({
      where: {
        id: orgId,
        OR: [{ stripeLastEventCreated: null }, { stripeLastEventCreated: { lte: eventCreated } }],
      },
      data: { ...data, stripeLastEventCreated: eventCreated },
    });

    if (count > 0) return 'applied';

    const org = await tx.organization.findUnique({ where: { id: orgId }, select: { id: true } });
    if (!org) return 'unmatched';

    this.logger.debug(
      `Skipped older Stripe event for org ${orgId} (created ${eventCreated.toISOString()})`,
    );
    return 'stale';
  }

  private async handleCheckoutCompleted(
    session: Stripe.Checkout.Session,
    tx: Prisma.TransactionClient,
    eventCreated: Date,
  ): Promise<StripeWebhookOutcome> {
    // checkout.session.completed fires when payment is confirmed
    // The subscription is not yet active at this point so we wait for
    // customer.subscription.updated with status: 'active' instead.
    // This handler just stores the subscription ID for future lookups
    const orgId = session.metadata?.orgId;
    if (!session.subscription || !orgId) return 'unmatched';

    const subscriptionId =
      typeof session.subscription === 'string' ? session.subscription : session.subscription.id;

    const outcome = await this.applyOrganizationBillingState(tx, orgId, eventCreated, {
      stripeSubscriptionId: subscriptionId,
    });

    if (outcome === 'applied') this.logger.log(`Checkout completed for org ${orgId}`);

    return outcome;
  }

  private async handleSubscriptionUpdated(
    subscription: Stripe.Subscription,
    tx: Prisma.TransactionClient,
    eventCreated: Date,
  ): Promise<StripeWebhookOutcome> {
    const orgId = subscription.metadata?.orgId;
    if (!orgId) {
      this.logger.warn(`subscription.updated missing orgId metadata: ${subscription.id}`);
      return 'unmatched';
    }

    const priceId = subscription.items.data[0]?.price.id;
    const plan = (priceId ? this.planMap[priceId] : undefined) ?? Plan.FREE;
    const isActive = subscription.status === 'active' || subscription.status === 'trialing';
    const appliedPlan = isActive ? plan : Plan.FREE;

    const outcome = await this.applyOrganizationBillingState(tx, orgId, eventCreated, {
      plan: appliedPlan,
      stripeSubscriptionId: subscription.id,
      stripeCurrentPeriodEnd: new Date(subscription.items.data[0].current_period_end * 1000),
    });

    if (outcome !== 'applied') return outcome;

    this.activity.log({
      action: 'org.subscription.updated',
      entityType: 'Organization',
      entityId: orgId,
      actorId: 'system',
      orgId,
      metadata: { plan: appliedPlan, status: subscription.status },
    });

    this.logger.log(`Subscription updated for org ${orgId}: plan=${appliedPlan}`);
    return 'applied';
  }

  private async handleSubscriptionDeleted(
    subscription: Stripe.Subscription,
    tx: Prisma.TransactionClient,
    eventCreated: Date,
  ): Promise<StripeWebhookOutcome> {
    const orgId = subscription.metadata?.orgId;
    if (!orgId) return 'unmatched';

    const outcome = await this.applyOrganizationBillingState(tx, orgId, eventCreated, {
      plan: Plan.FREE,
      stripeSubscriptionId: null,
      stripeCurrentPeriodEnd: null,
    });

    if (outcome !== 'applied') return outcome;

    this.activity.log({
      action: 'org.subscription.cancelled',
      entityType: 'Organization',
      entityId: orgId,
      actorId: 'system',
      orgId,
    });

    this.logger.log(`Subscription cancelled for org ${orgId} — downgraded to FREE`);
    return 'applied';
  }

  private async handlePaymentFailed(
    invoice: Stripe.Invoice,
    tx: Prisma.TransactionClient,
  ): Promise<StripeWebhookOutcome> {
    // invoice.payment_failed fires before Stripe cancels the subscription
    // Log it; Stripe will retry and eventually fire subscription.deleted
    const customerId =
      typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;

    if (!customerId) return 'unmatched';

    const org = await tx.organization.findFirst({
      where: { stripeCustomerId: customerId },
      select: { id: true },
    });

    if (!org) return 'unmatched';

    // Log-only event: it changes no billing state, so it neither reads nor advances the
    // applied-event watermark.
    this.activity.log({
      action: 'org.payment.failed',
      entityType: 'Organization',
      entityId: org.id,
      actorId: 'system',
      orgId: org.id,
      metadata: { attemptCount: invoice.attempt_count },
    });

    this.logger.warn(`Payment failed for org ${org.id}, attempt ${invoice.attempt_count}`);
    // TODO: enqueue a payment-failed notification email to the org owner
    return 'applied';
  }

  private async handleInvoicePaid(
    invoice: Stripe.Invoice,
    tx: Prisma.TransactionClient,
    eventCreated: Date,
  ): Promise<StripeWebhookOutcome> {
    const subDetails = invoice.parent?.subscription_details;
    const subscriptionId =
      typeof subDetails?.subscription === 'string'
        ? subDetails.subscription
        : subDetails?.subscription?.id;

    if (!subscriptionId) return 'unmatched';

    const subscription = await this.stripe.subscriptions.retrieve(subscriptionId);
    const orgId = subscription.metadata?.orgId;
    if (!orgId) return 'unmatched';

    return this.applyOrganizationBillingState(tx, orgId, eventCreated, {
      stripeCurrentPeriodEnd: new Date(subscription.items.data[0].current_period_end * 1000),
    });
  }

  private async getOrCreateCustomer(
    orgId: string,
    org: { name: string; stripeCustomerId: string | null },
  ): Promise<string> {
    if (org.stripeCustomerId) return org.stripeCustomerId;

    const lockKey = `stripe:customer:${orgId}`;
    const locked = await this.redis.acquireLock(lockKey, 15);
    if (!locked) throw new InternalServerErrorException('Could not acquire customer creation lock');

    try {
      // Re-read inside lock — another request may have created it while we waited
      const fresh = await this.prisma.organization.findUniqueOrThrow({
        where: { id: orgId },
        select: { stripeCustomerId: true },
      });
      if (fresh.stripeCustomerId) return fresh.stripeCustomerId;

      const customer = await this.stripe.customers.create({ name: org.name, metadata: { orgId } });
      await this.prisma.organization.update({
        where: { id: orgId },
        data: { stripeCustomerId: customer.id },
      });
      return customer.id;
    } finally {
      await this.redis.releaseLock(lockKey, locked);
    }
  }

  private async assertOrgBillingAccess(
    orgId: string | undefined,
    actorId: string,
    requiredRoles?: readonly OrgRole[],
  ): Promise<string> {
    if (!orgId) {
      throw new ForbiddenException('Organization context is required');
    }

    const membership = await this.prisma.orgMember.findUnique({
      where: { userId_orgId: { userId: actorId, orgId } },
      select: {
        role: true,
        org: { select: { deletedAt: true } },
        user: { select: { deletedAt: true, bannedAt: true } },
      },
    });

    if (
      !membership ||
      membership.org.deletedAt ||
      membership.user.deletedAt ||
      membership.user.bannedAt
    ) {
      throw new ForbiddenException('You are not a member of this organization');
    }

    if (requiredRoles && !requiredRoles.includes(membership.role)) {
      throw new ForbiddenException('You do not have permission to manage billing');
    }

    return orgId;
  }
}
