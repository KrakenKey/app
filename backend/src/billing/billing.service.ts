import {
  Injectable,
  Logger,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, IsNull, Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue, UnrecoverableError } from 'bullmq';
import Stripe from 'stripe';
import { Subscription } from './entities/subscription.entity';
import { User } from '../users/entities/user.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { TlsCrt } from '../certs/tls/entities/tls-crt.entity';
import {
  emailConnectorAccessLoss,
  findConnectorAccessLoss,
} from '../connectors/connector-access-loss';
import { removeSharedProbeAssignments } from '../endpoints/shared-probe-assignments';
import { assertQueueAvailable } from '../common/redis/fail-fast-queue';
import { moveDomainsToOwner } from './dissolution/move-domains';
import type { OrgDissolutionJobPayload } from './processors/org-dissolution.processor';
import { EmailService } from '../notifications/email.service';
import {
  LEGACY_PLAN_ALIASES,
  PLAN_ORDER,
  normalizePlan,
  planLabel,
  type BillingInterval,
  type ScheduledPlanChange,
  type SubscriptionPlan,
} from '@krakenkey/shared';
import {
  effectivePlan,
  entitledSubscriptionSql,
  entitlementSqlParams,
  graceEndsAt,
} from './entitlement';
import { createStripeClient } from './stripe-client';
import { StripePriceMap, type PlanPrice } from './stripe-prices';
import {
  AWAITING_AWS_MESSAGE,
  BILLED_BY_AWS_MESSAGE,
  BILLED_BY_MICROSOFT_MESSAGE,
  LIVE_STRIPE_STATUSES,
  ORG_ELIGIBLE_PLANS,
  hasLiveAwsMarketplaceSubscription,
  hasLiveMarketplaceSubscription,
  hasLiveStripeSubscription,
  isActivatingMarketplacePurchase,
  isAwaitingAwsEntitlement,
  isMarketplaceSource,
  liveMarketplaceBiller,
} from './subscription-source';

/** An upgrade worked out against the subscription's current Stripe item. */
interface UpgradeChange {
  sub: Subscription;
  item: Stripe.SubscriptionItem;
  newPriceId: string;
  targetInterval: BillingInterval;
  /** Monthly to yearly or back: Stripe starts a new period. */
  intervalChanges: boolean;
  /**
   * The subscription schedule holding a change for the end of the period
   * (a downgrade or a yearly-to-monthly switch made in the portal), or null.
   */
  scheduleId: string | null;
  /** Clears a pending cancellation; empty when none is pending. */
  resume: ResumeParams;
}

type ResumeParams = Pick<
  Stripe.SubscriptionUpdateParams,
  'cancel_at' | 'cancel_at_period_end'
>;

/** True when the subscription is set to end, at the period end or on a date. */
function isCancellationPending(stripeSub: Stripe.Subscription): boolean {
  return stripeSub.cancel_at_period_end || stripeSub.cancel_at !== null;
}

/**
 * Update parameters that clear a pending cancellation. Depending on the
 * subscription's billing mode, the billing portal sets cancel_at_period_end
 * (Stripe then fills in cancel_at itself) or only cancel_at. Clear the one
 * that was set; the two can't be sent together.
 */
function resumeParams(stripeSub: Stripe.Subscription): ResumeParams {
  if (stripeSub.cancel_at_period_end) return { cancel_at_period_end: false };
  if (stripeSub.cancel_at) return { cancel_at: '' };
  return {};
}

/**
 * Stripe proration settings for an upgrade: always invoice the prorated
 * amount now, and start a new period when the interval changes.
 */
function upgradeProration(
  change: UpgradeChange,
): Pick<
  Stripe.SubscriptionUpdateParams,
  'proration_behavior' | 'billing_cycle_anchor'
> {
  if (!change.intervalChanges) return { proration_behavior: 'always_invoice' };
  return {
    proration_behavior: 'always_invoice',
    // A string in the API version we use (STRIPE_API_VERSION). The types
    // describe 2026-09-30 and later, where it is an object: { type: 'now' }.
    billing_cycle_anchor:
      'now' as unknown as Stripe.SubscriptionUpdateParams.BillingCycleAnchor,
  };
}

/**
 * The proration time the preview returned, when it is recent and not in the
 * future; otherwise undefined, and Stripe prorates from now.
 */
function validProrationDate(date: number | undefined): number | undefined {
  if (!date || !Number.isInteger(date)) return undefined;
  const now = Math.floor(Date.now() / 1000);
  return date <= now && now - date <= 60 * 60 ? date : undefined;
}

/**
 * True when the payment needs the customer (3D Secure or another bank
 * confirmation), which error_if_incomplete reports as a failed update.
 */
function needsCustomerAction(err: unknown): boolean {
  const e = err as { code?: string; decline_code?: string } | null;
  return (
    e?.code === 'subscription_payment_intent_requires_action' ||
    e?.code === 'authentication_required' ||
    e?.decline_code === 'authentication_required'
  );
}

/** One billing interval after `from`. */
function addInterval(from: Date, interval: BillingInterval): Date {
  const d = new Date(from);
  if (interval === 'year') d.setUTCFullYear(d.getUTCFullYear() + 1);
  else d.setUTCMonth(d.getUTCMonth() + 1);
  return d;
}

/** What applying a completed checkout to its owner's row came to. */
type CheckoutResult =
  | { outcome: 'saved' }
  | { outcome: 'already-applied' }
  /** The row tracks another Stripe subscription that was live when saved. */
  | { outcome: 'tracks-other'; subscriptionId: string }
  /** Something else bills the owner; the checkout is a duplicate. */
  | { outcome: 'keep-other'; subscriptionId: string };

const ENDED_STRIPE_STATUSES = new Set(['canceled', 'incomplete_expired']);

/**
 * How long GET /billing/subscription waits for Stripe when it looks up a
 * scheduled plan change, so a slow Stripe doesn't hold up the billing page.
 */
const SCHEDULE_LOOKUP_TIMEOUT_MS = 5000;

/**
 * The Stripe subscription an invoice belongs to, or null for one-off
 * invoices. Newer API versions nest it under parent.subscription_details;
 * older webhook payloads have it at the top level.
 */
function invoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const ref =
    invoice.parent?.subscription_details?.subscription ??
    (invoice as unknown as { subscription?: string | { id: string } | null })
      .subscription;
  if (!ref) return null;
  return typeof ref === 'string' ? ref : ref.id;
}

/**
 * Window for the checkout idempotency key. Repeat requests for the same
 * owner and plan inside one window get the same Stripe session back.
 */
const CHECKOUT_IDEMPOTENCY_WINDOW_MS = 60_000;

/**
 * How long creating or joining an organization waits for each Stripe request
 * that closes the user's open checkouts.
 */
const CHECKOUT_EXPIRY_TIMEOUT_MS = 5000;

/** Narrows an unknown error to a Stripe SDK error of the given type. */
function isStripeError(
  err: unknown,
  type: string,
): err is { type: string; code?: string; param?: string } {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { type?: unknown }).type === type
  );
}

/**
 * True when someone still bills for the subscription: a Stripe subscription
 * that has not ended, or a live Microsoft or AWS Marketplace subscription.
 */
function isBillingLive(sub: Subscription): boolean {
  if (sub.source === 'marketplace') return hasLiveMarketplaceSubscription(sub);
  if (sub.source === 'aws_marketplace') {
    return hasLiveAwsMarketplaceSubscription(sub);
  }
  return !!sub.stripeSubscriptionId && !ENDED_STRIPE_STATUSES.has(sub.status);
}

/**
 * The 409 for a Stripe portal, upgrade or plan change on a subscription a
 * marketplace bills, or null when Stripe bills it (or nothing does).
 */
function marketplaceBilledError(
  sub: Subscription | null,
  action: 'manage' | 'change',
): ConflictException | null {
  switch (liveMarketplaceBiller(sub)) {
    case 'microsoft':
      return new ConflictException(
        action === 'manage'
          ? 'Your subscription is billed through Microsoft. Manage it in the Azure portal.'
          : 'Your subscription is billed through Microsoft. Change your plan in the Azure portal.',
      );
    case 'aws':
      return new ConflictException(
        action === 'manage'
          ? 'Your subscription is billed through AWS Marketplace. Manage it in the AWS Marketplace console.'
          : 'Your subscription is billed through AWS Marketplace. Change your plan in the AWS Marketplace console.',
      );
    default:
      return null;
  }
}

