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
import { BILLING_MANAGE_ROLES, STRIPE_CLIENT } from './constants';

/**
 * The billing state an organization ends up with once one event has been applied.
 *
 * Every field is written together on purpose. Organization.stripeLastEventCreated is a
 * single watermark shared by every webhook handler, so a handler that advances it while
 * writing one field makes every older event of any type look stale, and the fields that
 * older event carried are then never written at all.
 */
interface SubscriptionState {
  plan: Plan;
  stripeSubscriptionId: string | null;
  stripeCurrentPeriodEnd: Date | null;
}

/**
 * The part of that state an event may write when it is not authoritative for status.
 *
 * Only the subscription id: plan and period end keep whatever the authoritative event put
 * there, so a checkout that lands before activation cannot downgrade a paying organization.
 */
interface PartialSubscriptionState {
  stripeSubscriptionId: string | null;
}

/**
 * A write to one organization's billing columns, and whether it may move the watermark.
 *
 * `complete` writes plan, stripeSubscriptionId and stripeCurrentPeriodEnd together and
 * advances Organization.stripeLastEventCreated. `partial` writes a subset and leaves the
 * watermark exactly where it was, so an event carrying only part of the state cannot make
 * an older event carrying the rest look stale.
 */
type SubscriptionWrite =
  | { completeness: 'complete'; state: SubscriptionState }
  | { completeness: 'partial'; state: PartialSubscriptionState };

/** Outcome of writing state to one organization. */
type StripeWebhookOutcome = 'applied' | 'stale' | 'unmatched';

/** Outcome of the transaction that claims the event and writes state. */
type StripeWebhookCommit = 'applied' | 'stale' | 'duplicate';

/**
 * An event that names an organization but does not match a row in this database.
 *
 * Thrown, not swallowed: the webhook answers 500 so Stripe retries, and the transaction
 * that claimed the event rolls the claim back so nothing is marked as processed.
 */
class UnmatchedStripeEventError extends Error {
  constructor(eventId: string, detail: string) {
    super(`Stripe event ${eventId} matched no organization: ${detail}`);
    this.name = 'UnmatchedStripeEventError';
  }
}

/**
 * What an event means before anything is written.
 *
 * Resolution is separate from writing because it is where the Stripe API calls live, and
 * no Stripe call may happen inside the webhook transaction.
 */