@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);
  private readonly stripe: Stripe;
  /** The last webhook handler started for each Stripe subscription. */
  private readonly webhookQueue = new Map<string, Promise<void>>();
  private readonly prices: StripePriceMap;
  private readonly webhookSecret: string;

  constructor(
    @InjectRepository(Subscription)
    private readonly subscriptionRepository: Repository<Subscription>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(Organization)
    private readonly orgRepository: Repository<Organization>,
    @InjectQueue('orgDissolution')
    private readonly dissolutionQueue: Queue<OrgDissolutionJobPayload>,
    private readonly configService: ConfigService,
    private readonly emailService: EmailService,
  ) {
    // Stripe's constructor throws on an empty key, which would prevent the
    // whole app from booting (certs, auth, everything) just because billing
    // is unconfigured. Local dev runs without Stripe, so fall back to a
    // placeholder and warn — billing calls will fail, nothing else will.
    // Same convention as the KK_HMAC_SECRET handling in AuthService.
    const stripeKey = this.configService.get<string>(
      'KK_STRIPE_SECRET_KEY',
      '',
    );
    if (!stripeKey) {
      this.logger.warn(
        'KK_STRIPE_SECRET_KEY is not set — billing operations will fail until it is configured',
      );
    }
    this.stripe = createStripeClient(
      stripeKey || 'sk_placeholder_billing_disabled',
    );

    this.webhookSecret = this.configService.get<string>(
      'KK_STRIPE_WEBHOOK_SECRET',
      '',
    );

    // Stripe prices by plan and interval (see stripe-prices.ts)
    this.prices = new StripePriceMap((name) =>
      this.configService.get<string>(name),
    );
    const missing = this.prices.missing();
    if (missing.length > 0) {
      this.logger.warn(
        `Stripe prices not set, so these plans and intervals can't be bought: ${missing.join(', ')}`,
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Tier Resolution (org-aware)
  // ---------------------------------------------------------------------------

  /**
   * The plan whose limits apply to the user: their org's plan or their own.
   * A past_due subscription keeps its plan during the grace period (see
   * entitlement.ts); anything else that isn't active counts as Free.
   */
  async resolveUserTier(userId: string): Promise<SubscriptionPlan> {
    return effectivePlan(await this.getSubscription(userId));
  }

  /**
   * resolveUserTier for many users in one query: the organization's plan
   * for an org member, otherwise the user's own. Users that don't exist are
   * left out of the map.
   */
  async resolveTiers(
    userIds: string[],
  ): Promise<Map<string, SubscriptionPlan>> {
    const ids = [...new Set(userIds)];
    const tiers = new Map<string, SubscriptionPlan>();
    if (ids.length === 0) return tiers;
    const rows = await this.userRepository
      .createQueryBuilder('u')
      .leftJoin(
        Subscription,
        's_personal',
        `s_personal."userId" = u.id AND ${entitledSubscriptionSql('s_personal')}`,
      )
      .leftJoin(
        Subscription,
        's_org',
        `u."organizationId" IS NOT NULL AND s_org."organizationId" = u."organizationId" AND ${entitledSubscriptionSql('s_org')}`,
      )
      .select('u.id', 'id')
      .addSelect(
        `CASE WHEN u."organizationId" IS NOT NULL THEN s_org.plan ELSE s_personal.plan END`,
        'plan',
      )
      .where('u.id IN (:...ids)', { ids })
      .setParameters(entitlementSqlParams())
      .getRawMany<{ id: string; plan: string | null }>();
    for (const row of rows) tiers.set(row.id, normalizePlan(row.plan));
    return tiers;
  }

  async getSubscription(userId: string): Promise<Subscription | null> {
    const user = await this.userRepository.findOne({
      where: { id: userId },
      select: { id: true, organizationId: true },
    });

    if (user?.organizationId) {
      return this.subscriptionRepository.findOne({
        where: { organizationId: user.organizationId },
      });
    }

    return this.subscriptionRepository.findOne({ where: { userId } });
  }

  /**
   * Returns all user IDs whose resources should be counted together for limits.
   * For org members, returns all member IDs; for solo users, returns [userId].
   */
  async getResourceCountUserIds(userId: string): Promise<string[]> {
    const user = await this.userRepository.findOne({
      where: { id: userId },
      select: { id: true, organizationId: true },
    });
    if (!user?.organizationId) return [userId];

    const members = await this.userRepository.find({
      where: { organizationId: user.organizationId },
      select: { id: true },
    });
    return members.map((m) => m.id);
  }

  // ---------------------------------------------------------------------------
  // Customer & Checkout
  // ---------------------------------------------------------------------------

  async getOrCreateCustomer(
    userId: string,
    email: string,
  ): Promise<Subscription> {
    // Check for existing sub (personal or org)
    const existing = await this.getSubscription(userId);
    if (existing?.stripeCustomerId) return existing;

    const customer = await this.stripe.customers.create({
      email,
      metadata: { userId },
    });

    // An account that so far only bought through Microsoft Marketplace has
    // a row but no Stripe customer. Write only that column: saving the whole
    // row could undo a Marketplace activation that changed it meanwhile.
    if (existing) {
      await this.subscriptionRepository.update(
        { id: existing.id, stripeCustomerId: IsNull() },
        {
          stripeCustomerId: customer.id,
          // Keep it: its age tells whether a Microsoft purchase is still
          // being activated (isActivatingMarketplacePurchase)
          updatedAt: () => '"updatedAt"',
        },
      );
      const latest = await this.subscriptionRepository.findOne({
        where: { id: existing.id },
      });
      const row = latest ?? existing;
      // Another request may have set a customer first; keep that one.
      row.stripeCustomerId ??= customer.id;
      return row;
    }

    const subscription = this.subscriptionRepository.create({
      userId,
      stripeCustomerId: customer.id,
      plan: 'free',
      status: 'active',
    });

    return this.subscriptionRepository.save(subscription);
  }

  async createCheckoutSession(
    userId: string,
    email: string,
    plan: string,
    interval: BillingInterval = 'month',
  ): Promise<string> {
    const priceId = this.prices.priceFor(plan, interval);
    if (!priceId) {
      throw new BadRequestException(
        interval === 'year' && this.prices.priceFor(plan, 'month')
          ? `Yearly billing for the ${planLabel(plan)} plan is not available yet`
          : `The ${planLabel(plan)} plan is not available for purchase`,
      );
    }

    // If user is in an org, only the owner can perform billing actions
    await this.assertBillingAccess(userId);

    const user = await this.userRepository.findOne({
      where: { id: userId },
      select: { id: true, organizationId: true },
    });

    // getSubscription resolves the org's subscription for org members, so
    // this covers both a personal plan and the org pool the owner pays for.
    const existing = await this.getSubscription(userId);
    if (hasLiveMarketplaceSubscription(existing)) {
      throw new ConflictException(BILLED_BY_MICROSOFT_MESSAGE);
    }
    if (hasLiveAwsMarketplaceSubscription(existing)) {
      throw new ConflictException(BILLED_BY_AWS_MESSAGE);
    }
    if (isActivatingMarketplacePurchase(existing)) {
      throw new ConflictException(
        'A Microsoft Marketplace purchase is being activated for this account. Wait a few minutes, then check the billing page.',
      );
    }
    if (isAwaitingAwsEntitlement(existing)) {
      throw new ConflictException(AWAITING_AWS_MESSAGE);
    }
    if (
      existing?.status === 'incomplete' &&
      hasLiveStripeSubscription(existing)
    ) {
      throw new ConflictException(
        'The payment for your subscription is still being processed. Your plan starts once it clears.',
      );
    }
    if (hasLiveStripeSubscription(existing)) {
      throw new ConflictException(
        'You already have a paid subscription. Upgrade your plan from the billing page or manage it in the billing portal instead of starting a new checkout.',
      );
    }

    const sub = await this.getOrCreateCustomer(userId, email);
    const appDomain = this.configService.get<string>('KK_APP_DOMAIN');

    const metadata: Record<string, string> = { plan, interval };
    if (user?.organizationId) {
      metadata.organizationId = user.organizationId;
    } else {
      metadata.userId = userId;
    }

    // Two quick clicks send the same key, so Stripe returns the first
    // session instead of opening a second one.
    const owner = user?.organizationId
      ? `org-${user.organizationId}`
      : `user-${userId}`;
    const bucket = Math.floor(Date.now() / CHECKOUT_IDEMPOTENCY_WINDOW_MS);
    const idempotencyKey = `checkout-${owner}-${plan}-${interval}-${bucket}`;

    let session: Stripe.Checkout.Session;
    try {
      session = await this.stripe.checkout.sessions.create(
        {
          customer: sub.stripeCustomerId!,
          mode: 'subscription',
          line_items: [{ price: priceId, quantity: 1 }],
          success_url: `https://${appDomain}/dashboard/billing?success=true`,
          cancel_url: `https://${appDomain}/dashboard/billing?canceled=true`,
          metadata,
        },
        { idempotencyKey },
      );
    } catch (err) {
      // Same key with different parameters, or the first request is still
      // in flight: both mean a checkout for this plan was just started.
      if (isStripeError(err, 'StripeIdempotencyError')) {
        throw new ConflictException(
          'A checkout for this plan was just started. Wait a moment and try again.',
        );
      }
      throw err;
    }

    if (!session.url) {
      throw new BadRequestException('Failed to create checkout session');
    }

    return session.url;
  }

  /**
   * Closes the personal checkouts a user still has open. Call it after they
   * created or joined an organization, which bills for them from then on.
   * Never throws: a checkout that stays open and is paid anyway is canceled
   * as a duplicate when it completes.
   */
  async expireOpenCheckouts(userId: string): Promise<void> {
    try {
      const user = await this.userRepository.findOne({
        where: { id: userId },
        select: { id: true, organizationId: true },
      });
      // Creating an organization moves the owner's row, and with it the
      // Stripe customer, to the organization
      const subs = await this.subscriptionRepository.find({
        where: [
          { userId },
          ...(user?.organizationId
            ? [{ organizationId: user.organizationId }]
            : []),
        ],
      });
      const options = {
        timeout: CHECKOUT_EXPIRY_TIMEOUT_MS,
        maxNetworkRetries: 0,
      };
      for (const { stripeCustomerId: customer } of subs) {
        if (!customer) continue;
        for await (const session of this.stripe.checkout.sessions.list(
          { customer, status: 'open' },
          options,
        )) {
          // Checkouts for the organization share the customer; leave them
          if (session.metadata?.userId !== userId) continue;
          await this.stripe.checkout.sessions.expire(session.id, {}, options);
          this.logger.log(
            `Expired open checkout: user=${userId} session=${session.id}`,
          );
        }
      }
    } catch (err) {
      this.logger.warn(
        `Could not expire open checkouts: user=${userId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async createPortalSession(
    userId: string,
    flow?: 'switch_interval',
  ): Promise<string> {
    await this.assertBillingAccess(userId);

    const sub = await this.getSubscription(userId);
    const billedElsewhere = marketplaceBilledError(sub, 'manage');
    if (billedElsewhere) throw billedElsewhere;
    if (!sub?.stripeCustomerId) {
      throw new NotFoundException('No subscription record found');
    }

    const appDomain = this.configService.get<string>('KK_APP_DOMAIN');
    const params: Stripe.BillingPortal.SessionCreateParams = {
      customer: sub.stripeCustomerId,
      return_url: `https://${appDomain}/dashboard/billing`,
    };
    // A portal configuration that lets customers switch between the plans'
    // monthly and yearly prices; Stripe's default one when unset.
    const configuration = this.configService.get<string>(
      'KK_STRIPE_PORTAL_CONFIGURATION_ID',
    );
    if (configuration) params.configuration = configuration;

    if (flow === 'switch_interval') {
      params.flow_data = await this.switchIntervalFlow(sub, appDomain);
    }

    const session = await this.stripe.billingPortal.sessions.create(params);
    return session.url;
  }

  /**
   * A portal flow that asks the customer to confirm moving their plan to the
   * other billing interval (monthly to yearly or back). Stripe shows the
   * prorated amount and takes the payment.
   */
  private async switchIntervalFlow(
    sub: Subscription,
    appDomain: string | undefined,
  ): Promise<Stripe.BillingPortal.SessionCreateParams.FlowData> {
    if (!hasLiveStripeSubscription(sub) || sub.status !== 'active') {
      throw new BadRequestException(
        'Only an active subscription can switch between monthly and yearly billing',
      );
    }
    const { item, current, scheduleId } = await this.currentItem(sub);
    if (scheduleId) {
      // The portal can't confirm a change on top of one it has scheduled;
      // the dashboard hides the switch while a change is scheduled
      throw new ConflictException(
        'A change to your subscription is already scheduled for the end of this billing period. Manage it in the billing portal.',
      );
    }
    if (!current) {
      throw new BadRequestException(
        'This subscription is on a price that can only be changed in the billing portal',
      );
    }
    const other: BillingInterval =
      current.interval === 'month' ? 'year' : 'month';
    const price = this.prices.priceFor(current.plan, other);
    if (!price) {
      throw new BadRequestException(
        `${other === 'year' ? 'Yearly' : 'Monthly'} billing for the ${planLabel(current.plan)} plan is not available yet`,
      );
    }
    return {
      type: 'subscription_update_confirm',
      subscription_update_confirm: {
        subscription: sub.stripeSubscriptionId!,
        items: [{ id: item.id, price, quantity: 1 }],
      },
      after_completion: {
        type: 'redirect',
        redirect: { return_url: `https://${appDomain}/dashboard/billing` },
      },
    };
  }

  /** Plans and intervals that have a Stripe price here. */
  purchasablePlans(): {
    plan: SubscriptionPlan;
    intervals: BillingInterval[];
  }[] {
    return this.prices.purchasable();
  }

  // ---------------------------------------------------------------------------
  // Upgrade
  // ---------------------------------------------------------------------------

  async previewUpgrade(
    userId: string,
    newPlan: string,
    interval?: BillingInterval,
  ): Promise<{
    immediateAmountCents: number;
    currency: string;
    targetPlan: string;
    targetInterval: BillingInterval;
    currentPeriodEnd: string;
    prorationDate: number;
    cancelsScheduledChange: boolean;
  }> {
    await this.assertBillingAccess(userId);
    const change = await this.planUpgrade(userId, newPlan, interval);
    // Sent back with the upgrade, so Stripe prorates from the same moment
    // and charges the amount shown here
    const prorationDate = Math.floor(Date.now() / 1000);

    // The same change the upgrade makes, so the amount shown is the amount
    // charged: the new price for the rest of the period less the unused
    // time on the current one, or a new period when the interval changes.
    const preview = await this.stripe.invoices.createPreview({
      customer: change.sub.stripeCustomerId!,
      subscription: change.sub.stripeSubscriptionId!,
      subscription_details: {
        items: [{ id: change.item.id, price: change.newPriceId }],
        ...upgradeProration(change),
        // Stripe manages the cancellation through the schedule while there
        // is one; the upgrade releases it first, the preview can't
        ...(change.scheduleId ? {} : change.resume),
        proration_date: prorationDate,
      },
    });
    return {
      immediateAmountCents: preview.amount_due,
      currency: preview.currency,
      targetPlan: newPlan,
      targetInterval: change.targetInterval,
      currentPeriodEnd: change.intervalChanges
        ? addInterval(new Date(), change.targetInterval).toISOString()
        : change.sub.currentPeriodEnd!.toISOString(),
      prorationDate,
      // The upgrade releases the schedule, so the downgrade or switch it
      // holds for the end of the period won't happen
      cancelsScheduledChange: change.scheduleId !== null,
    };
  }

  async upgradeSubscription(
    userId: string,
    newPlan: string,
    interval?: BillingInterval,
    prorationDate?: number,
  ): Promise<{
    plan: string;
    interval: BillingInterval;
    status: string;
    currentPeriodEnd: string | null;
    cancelAtPeriodEnd: boolean;
  }> {
    await this.assertBillingAccess(userId);
    const change = await this.planUpgrade(userId, newPlan, interval);
    const { sub } = change;

    // One path for every upgrade: Stripe prorates (the customer pays for
    // the remaining time only), invoices at once, and with
    // error_if_incomplete changes nothing unless that payment succeeds. A
    // fresh idempotency key per request makes a network retry safe and
    // lets the customer try again after a declined card.
    //
    // Don't switch to pending_if_incomplete without also reading
    // `pending_update` on the result: with it Stripe keeps the old price
    // until the invoice is paid, and saving the new plan here right away
    // would grant it unpaid.
    //
    // No off_session: the customer is on the page making the change, so
    // the payment is on-session; a bank that asks for confirmation gets
    // sent to the billing portal instead (below).
    // A change scheduled in the portal for the end of the period (a
    // downgrade, or yearly to monthly) would undo this upgrade when its
    // phase starts. Releasing the schedule keeps the current settings and
    // drops the scheduled change, so the upgrade is final.
    let releasedSchedule = false;
    if (change.scheduleId) {
      await this.stripe.subscriptionSchedules.release(change.scheduleId);
      releasedSchedule = true;
      this.logger.log(
        `Released subscription schedule ${change.scheduleId} before upgrading ${sub.stripeSubscriptionId}`,
      );
    }
    const scheduleNote = releasedSchedule
      ? ' The change that was scheduled for the end of your billing period was canceled.'
      : '';

    let updated: Stripe.Subscription;
    try {
      updated = await this.stripe.subscriptions.update(
        sub.stripeSubscriptionId!,
        {
          items: [{ id: change.item.id, price: change.newPriceId }],
          ...upgradeProration(change),
          // Someone who upgrades wants to stay: a pending cancellation is
          // cleared by the same update, so it stands if the payment fails
          ...change.resume,
          proration_date: validProrationDate(prorationDate),
          payment_behavior: 'error_if_incomplete',
        },
        { idempotencyKey: `upgrade-${sub.id}-${randomUUID()}` },
      );
    } catch (err) {
      if (releasedSchedule) {
        // Acceptable: the customer keeps their current plan and only loses
        // the pending downgrade, which they can schedule again
        this.logger.warn(
          `Upgrade of ${sub.stripeSubscriptionId} failed after releasing schedule ${change.scheduleId}; the scheduled change is gone`,
        );
      }
      if (needsCustomerAction(err)) {
        throw new HttpException(
          {
            message: `Your bank needs you to confirm this payment. Your plan hasn't changed; use Manage Subscription to make the change in the billing portal, where you can confirm it.${scheduleNote}`,
          },
          402,
        );
      }
      if (
        isStripeError(err, 'StripeCardError') ||
        (err as { statusCode?: number }).statusCode === 402
      ) {
        const reason = (err as { message?: string }).message?.replace(
          /\.+$/,
          '',
        );
        throw new HttpException(
          {
            message: `The payment for the upgrade didn't go through${reason ? `: ${reason}` : ''}. Your plan hasn't changed.${scheduleNote}`,
          },
          402,
        );
      }
      throw err;
    }

    sub.plan = newPlan;
    sub.billingInterval = change.targetInterval;
    sub.currentPeriodEnd = new Date(this.extractPeriodEnd(updated) * 1000);
    sub.cancelAtPeriodEnd = isCancellationPending(updated);
    await this.subscriptionRepository.save(sub);

    this.logger.log(
      `Subscription upgraded: user=${userId} newPlan=${newPlan} interval=${change.targetInterval}`,
    );

    return {
      plan: sub.plan,
      interval: change.targetInterval,
      status: sub.status,
      currentPeriodEnd: sub.currentPeriodEnd?.toISOString() ?? null,
      cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
    };
  }

  /**
   * The plan or interval change Stripe will apply later, read from the
   * subscription schedule the billing portal attaches when a downgrade or
   * a yearly-to-monthly switch waits for the end of the period. Null when
   * nothing is scheduled, for Marketplace and ended subscriptions, when a
   * cancellation is pending (cancelAtPeriodEnd says so), and when the next
   * phase's price isn't one of ours. Read live rather than stored, so it
   * needs no webhook for schedule events; a Stripe error is logged and
   * reported as no change, so the billing page still loads.
   */
  async scheduledChange(
    sub: Subscription | null,
  ): Promise<ScheduledPlanChange | null> {
    if (
      !sub ||
      isMarketplaceSource(sub.source) ||
      !isBillingLive(sub) ||
      sub.cancelAtPeriodEnd
    ) {
      return null;
    }
    let stripeSub: Stripe.Subscription;
    try {
      stripeSub = await this.stripe.subscriptions.retrieve(
        sub.stripeSubscriptionId!,
        { expand: ['schedule'] },
        { timeout: SCHEDULE_LOOKUP_TIMEOUT_MS, maxNetworkRetries: 0 },
      );
    } catch (err) {
      // The error type only: messages can echo request details
      const type = (err as { type?: unknown } | null)?.type;
      this.logger.warn(
        `Couldn't read scheduled changes for subscription ${sub.stripeSubscriptionId} (${typeof type === 'string' ? type : 'unknown error'}); reporting none`,
      );
      return null;
    }

    const schedule = stripeSub.schedule;
    if (!schedule || typeof schedule === 'string') return null;
    if (schedule.status !== 'active') return null;

    // The first phase after the current one
    const from =
      schedule.current_phase?.end_date ?? Math.floor(Date.now() / 1000);
    const next = schedule.phases
      .filter((phase) => phase.start_date >= from)
      .sort((a, b) => a.start_date - b.start_date)[0];
    // Plans are a single price; anything else isn't a plan change we know
    if (!next || next.items.length !== 1) return null;
    const price = next.items[0].price;
    const target = this.prices.lookup(
      typeof price === 'string' ? price : price?.id,
    );
    if (!target) return null;

    const current = this.prices.lookup(stripeSub.items?.data?.[0]?.price?.id);
    const currentPlan = current?.plan ?? normalizePlan(sub.plan);
    const currentInterval = current?.interval ?? sub.billingInterval ?? 'month';
    if (target.plan === currentPlan && target.interval === currentInterval) {
      return null;
    }
    return {
      plan: target.plan,
      interval: target.interval,
      effectiveAt: new Date(next.start_date * 1000).toISOString(),
    };
  }

  /** The subscription's Stripe item and the plan and interval of its price. */
  private async currentItem(sub: Subscription): Promise<{
    item: Stripe.SubscriptionItem;
    current: PlanPrice | undefined;
    interval: BillingInterval;
    scheduleId: string | null;
    resume: ResumeParams;
  }> {
    const stripeSub = await this.stripe.subscriptions.retrieve(
      sub.stripeSubscriptionId!,
    );
    const item = stripeSub.items.data[0];
    const current = this.prices.lookup(item.price?.id);
    const interval: BillingInterval =
      current?.interval ??
      (item.price?.recurring?.interval === 'year' ? 'year' : 'month');
    const schedule = stripeSub.schedule;
    const scheduleId =
      typeof schedule === 'string' ? schedule : (schedule?.id ?? null);
    return {
      item,
      current,
      interval,
      scheduleId,
      resume: resumeParams(stripeSub),
    };
  }

  /** Checks an upgrade and works out the prices involved. */
  private async planUpgrade(
    userId: string,
    newPlan: string,
    interval: BillingInterval | undefined,
  ): Promise<UpgradeChange> {
    const sub = await this.validateUpgrade(userId, newPlan);
    const {
      item,
      interval: currentInterval,
      scheduleId,
      resume,
    } = await this.currentItem(sub);
    const targetInterval = interval ?? currentInterval;
    const newPriceId = this.prices.priceFor(newPlan, targetInterval);
    if (!newPriceId) {
      throw new BadRequestException(
        targetInterval === 'year' && this.prices.priceFor(newPlan, 'month')
          ? `Yearly billing for the ${planLabel(newPlan)} plan is not available yet`
          : `The ${planLabel(newPlan)} plan is not available for purchase`,
      );
    }
    return {
      sub,
      item,
      newPriceId,
      targetInterval,
      intervalChanges: targetInterval !== currentInterval,
      scheduleId,
      resume,
    };
  }

  private async validateUpgrade(
    userId: string,
    newPlan: string,
  ): Promise<Subscription> {
    const sub = await this.getSubscription(userId);
    const billedElsewhere = marketplaceBilledError(sub, 'change');
    if (billedElsewhere) throw billedElsewhere;
    if (!sub || !sub.stripeSubscriptionId) {
      throw new NotFoundException('No active subscription found');
    }
    if (sub.status !== 'active') {
      throw new BadRequestException(
        'Cannot upgrade a subscription that is not active',
      );
    }
    if (
      PLAN_ORDER[normalizePlan(newPlan)] <= PLAN_ORDER[normalizePlan(sub.plan)]
    ) {
      throw new BadRequestException(
        `Cannot upgrade from ${planLabel(sub.plan)} to ${planLabel(newPlan)}`,
      );
    }
    if (
      !this.prices.priceFor(newPlan, 'month') &&
      !this.prices.priceFor(newPlan, 'year')
    ) {
      throw new BadRequestException(
        `The ${planLabel(newPlan)} plan is not available for purchase`,
      );
    }
    return sub;
  }

  // ---------------------------------------------------------------------------
  // Billing Access Control
  // ---------------------------------------------------------------------------

  /**
   * If user is in an org, only the owner may perform billing actions.
   */
  private async assertBillingAccess(userId: string): Promise<void> {
    const user = await this.userRepository.findOne({
      where: { id: userId },
      select: { id: true, organizationId: true, role: true },
    });
    if (user?.organizationId && user.role !== 'owner') {
      throw new ForbiddenException(
        'Only the organization owner can manage billing',
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Subscription Conversion (personal <-> org)
  // ---------------------------------------------------------------------------

  /**
   * Converts a personal subscription to an org subscription.
   * Called when an org is created by a user with an active personal sub.
   */
  async convertToOrgSubscription(
    userId: string,
    organizationId: string,
    manager?: EntityManager,
  ): Promise<void> {
    const repo = manager
      ? manager.getRepository(Subscription)
      : this.subscriptionRepository;

    const sub = await repo.findOne({
      where: { userId },
      // A webhook writing the plan at the same moment waits its turn
      ...(manager && { lock: { mode: 'pessimistic_write' as const } }),
    });
    if (!sub) return;

    sub.organizationId = organizationId;
    sub.userId = null;
    await repo.save(sub);
    this.logger.log(
      `Subscription converted to org: sub=${sub.id} org=${organizationId}`,
    );
  }

  /**
   * Converts an org subscription back to a personal subscription for the owner.
   * Called when an org is deleted or dissolved.
   */
  async convertToPersonalSubscription(
    organizationId: string,
    ownerId: string,
  ): Promise<void> {
    const sub = await this.subscriptionRepository.findOne({
      where: { organizationId },
    });
    if (!sub) return;

    sub.userId = ownerId;
    sub.organizationId = null;
    await this.subscriptionRepository.save(sub);
    this.logger.log(
      `Subscription converted to personal: sub=${sub.id} user=${ownerId}`,
    );
  }

  // ---------------------------------------------------------------------------
  // Org Dissolution (triggered by downgrade below team or sub deletion)
  // ---------------------------------------------------------------------------

  /** Throws while a dissolution can't be queued, before anything changes. */
  async assertCanQueueDissolution(): Promise<void> {
    await assertQueueAvailable(this.dissolutionQueue);
  }

  /**
   * Queues an org dissolution job. Used by webhook handlers and org deletion.
   * The job handles resource transfer, member cleanup, and org deletion.
   *
   * BullMQ ignores a second add() while a job for the organization is
   * waiting or running, `cancelSubscription` included. So a caller whose
   * subscription has ended resets the row first: what the job does with the
   * plan then follows from the row, whichever job runs.
   *
   * If the job can't be queued this throws, and DissolutionRecoveryService
   * queues it later, since the organization is already marked.
   */
  async queueDissolution(
    organizationId: string,
    cancelSubscription = false,
  ): Promise<void> {
    await this.markDissolving(organizationId);

    // BullMQ ignores add() for a jobId that already exists, so a failed
    // earlier attempt would silently block every retry for this org.
    const jobId = `dissolve-${organizationId}`;
    const previous = await this.dissolutionQueue.getJob(jobId);
    if (previous && (await previous.isFailed())) {
      cancelSubscription ||= previous.data?.cancelSubscription === true;
      await previous.remove();
      this.logger.warn(
        `Removed failed dissolution job before re-queueing: org=${organizationId} reason=${previous.failedReason}`,
      );
    }

    await this.dissolutionQueue.add(
      'orgDissolution',
      { organizationId, cancelSubscription },
      {
        jobId,
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
      },
    );
    this.logger.log(`Queued org dissolution job: org=${organizationId}`);
  }

  /** Blocks further operations, and leaves a record that a job must follow. */
  private async markDissolving(organizationId: string): Promise<void> {
    await this.orgRepository.update(organizationId, { status: 'dissolving' });
  }

  /**
   * Dissolves an organization when its subscription drops below team tier.
   * Transfers members' domains and certificates to the org owner (their API
   * keys stay theirs), then deletes the org.
   * Called by the OrgDissolutionProcessor (not directly from webhooks).
   */
  async dissolveOrganization(
    organizationId: string,
    cancelSubscription = false,
  ): Promise<void> {
    let notify: (() => Promise<void>) | undefined;
    await this.orgRepository.manager.transaction(async (manager) => {
      const org = await manager.findOne(Organization, {
        where: { id: organizationId },
      });
      if (!org) return;

      const members = await manager.find(User, {
        where: { organizationId },
        select: { id: true, role: true },
      });

      const nonOwnerIds = members
        .filter((m) => m.role !== 'owner')
        .map((m) => m.id);

      if (nonOwnerIds.length > 0) {
        const losses = await findConnectorAccessLoss(
          manager,
          members,
          'organization_deleted',
        );
        notify = () =>
          emailConnectorAccessLoss(
            this.orgRepository.manager,
            this.emailService,
            losses,
            {
              change: 'organization_deleted',
              organization: org.name,
              newOwnerId: org.ownerId,
            },
          );

        await removeSharedProbeAssignments(manager, nonOwnerIds);

        // Transfer all non-owner resources to the org owner
        await moveDomainsToOwner(manager, org.ownerId, nonOwnerIds);

        await manager
          .createQueryBuilder()
          .update(TlsCrt)
          .set({ userId: org.ownerId })
          .where('userId IN (:...ids)', { ids: nonOwnerIds })
          .execute();

        // API keys stay with the member who holds them. Moving a key to the
        // owner would let a former member act as the owner with it.
      }

      // Clear all member associations
      await manager
        .createQueryBuilder()
        .update(User)
        .set({ organizationId: () => 'NULL', role: () => 'NULL' })
        .where('organizationId = :organizationId', { organizationId })
        .execute();

      // Convert org subscription back to owner's personal subscription
      let sub = await manager.findOne(Subscription, {
        where: { organizationId },
        // A webhook writing the plan at the same moment waits its turn
        lock: { mode: 'pessimistic_write' },
      });

      // A user may hold only one personal subscription
      // (UQ_subscription_userId_partial), and the owner can already have one,
      // e.g. a member who kept a personal sub and was later made owner.
      const personalSub = sub
        ? await manager.findOne(Subscription, {
            where: { userId: org.ownerId },
          })
        : null;

      if (sub && personalSub) {
        if (cancelSubscription) {
          // The org's Stripe subscription is gone; keep the owner's own.
          await manager.delete(Subscription, sub.id);
          this.logger.log(
            `Dropped canceled org subscription: sub=${sub.id} org=${organizationId}, owner keeps sub=${personalSub.id}`,
          );
          sub = null;
        } else if (!isBillingLive(personalSub)) {
          // The owner's own sub is free or canceled; the org's paid sub replaces it.
          await manager.delete(Subscription, personalSub.id);
          this.logger.log(
            `Replaced owner's inactive subscription: sub=${personalSub.id} with org sub=${sub.id}`,
          );
        } else if (!isBillingLive(sub)) {
          // The org's subscription ended after the job was queued.
          await manager.delete(Subscription, sub.id);
          this.logger.log(
            `Dropped ended org subscription: sub=${sub.id} org=${organizationId}, owner keeps sub=${personalSub.id}`,
          );
          sub = null;
        } else {
          // Both are still billed. Deleting either row would orphan a
          // subscription that is still billing, so leave it for manual review.
          throw new UnrecoverableError(
            `Owner ${org.ownerId} has a billing personal subscription (sub=${personalSub.id}) and org ${organizationId} has a billing subscription (sub=${sub.id}); resolve manually`,
          );
        }
      }

      if (sub) {
        sub.userId = org.ownerId;
        sub.organizationId = null;

        if (cancelSubscription) {
          sub.plan = 'free';
          sub.status = 'canceled';
          sub.stripeSubscriptionId = null;
          if (sub.source === 'marketplace')
            sub.marketplaceStatus = 'Unsubscribed';
          if (sub.source === 'aws_marketplace') sub.marketplaceStatus = 'ended';
          sub.currentPeriodEnd = null;
          sub.cancelAtPeriodEnd = false;
          sub.pastDueSince = null;
        }

        await manager.save(Subscription, sub);
      }

      // Delete the organization
      await manager.delete(Organization, organizationId);

      this.logger.log(
        `Organization dissolved: org=${organizationId} owner=${org.ownerId} transferredFrom=${nonOwnerIds.length} members`,
      );
    });

    // The organization is gone; a failed email must not run the job again
    await notify?.().catch((err: unknown) =>
      this.logger.error(
        `Could not email about connectors of organization ${organizationId}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
  }

  // ---------------------------------------------------------------------------
  // Account deletion
  // ---------------------------------------------------------------------------

  /**
   * Stops everything that bills the user personally, before the account and
   * its subscription row are deleted. Throws when that isn't certain, so the
   * account is kept: 409 for a marketplace subscription, which only the
   * customer can cancel, and 503 when Stripe can't be reached.
   */
  async endBillingForAccountDeletion(userId: string): Promise<void> {
    const sub = await this.subscriptionRepository.findOne({
      where: { userId },
    });
    if (!sub) return;

    if (
      hasLiveMarketplaceSubscription(sub) ||
      isActivatingMarketplacePurchase(sub)
    ) {
      throw new ConflictException(
        'Your subscription is billed through Microsoft. Cancel it in the Azure portal, then delete your account.',
      );
    }
    if (hasLiveAwsMarketplaceSubscription(sub)) {
      throw new ConflictException(
        'Your subscription is billed through AWS Marketplace. Cancel it in the AWS Marketplace console, then delete your account.',
      );
    }
    if (isAwaitingAwsEntitlement(sub)) {
      throw new ConflictException(
        'An AWS Marketplace purchase is linked to this account and waiting for AWS to confirm it. Remove the pending purchase on the billing page, then delete your account.',
      );
    }

    const customer = sub.stripeCustomerId;
    if (!customer) return;
    try {
      // Checkouts first: one that is still open could start a subscription
      // after the list below was read.
      for await (const session of this.stripe.checkout.sessions.list({
        customer,
        status: 'open',
      })) {
        await this.stripe.checkout.sessions.expire(session.id);
      }
      // Ask Stripe for the customer's subscriptions rather than trusting the
      // row, which can lag behind the webhooks.
      for await (const stripeSub of this.stripe.subscriptions.list({
        customer,
        status: 'all',
      })) {
        if (ENDED_STRIPE_STATUSES.has(stripeSub.status)) continue;
        await this.stripe.subscriptions.cancel(stripeSub.id);
        this.logger.log(
          `Canceled Stripe subscription for account deletion: user=${userId} sub=${stripeSub.id}`,
        );
      }
    } catch (err) {
      // The customer was deleted in Stripe, which also ended its billing.
      if (
        isStripeError(err, 'StripeInvalidRequestError') &&
        err.code === 'resource_missing' &&
        err.param === 'customer'
      ) {
        return;
      }
      this.logger.error(
        `Could not end billing for account deletion: user=${userId} customer=${customer}: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new ServiceUnavailableException(
        'Your subscription could not be canceled right now, so your account was not deleted. Try again in a few minutes.',
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Webhooks
  // ---------------------------------------------------------------------------

  constructWebhookEvent(rawBody: Buffer, signature: string): Stripe.Event {
    return this.stripe.webhooks.constructEvent(
      rawBody,
      signature,
      this.webhookSecret,
    );
  }

  async handleWebhookEvent(event: Stripe.Event): Promise<void> {
    switch (event.type) {
      case 'checkout.session.completed':
        await this.handleCheckoutCompleted(
          event.data.object as Stripe.Checkout.Session,
        );
        break;
      case 'checkout.session.async_payment_succeeded':
      case 'checkout.session.async_payment_failed':
        await this.handleCheckoutAsyncPayment(
          event.data.object as Stripe.Checkout.Session,
        );
        break;
      case 'customer.subscription.updated':
        await this.withCurrentSubscription(
          (event.data.object as Stripe.Subscription).id,
          (current) => this.handleSubscriptionUpdated(current),
        );
        break;
      case 'customer.subscription.deleted':
        await this.handleSubscriptionDeleted(
          event.data.object as Stripe.Subscription,
        );
        break;
      case 'invoice.payment_failed':
      case 'invoice.paid': {
        const id = invoiceSubscriptionId(event.data.object as Stripe.Invoice);
        // One-off invoices have no subscription.
        if (!id) break;
        await this.withCurrentSubscription(id, (current) =>
          event.type === 'invoice.paid'
            ? this.handleInvoicePaid(current)
            : this.handleInvoicePaymentFailed(current),
        );
        break;
      }
      default:
        this.logger.debug(`Unhandled Stripe event: ${event.type}`);
    }
  }

  /**
   * Runs a webhook handler with the subscription as it is in Stripe now.
   * Stripe doesn't deliver events in order, so an event's own copy can be out
   * of date: a late "past_due" would undo a payment that came after it.
   *
   * Handlers for the same subscription run one after the other, so that the
   * one that read Stripe last also saves last.
   */
  private async withCurrentSubscription(
    stripeSubscriptionId: string,
    handle: (current: Stripe.Subscription) => Promise<void>,
  ): Promise<void> {
    const work = async () =>
      handle(await this.stripe.subscriptions.retrieve(stripeSubscriptionId));

    const previous =
      this.webhookQueue.get(stripeSubscriptionId) ?? Promise.resolve();
    const run = previous.then(work, work);
    this.webhookQueue.set(stripeSubscriptionId, run);
    try {
      await run;
    } finally {
      if (this.webhookQueue.get(stripeSubscriptionId) === run) {
        this.webhookQueue.delete(stripeSubscriptionId);
      }
    }
  }

  private async handleCheckoutCompleted(
    session: Stripe.Checkout.Session,
  ): Promise<void> {
    // A checkout opened before the plans were renamed carries the old id.
    const rawPlan = session.metadata?.plan;
    const plan = rawPlan ? (LEGACY_PLAN_ALIASES[rawPlan] ?? rawPlan) : rawPlan;
    const userId = session.metadata?.userId;
    const organizationId = session.metadata?.organizationId;

    if (!plan || (!userId && !organizationId)) {
      this.logger.warn('Checkout session missing plan or owner metadata');
      return;
    }

    const stripeSubscriptionId =
      typeof session.subscription === 'string'
        ? session.subscription
        : session.subscription?.id;

    if (!stripeSubscriptionId) {
      this.logger.warn('Checkout session missing subscription ID');
      return;
    }

    const owner = organizationId ? `org=${organizationId}` : `user=${userId}`;
    const applied = () =>
      this.logger.log(
        `Checkout already applied: ${owner} subscription=${stripeSubscriptionId}`,
      );
    if (await this.subscriptionRepository.existsBy({ stripeSubscriptionId })) {
      applied();
      return;
    }

    const stripeSub: Stripe.Subscription =
      await this.stripe.subscriptions.retrieve(stripeSubscriptionId);
    const paid = this.prices.lookup(stripeSub.items?.data?.[0]?.price?.id);
    const metadataInterval = session.metadata?.interval;

    const stripeCustomerId =
      typeof session.customer === 'string'
        ? session.customer
        : (session.customer?.id ?? '');

    const fields = {
      stripeCustomerId,
      stripeSubscriptionId,
      // A previous Marketplace subscription has ended; Stripe bills now.
      source: 'stripe' as const,
      marketplaceSubscriptionId: null,
      marketplaceOfferId: null,
      marketplacePlanId: null,
      marketplaceStatus: null,
      marketplaceQuantity: null,
      awsCustomerAccountId: null,
      awsAgreementId: null,
      plan: paid?.plan ?? plan,
      billingInterval:
        paid?.interval ??
        (metadataInterval === 'year' ? ('year' as const) : ('month' as const)),
      // Stripe's own status: a payment that hasn't cleared yet (a bank
      // debit, or a card waiting for authentication) leaves the subscription
      // incomplete, which grants no plan until Stripe activates it.
      status: stripeSub.status,
      pastDueSince: null,
      currentPeriodEnd: new Date(this.extractPeriodEnd(stripeSub) * 1000),
      cancelAtPeriodEnd: isCancellationPending(stripeSub),
    };

    // Whether the row's own subscription still runs is a question for Stripe,
    // which is asked between two attempts rather than while the owner is
    // locked. `ended` is the one Stripe said is over.
    let ended: string | null = null;
    for (;;) {
      const result = await this.applyCheckout(
        organizationId ? { organizationId } : { userId: userId! },
        fields,
        ended,
      );
      if (result.outcome === 'saved') break;
      if (result.outcome === 'already-applied') {
        applied();
        return;
      }
      if (
        result.outcome === 'tracks-other' &&
        !(await this.isStripeSubscriptionLive(result.subscriptionId))
      ) {
        ended = result.subscriptionId;
        continue;
      }
      await this.cancelDuplicateSubscription(
        owner,
        result.subscriptionId,
        stripeSubscriptionId,
        session.id,
      );
      return;
    }

    this.logger.log(
      `Checkout completed: ${owner} plan=${plan} status=${stripeSub.status}`,
    );
  }

  /**
   * Writes a completed checkout to its owner's row, unless the owner has
   * another subscription. The owner is locked meanwhile, so that of two
   * checkouts completing at once the second sees what the first one saved,
   * whichever API process handles it.
   */
  private applyCheckout(
    owner: { organizationId: string } | { userId: string },
    fields: Partial<Subscription> & { stripeSubscriptionId: string },
    ended: string | null,
  ): Promise<CheckoutResult> {
    return this.subscriptionRepository.manager.transaction(async (manager) => {
      // The lock an update of the owner takes. It doesn't block rows that
      // refer to the owner (new domains, certificates) from being added.
      const lock = { mode: 'for_no_key_update' } as const;
      let joinedOrganizationId: string | null = null;
      if ('organizationId' in owner) {
        await manager.getRepository(Organization).findOne({
          where: { id: owner.organizationId },
          select: { id: true },
          lock,
        });
      } else {
        const user = await manager.getRepository(User).findOne({
          where: { id: owner.userId },
          select: { id: true, organizationId: true },
          lock,
        });
        joinedOrganizationId = user?.organizationId ?? null;
      }

      const repo = manager.getRepository(Subscription);
      const { stripeSubscriptionId } = fields;
      // Stripe redelivered an event we already applied. Applying it again
      // could roll back a plan change made since, so do nothing.
      if (await repo.existsBy({ stripeSubscriptionId })) {
        return { outcome: 'already-applied' };
      }
      if (joinedOrganizationId) {
        // A personal checkout, finished after its user created or joined an
        // organization: the organization's plan applies to them now.
        return {
          outcome: 'keep-other',
          subscriptionId: `org=${joinedOrganizationId}`,
        };
      }

      // We can't use TypeORM upsert here because userId/organizationId use
      // partial unique indexes which aren't compatible with conflictPaths.
      // The marketplaces write this row without locking the owner.
      const sub = await repo.findOne({ where: owner, lock });
      if (
        sub &&
        (liveMarketplaceBiller(sub) ||
          isActivatingMarketplacePurchase(sub) ||
          isAwaitingAwsEntitlement(sub))
      ) {
        // The account was linked to a Microsoft or AWS Marketplace purchase
        // after the checkout was opened. Keep that one, also while the
        // marketplace still has to confirm it: it will bill the account.
        return {
          outcome: 'keep-other',
          subscriptionId: `${sub.source}:${sub.marketplaceSubscriptionId}`,
        };
      }
      if (
        sub &&
        hasLiveStripeSubscription(sub) &&
        sub.stripeSubscriptionId !== ended
      ) {
        return {
          outcome: 'tracks-other',
          subscriptionId: sub.stripeSubscriptionId!,
        };
      }
      await repo.save(
        sub
          ? Object.assign(sub, fields)
          : repo.create({
              userId: null,
              organizationId: null,
              ...owner,
              ...fields,
            }),
      );
      return { outcome: 'saved' };
    });
  }

  /**
   * A delayed checkout payment cleared or failed. Stripe also sends
   * customer.subscription.updated when the subscription changes status, but
   * that can arrive in any order, so read the subscription's current state
   * from Stripe and apply it the same way.
   */
  private async handleCheckoutAsyncPayment(
    session: Stripe.Checkout.Session,
  ): Promise<void> {
    const stripeSubscriptionId =
      typeof session.subscription === 'string'
        ? session.subscription
        : session.subscription?.id;
    if (!stripeSubscriptionId) return;
    const stripeSub =
      await this.stripe.subscriptions.retrieve(stripeSubscriptionId);
    await this.handleSubscriptionUpdated(stripeSub);
  }

  /**
   * Checks Stripe rather than our row, which can lag behind: if the old
   * subscription was canceled but its deleted event has not arrived yet, the
   * new checkout is a legitimate resubscribe and must not be canceled.
   */
  private async isStripeSubscriptionLive(
    stripeSubscriptionId: string,
  ): Promise<boolean> {
    try {
      const current =
        await this.stripe.subscriptions.retrieve(stripeSubscriptionId);
      return LIVE_STRIPE_STATUSES.has(current.status);
    } catch (err) {
      if (
        isStripeError(err, 'StripeInvalidRequestError') &&
        err.code === 'resource_missing'
      ) {
        return false;
      }
      throw err;
    }
  }

  /**
   * A second checkout completed while the owner already had a live
   * subscription. Keep the one KrakenKey tracks and cancel the new one right
   * away so it never renews. The first invoice of the new subscription is
   * already paid and is not refunded here; the error log and a notice to
   * KK_OPS_NOTIFY_EMAIL (when set) carry the ids needed to refund it from the
   * Stripe dashboard.
   */
  private async cancelDuplicateSubscription(
    owner: string,
    keptSubscriptionId: string,
    duplicateSubscriptionId: string,
    checkoutSessionId: string,
  ): Promise<void> {
    // Stripe can deliver the same event twice; a second cancel would fail.
    if (!(await this.isStripeSubscriptionLive(duplicateSubscriptionId))) {
      this.logger.warn(
        `Duplicate subscription already ended: ${owner} kept=${keptSubscriptionId} duplicate=${duplicateSubscriptionId}`,
      );
      return;
    }
    this.logger.error(
      `Duplicate subscription from checkout: ${owner} kept=${keptSubscriptionId} duplicate=${duplicateSubscriptionId} session=${checkoutSessionId}; canceling the duplicate, refund its first invoice manually`,
    );
    await this.stripe.subscriptions.cancel(duplicateSubscriptionId);
    this.logger.warn(
      `Canceled duplicate subscription: ${owner} duplicate=${duplicateSubscriptionId}`,
    );
    await this.notifyRefundNeeded(
      owner,
      keptSubscriptionId,
      duplicateSubscriptionId,
      checkoutSessionId,
    );
  }

  /** Ids only: the notice needs no customer details. Never throws. */
  private async notifyRefundNeeded(
    owner: string,
    keptSubscriptionId: string,
    duplicateSubscriptionId: string,
    checkoutSessionId: string,
  ): Promise<void> {
    const to = this.configService.get<string>('KK_OPS_NOTIFY_EMAIL')?.trim();
    if (!to) return;
    const testMode = this.configService
      .get<string>('KK_STRIPE_SECRET_KEY', '')
      .includes('_test_');
    await this.emailService.sendOpsNotification(
      to,
      '[KK billing] Refund needed: duplicate subscription canceled',
      [
        'A checkout completed for an account that already had a subscription or a marketplace purchase, or that is now in an organization.',
        'The new subscription was canceled. Its first invoice was not refunded: refund it in Stripe.',
        '',
        `Account: ${owner}`,
        `Kept: ${keptSubscriptionId}`,
        `Canceled: ${duplicateSubscriptionId}`,
        `Checkout session: ${checkoutSessionId}`,
        `https://dashboard.stripe.com/${testMode ? 'test/' : ''}subscriptions/${duplicateSubscriptionId}`,
      ].join('\n'),
    );
  }

  private async handleSubscriptionUpdated(
    stripeSub: Stripe.Subscription,
  ): Promise<void> {
    const sub = await this.subscriptionRepository.findOne({
      where: { stripeSubscriptionId: stripeSub.id },
    });
    if (!sub) {
      this.logger.warn(`Subscription not found for Stripe ID: ${stripeSub.id}`);
      return;
    }

    const previousPlan = normalizePlan(sub.plan);

    sub.status = stripeSub.status === 'active' ? 'active' : stripeSub.status;
    // Stripe may send this before or after invoice.payment_failed, so
    // whichever arrives first starts the grace period.
    let graceStarted = false;
    if (sub.status === 'past_due') {
      graceStarted = await this.startGracePeriod(sub);
    } else if (sub.status === 'active') {
      sub.pastDueSince = null;
    }
    sub.currentPeriodEnd = new Date(this.extractPeriodEnd(stripeSub) * 1000);
    // Stripe portal may use cancel_at (timestamp) instead of cancel_at_period_end (boolean)
    sub.cancelAtPeriodEnd = isCancellationPending(stripeSub);

    const priceId = stripeSub.items?.data?.[0]?.price?.id;
    const price = this.prices.lookup(priceId);
    if (price) {
      sub.plan = price.plan;
      sub.billingInterval = price.interval;
    } else {
      if (priceId) {
        // Not one of the configured prices (an old or test price, or a
        // portal configuration listing other prices): keep the plan, but
        // make it visible
        this.logger.warn(
          `Subscription ${stripeSub.id} is on unrecognized price ${priceId}; kept plan ${sub.plan}`,
        );
      }
      // A row an older release wrote with a legacy plan id
      sub.plan = LEGACY_PLAN_ALIASES[sub.plan] ?? sub.plan;
    }

    // Downgraded to a plan that can't back an organization. Marked before the
    // new plan is saved: if this stops in between, Stripe sends the event
    // again, and then only the old plan still says it is a downgrade.
    const dissolves =
      sub.organizationId &&
      ORG_ELIGIBLE_PLANS.has(previousPlan) &&
      !ORG_ELIGIBLE_PLANS.has(normalizePlan(sub.plan))
        ? sub.organizationId
        : null;
    if (dissolves) await this.markDissolving(dissolves);
    await this.subscriptionRepository.save(sub);

    const ownerLabel = sub.organizationId
      ? `org=${sub.organizationId}`
      : `user=${sub.userId}`;
    this.logger.log(
      `Subscription updated: ${ownerLabel} plan=${sub.plan} status=${sub.status}`,
    );
    if (graceStarted) await this.notifyPaymentFailed(sub);

    if (dissolves) {
      this.logger.warn(
        `Org subscription downgraded below an organization plan: org=${dissolves} ${previousPlan} -> ${sub.plan}`,
      );
      await this.queueDissolution(dissolves);
    }
  }

  private async handleSubscriptionDeleted(
    stripeSub: Stripe.Subscription,
  ): Promise<void> {
    const sub = await this.subscriptionRepository.findOne({
      where: { stripeSubscriptionId: stripeSub.id },
    });
    if (!sub) return;

    // Before the row changes: Stripe sends the event again if this stops in
    // between, and by then the row no longer has the subscription's id.
    if (sub.organizationId) await this.markDissolving(sub.organizationId);

    // The plan ends here, also for an organization: its limits must not wait
    // for the dissolution job. Only these columns are written, so a job that
    // moves the row to the owner at the same moment isn't undone.
    await this.subscriptionRepository.update(sub.id, {
      plan: 'free',
      billingInterval: null,
      status: 'canceled',
      stripeSubscriptionId: null,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      pastDueSince: null,
    });

    // The job moves the members' resources to the owner, frees the members
    // and deletes the organization
    if (sub.organizationId) {
      this.logger.log(`Subscription canceled: org=${sub.organizationId}`);
      await this.queueDissolution(sub.organizationId, true);
      return;
    }
    this.logger.log(`Subscription canceled: user=${sub.userId}`);
  }

  private async handleInvoicePaymentFailed(
    current: Stripe.Subscription,
  ): Promise<void> {
    // Paid in the meantime, or an invoice that doesn't affect the plan.
    if (current.status !== 'past_due') return;

    const sub = await this.subscriptionRepository.findOne({
      where: { stripeSubscriptionId: current.id },
    });
    if (!sub) return;

    const ownerLabel = sub.organizationId
      ? `org=${sub.organizationId}`
      : `user=${sub.userId}`;

    // Stripe stops retrying once it marks a subscription unpaid; a later
    // failure must not reopen the grace period.
    if (sub.status !== 'active' && sub.status !== 'past_due') {
      this.logger.warn(
        `Payment failed: ${ownerLabel} status=${sub.status}, not starting a grace period`,
      );
      return;
    }

    sub.status = 'past_due';
    const graceStarted = await this.startGracePeriod(sub);
    await this.subscriptionRepository.save(sub);

    this.logger.warn(
      `Payment failed: ${ownerLabel} pastDueSince=${sub.pastDueSince?.toISOString()}`,
    );
    if (graceStarted) await this.notifyPaymentFailed(sub);
  }

  private async handleInvoicePaid(current: Stripe.Subscription): Promise<void> {
    // Another invoice can still be open.
    if (current.status !== 'active') return;

    const sub = await this.subscriptionRepository.findOne({
      where: { stripeSubscriptionId: current.id },
    });
    if (!sub) return;
    if (sub.status !== 'past_due' && sub.status !== 'unpaid') return;

    sub.status = 'active';
    sub.pastDueSince = null;
    await this.subscriptionRepository.save(sub);

    const ownerLabel = sub.organizationId
      ? `org=${sub.organizationId}`
      : `user=${sub.userId}`;
    this.logger.log(`Payment recovered: ${ownerLabel}`);
  }

  /**
   * Records the first failed payment of a past_due run. Later failures
   * don't move it. Returns true only for the call that set it, so the
   * payment-failed email goes out once even when Stripe delivers
   * invoice.payment_failed and customer.subscription.updated together.
   */
  private async startGracePeriod(sub: Subscription): Promise<boolean> {
    if (sub.pastDueSince) return false;

    const now = new Date();
    const result = await this.subscriptionRepository.update(
      { id: sub.id, pastDueSince: IsNull() },
      { pastDueSince: now },
    );
    if (result.affected) {
      sub.pastDueSince = now;
      return true;
    }

    // Another webhook got there first; keep its timestamp.
    const current = await this.subscriptionRepository.findOne({
      where: { id: sub.id },
    });
    sub.pastDueSince = current?.pastDueSince ?? now;
    return false;
  }

  /**
   * Emails the account owner (or the org owner, for an org subscription)
   * that the payment failed and when the paid limits end.
   */
  private async notifyPaymentFailed(sub: Subscription): Promise<void> {
    const endsAt = graceEndsAt(sub);
    if (!endsAt || sub.plan === 'free') return;

    try {
      let recipientId = sub.userId;
      let organizationName: string | undefined;
      if (sub.organizationId) {
        const org = await this.orgRepository.findOne({
          where: { id: sub.organizationId },
        });
        recipientId = org?.ownerId ?? null;
        organizationName = org?.name;
      }
      if (!recipientId) return;

      const owner = await this.userRepository.findOne({
        where: { id: recipientId },
        select: { id: true, email: true, username: true },
      });
      if (!owner?.email) return;

      await this.emailService.sendPaymentFailed({
        userId: owner.id,
        username: owner.username,
        email: owner.email,
        plan: sub.plan,
        graceEndsAt: endsAt,
        organizationName,
      });
    } catch (err) {
      this.logger.error(
        `Failed to send payment failed email: sub=${sub.id}`,
        err instanceof Error ? err.stack : err,
      );
    }
  }

  /**
   * Extract current_period_end from a Stripe Subscription.
   * In SDK v20+ this moved to items.data[0], but webhook payloads
   * may still include it at the top level.
   */
  private extractPeriodEnd(sub: Stripe.Subscription): number {
    const fromItem = sub.items?.data?.[0]?.current_period_end;
    if (fromItem) return fromItem;
    return (sub as any).current_period_end ?? Math.floor(Date.now() / 1000);
  }
}