type ResolvedStripeEvent =
  | { kind: 'ignored'; reason: string }
  | { kind: 'unmatched'; reason: string }
  | { kind: 'log'; orgId: string; onApplied: () => void }
  | { kind: 'apply'; orgId: string; write: SubscriptionWrite; onApplied: () => void };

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

  /**
   * Applies one Stripe event exactly once.
   *
   * Two rules shape the order of the work:
   *
   * 1. Every call to Stripe happens before the transaction opens. A retrieve can take
   *    seconds, and holding a pool connection for it is what the transaction timeout used
   *    to cover; with the calls moved out, the transaction only does local database work.
   * 2. The claim and the state write commit together, so a failed handler leaves no claim
   *    behind and a retry is free to apply the event.
   */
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
      const resolved = await this.resolveStripeEvent(event);

      if (resolved.kind === 'ignored') {
        // The only events answered with 200 without touching the database: this service
        // has no handler for the type and never will for this delivery.
        this.logger.debug(`Ignored Stripe event ${event.id} (${event.type}): ${resolved.reason}`);
        return { received: true };
      }

      if (resolved.kind === 'unmatched') {
        throw new UnmatchedStripeEventError(event.id, resolved.reason);
      }

      const outcome = await this.prisma.$transaction(async (tx): Promise<StripeWebhookCommit> => {
        // Claim the event id first. The primary key on StripeEvent.id is the dedupe
        // guard: ON CONFLICT DO NOTHING makes a duplicate claim a no-op instead of an
        // aborted transaction, and a concurrent delivery of the same event waits on the
        // pending insert, then finds the row once the first transaction commits.
        const { count } = await tx.stripeEvent.createMany({
          data: [{ id: event.id, type: event.type }],
          skipDuplicates: true,
        });

        if (count === 0) return 'duplicate';

        // Log-only events carry no billing state, so they neither read nor advance the
        // applied-event watermark.
        if (resolved.kind === 'log') return 'applied';

        const result = await this.applySubscriptionState(
          tx,
          resolved.orgId,
          eventCreated,
          resolved.write,
        );

        // The organization the event points at is not in the database. Throwing rolls the
        // claim back, so the event stays unprocessed and a later delivery can apply it.
        if (result === 'unmatched') {
          throw new UnmatchedStripeEventError(event.id, `no organization ${resolved.orgId}`);
        }

        return result;
      });

      if (outcome === 'duplicate') {
        this.logger.debug(`Stripe event ${event.id} already processed - skipping`);
        return { received: true };
      }

      // Side effects run after the commit, so a rolled-back transaction can never leave an
      // activity entry behind that describes a write that did not happen.
      if (outcome === 'applied') resolved.onApplied();

      return { received: true };
    } catch (err: unknown) {
      if (err instanceof UnmatchedStripeEventError) {
        // Deliberately retryable. A 200 here means Stripe stops retrying and the event is
        // gone for good, which is how a subscription change used to be lost when its
        // organization was not visible yet.
        //
        // The tradeoff: an event that will never match, such as a customer from another
        // Stripe account or a subscription without orgId metadata, is retried for Stripe's
        // retry window (about three days) before Stripe gives up on it. Bounded noise in
        // exchange for never dropping a real state change.
        this.logger.warn(
          `Stripe event ${event.id} (${event.type}) matched no organization - answering 500 so Stripe retries: ${err.message}`,
        );
        throw err;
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

  /**
   * Turns an event into the state it implies, calling Stripe where the payload does not
   * carry enough to build that state. Never writes.
   */
  private async resolveStripeEvent(event: Stripe.Event): Promise<ResolvedStripeEvent> {
    switch (event.type) {
      case 'checkout.session.completed':
        return this.resolveCheckoutCompleted(event.data.object);
      case 'customer.subscription.updated':
        return this.resolveSubscriptionUpdated(event.data.object);
      case 'customer.subscription.deleted':
        return this.resolveSubscriptionDeleted(event.data.object);
      case 'invoice.paid':
        return this.resolveInvoicePaid(event.data.object);
      case 'invoice.payment_failed':
        return this.resolvePaymentFailed(event.data.object);
      default:
        // Log unhandled events so you know what Stripe is sending
        return { kind: 'ignored', reason: `no handler for ${event.type}` };
    }
  }

  /**
   * The complete state a subscription implies, read from the subscription itself.
   *
   * checkout.session.completed, customer.subscription.updated and invoice.paid all end up
   * here, so the three cannot disagree about what an organization's billing state is.
   */
  private subscriptionState(subscription: Stripe.Subscription): SubscriptionState {
    const item = subscription.items.data[0];
    const priceId = item?.price.id;
    const plan = (priceId ? this.planMap[priceId] : undefined) ?? Plan.FREE;
    const isActive = this.isActiveStatus(subscription.status);

    return {
      plan: isActive ? plan : Plan.FREE,
      stripeSubscriptionId: subscription.id,
      stripeCurrentPeriodEnd: item ? new Date(item.current_period_end * 1000) : null,
    };
  }

  /**
   * Whether Stripe reports the subscription as paying for its plan.
   *
   * `trialing` counts as active: a trial already has the plan and the period end the
   * organization should see, and the plan mapper has always treated it that way.
   */
  private isActiveStatus(status: Stripe.Subscription.Status): boolean {
    return status === 'active' || status === 'trialing';
  }

  /**
   * The write for an event that is not authoritative for status: checkout.session.completed
   * and invoice.paid.
   *
   * Both can arrive before the subscription has settled. A checkout lands while the
   * subscription is still `incomplete`, and the same subscription can be `past_due`,
   * `unpaid`, `paused` or `incomplete_expired` on the way. Resolving one of those to FREE
   * and writing it with the watermark dropped a paying organization to FREE until the
   * activation event landed, and the older subscription.updated that would have restored the
   * plan was then suppressed as stale.
   *
   * So the plan is written only once the subscription is actually active. Until then the
   * event records the subscription id and leaves plan, period end and the watermark alone;
   * the activation event still owns the plan.
   */
  private nonAuthoritativeWrite(subscription: Stripe.Subscription): SubscriptionWrite {
    if (this.isActiveStatus(subscription.status)) {
      return { completeness: 'complete', state: this.subscriptionState(subscription) };
    }

    return { completeness: 'partial', state: { stripeSubscriptionId: subscription.id } };
  }

  private async resolveCheckoutCompleted(
    session: Stripe.Checkout.Session,
  ): Promise<ResolvedStripeEvent> {
    const orgId = session.metadata?.orgId;
    const subscriptionId =
      typeof session.subscription === 'string' ? session.subscription : session.subscription?.id;

    if (!orgId || !subscriptionId) {
      return {
        kind: 'unmatched',
        reason: `checkout session ${session.id} has no organization or subscription`,
      };
    }

    // The session does not carry the plan or the period end, so read the subscription from
    // Stripe. What to write depends on where that subscription is: an active one gets the
    // same complete state subscription.updated would write, and one that has not settled yet
    // only records its id.
    //
    // Writing the id alone used to advance the watermark while leaving plan and period end
    // untouched, and an older subscription.updated carrying the plan was then skipped as
    // stale. Writing the FREE that an inactive subscription resolves to would be the same
    // mistake in the other direction: a paying organization drops to FREE until activation.
    const subscription = await this.stripe.subscriptions.retrieve(subscriptionId);

    return {
      kind: 'apply',
      orgId,
      write: this.nonAuthoritativeWrite(subscription),
      onApplied: () => this.logger.log(`Checkout completed for org ${orgId}`),
    };
  }

  private resolveSubscriptionUpdated(subscription: Stripe.Subscription): ResolvedStripeEvent {
    const orgId = subscription.metadata?.orgId;
    if (!orgId) {
      return {
        kind: 'unmatched',
        reason: `subscription ${subscription.id} has no orgId metadata`,
      };
    }

    const state = this.subscriptionState(subscription);

    return {
      kind: 'apply',
      orgId,
      // Authoritative for status, so it always writes the whole state and advances the
      // watermark, including when the status resolves to FREE.
      write: { completeness: 'complete', state },
      onApplied: () => {
        this.activity.log({
          action: 'org.subscription.updated',
          entityType: 'Organization',
          entityId: orgId,
          actorId: 'system',
          orgId,
          metadata: { plan: state.plan, status: subscription.status },
        });

        this.logger.log(`Subscription updated for org ${orgId}: plan=${state.plan}`);
      },
    };
  }

  private resolveSubscriptionDeleted(subscription: Stripe.Subscription): ResolvedStripeEvent {
    const orgId = subscription.metadata?.orgId;
    if (!orgId) {
      return {
        kind: 'unmatched',
        reason: `subscription ${subscription.id} has no orgId metadata`,
      };
    }

    return {
      kind: 'apply',
      orgId,
      // A cancellation is authoritative for status: complete write, watermark advanced.
      write: {
        completeness: 'complete',
        state: { plan: Plan.FREE, stripeSubscriptionId: null, stripeCurrentPeriodEnd: null },
      },
      onApplied: () => {
        this.activity.log({
          action: 'org.subscription.cancelled',
          entityType: 'Organization',
          entityId: orgId,
          actorId: 'system',
          orgId,
        });

        this.logger.log(`Subscription cancelled for org ${orgId}, downgraded to FREE`);
      },
    };
  }

  private async resolveInvoicePaid(invoice: Stripe.Invoice): Promise<ResolvedStripeEvent> {
    const subDetails = invoice.parent?.subscription_details;
    const subscriptionId =
      typeof subDetails?.subscription === 'string'
        ? subDetails.subscription
        : subDetails?.subscription?.id;

    if (!subscriptionId) {
      return { kind: 'unmatched', reason: `invoice ${invoice.id} has no subscription` };
    }

    // A live read is at least as new as any event already queued for this subscription, so
    // an active subscription's plan and period end are the ones to store, and advancing the
    // watermark is safe: the older subscription.updated it then outranks carries nothing
    // this read did not already see. A subscription that is not active yet contributes only
    // its id, leaving the plan to the activation event.
    const subscription = await this.stripe.subscriptions.retrieve(subscriptionId);
    const orgId = subscription.metadata?.orgId;

    if (!orgId) {
      return {
        kind: 'unmatched',
        reason: `subscription ${subscriptionId} has no orgId metadata`,
      };
    }

    return {
      kind: 'apply',
      orgId,
      write: this.nonAuthoritativeWrite(subscription),
      onApplied: () => this.logger.log(`Invoice paid for org ${orgId}`),
    };
  }

  private async resolvePaymentFailed(invoice: Stripe.Invoice): Promise<ResolvedStripeEvent> {
    // invoice.payment_failed fires before Stripe cancels the subscription
    // Log it; Stripe will retry and eventually fire subscription.deleted
    const customerId =
      typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;

    if (!customerId) {
      return { kind: 'unmatched', reason: `invoice ${invoice.id} has no customer` };
    }

    const org = await this.prisma.organization.findFirst({
      where: { stripeCustomerId: customerId },
      select: { id: true },
    });

    if (!org) {
      return { kind: 'unmatched', reason: `no organization for customer ${customerId}` };
    }

    return {
      kind: 'log',
      orgId: org.id,
      onApplied: () => {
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
      },
    };
  }

  /**
   * Writes billing state for one organization, but only when the incoming event is not older
   * than the state already stored. The comparison and the write are a single statement, so
   * two deliveries landing at the same time serialize on the row lock instead of racing.
   *
   * A complete write stores every field together and advances the watermark. A partial write
   * stores a subset and leaves the watermark where it was: advancing it for a subset would
   * make an older event of another type look stale, and the plan or period end that event
   * carried would be dropped permanently.
   *
   * The ordering guard still applies to a partial write, so an old event cannot overwrite the
   * subscription id a newer event stored.
   *
   * `lte` rather than `lt` on purpose: Stripe timestamps have second resolution, and two
   * distinct events created in the same second (an update and a delete, for example) must
   * both be able to apply, in arrival order.
   */
  private async applySubscriptionState(
    tx: Prisma.TransactionClient,
    orgId: string,
    eventCreated: Date,
    write: SubscriptionWrite,
  ): Promise<StripeWebhookOutcome> {
    const { count } = await tx.organization.updateMany({
      where: {
        id: orgId,
        OR: [{ stripeLastEventCreated: null }, { stripeLastEventCreated: { lte: eventCreated } }],
      },
      data:
        write.completeness === 'complete'
          ? { ...write.state, stripeLastEventCreated: eventCreated }
          : write.state,
    });

    if (count > 0) return 'applied';

    const org = await tx.organization.findUnique({ where: { id: orgId }, select: { id: true } });
    if (!org) return 'unmatched';

    this.logger.debug(
      `Skipped older Stripe event for org ${orgId} (created ${eventCreated.toISOString()})`,
    );
    return 'stale';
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
      // Re-read inside lock - another request may have created it while we waited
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
