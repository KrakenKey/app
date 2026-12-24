import type { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import { DataSource } from 'typeorm';
import type Stripe from 'stripe';
import type { EmailService } from '../notifications/email.service';
import { Organization } from '../organizations/entities/organization.entity';
import { User } from '../users/entities/user.entity';
import { BillingService } from './billing.service';
import { Subscription } from './entities/subscription.entity';

/**
 * Completed checkouts against a real Postgres, where the row locks work.
 * Skipped unless KK_TEST_DATABASE_URL points at a throwaway database (see
 * funnel.postgres.spec.ts for running it locally). Stripe is a stub.
 *
 * The tests need more than one connection, so they commit; each one's rows
 * are deleted afterwards.
 */
const url = process.env.KK_TEST_DATABASE_URL;
const describeWithPostgres = url ? describe : describe.skip;

const PERIOD_END = 1_900_000_000;
const OWNER = 'billing-pg-owner';

describeWithPostgres('checkouts on Postgres', () => {
  let ds: DataSource;
  const sendOpsNotification = jest.fn();
  /** Status of every subscription Stripe knows. */
  let inStripe: Record<string, string>;
  const wait = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  const stripe = {
    customers: { create: jest.fn().mockResolvedValue({ id: 'cus_owner' }) },
    checkout: {
      sessions: {
        create: jest.fn().mockResolvedValue({ url: 'https://stripe.test' }),
        list: jest.fn(),
        expire: jest.fn(),
      },
    },
    subscriptions: {
      retrieve: jest.fn(async (id: string) => {
        // As slow as a real request, so that two events overlap
        await wait(50);
        return {
          id,
          status: inStripe[id],
          cancel_at: null,
          cancel_at_period_end: false,
          items: {
            data: [
              { price: { id: 'price_pro' }, current_period_end: PERIOD_END },
            ],
          },
        };
      }),
      cancel: jest.fn((id: string) => {
        inStripe[id] = 'canceled';
        return Promise.resolve({ id });
      }),
    },
  };

  /** A service as one API process has it. */
  const newService = () => {
    const env: Record<string, string> = {
      KK_STRIPE_SECRET_KEY: 'sk_test_x',
      KK_STRIPE_PRICE_PRO_MONTHLY: 'price_pro',
      KK_STRIPE_PRICE_BUSINESS_MONTHLY: 'price_business',
      KK_OPS_NOTIFY_EMAIL: 'ops@example.com',
    };
    const service = new BillingService(
      ds.getRepository(Subscription),
      ds.getRepository(User),
      ds.getRepository(Organization),
      {} as Queue,
      {
        get: (key: string, fallback?: string) => env[key] ?? fallback,
      } as ConfigService,
      { sendOpsNotification } as unknown as EmailService,
    );
    Object.assign(service, { stripe });
    const { logger } = service as unknown as {
      logger: { log: () => void; warn: () => void; error: () => void };
    };
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(logger, level).mockImplementation(() => undefined);
    }
    return service;
  };

  const completed = (
    subscription: string,
    owner: Record<string, string> = { userId: OWNER },
  ) =>
    ({
      type: 'checkout.session.completed',
      data: {
        object: {
          id: `cs_${subscription}`,
          customer: 'cus_owner',
          subscription,
          metadata: { plan: 'pro', interval: 'month', ...owner },
        },
      },
    }) as unknown as Stripe.Event;

  const rows = () =>
    ds.getRepository(Subscription).find({ order: { createdAt: 'ASC' } });
  const addUser = (id: string) =>
    ds
      .getRepository(User)
      .insert({ id, username: id, email: `${id}@example.com` });

  beforeAll(async () => {
    ds = new DataSource({
      type: 'postgres',
      url,
      entities: [__dirname + '/../**/*.entity.ts'],
      migrations: [__dirname + '/../migrations/*.ts'],
    });
    await ds.initialize();
    await ds.runMigrations();
  }, 60_000);

  afterAll(() => ds?.destroy());

  beforeEach(async () => {
    jest.clearAllMocks();
    inStripe = {};
    await addUser(OWNER);
  });

  afterEach(async () => {
    await ds.query(`DELETE FROM "subscription"`);
    await ds.query(`UPDATE "user" SET "organizationId" = NULL`);
    await ds.query(`DELETE FROM "organization"`);
    await ds.query(`DELETE FROM "user" WHERE id LIKE 'billing-pg-%'`);
  });

  describe('two checkouts completing at once', () => {
    const race = async (owner?: Record<string, string>) => {
      inStripe = { sub_1: 'active', sub_2: 'active' };
      // Two processes: nothing in memory can order the events
      await Promise.all([
        newService().handleWebhookEvent(completed('sub_1', owner)),
        newService().handleWebhookEvent(completed('sub_2', owner)),
      ]);
    };
    const expectOneKept = async () => {
      const saved = await rows();
      expect(saved).toHaveLength(1);
      const kept = saved[0].stripeSubscriptionId!;
      const duplicate = kept === 'sub_1' ? 'sub_2' : 'sub_1';
      expect(inStripe).toEqual({ [kept]: 'active', [duplicate]: 'canceled' });
      expect(sendOpsNotification).toHaveBeenCalledTimes(1);
    };

    it('keeps one and cancels the other for an account with a row', async () => {
      await ds.getRepository(Subscription).insert({
        userId: OWNER,
        stripeCustomerId: 'cus_owner',
      });
      await race();
      await expectOneKept();
    });

    it('keeps one and cancels the other for an account without a row', async () => {
      await race();
      await expectOneKept();
    });

    it('keeps one and cancels the other for an organization', async () => {
      const { id } = await ds
        .getRepository(Organization)
        .save({ name: 'Org', ownerId: OWNER });
      await ds.getRepository(User).update(OWNER, { organizationId: id });
      await ds.getRepository(Subscription).insert({
        organizationId: id,
        stripeCustomerId: 'cus_owner',
      });
      await race({ organizationId: id });
      await expectOneKept();
    });
  });

  it('applies an event delivered twice at once only once', async () => {
    inStripe = { sub_1: 'active' };
    await Promise.all([
      newService().handleWebhookEvent(completed('sub_1')),
      newService().handleWebhookEvent(completed('sub_1')),
    ]);
    expect(await rows()).toEqual([
      expect.objectContaining({ stripeSubscriptionId: 'sub_1', plan: 'pro' }),
    ]);
    expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
  });

  describe('with a marketplace purchase on the account', () => {
    const purchase = (columns: Partial<Subscription>) =>
      ds.getRepository(Subscription).save({
        userId: OWNER,
        plan: 'free',
        status: 'incomplete',
        marketplaceSubscriptionId: 'purchase-1',
        ...columns,
      });

    it.each([
      [
        'an AWS purchase waiting for its entitlement',
        { source: 'aws_marketplace', marketplaceStatus: 'pending' },
      ],
      [
        'a Microsoft purchase being activated',
        {
          source: 'marketplace',
          marketplaceStatus: 'PendingFulfillmentStart',
        },
      ],
    ] as const)('keeps %s and cancels the checkout', async (_name, columns) => {
      await purchase(columns);
      inStripe = { sub_1: 'active' };

      await newService().handleWebhookEvent(completed('sub_1'));

      expect(await rows()).toEqual([
        expect.objectContaining({
          ...columns,
          plan: 'free',
          marketplaceSubscriptionId: 'purchase-1',
          stripeSubscriptionId: null,
        }),
      ]);
      expect(inStripe).toEqual({ sub_1: 'canceled' });
      expect(sendOpsNotification).toHaveBeenCalledTimes(1);
    });

    it('applies a checkout over a Microsoft purchase that was abandoned', async () => {
      await purchase({
        source: 'marketplace',
        marketplaceStatus: 'PendingFulfillmentStart',
        updatedAt: new Date(Date.now() - 60 * 60 * 1000),
      });
      inStripe = { sub_1: 'active' };
      const service = newService();

      // Starting the checkout stores the Stripe customer on the row
      await service.createCheckoutSession(OWNER, 'o@example.com', 'pro');
      await service.handleWebhookEvent(completed('sub_1'));

      expect(await rows()).toEqual([
        expect.objectContaining({
          source: 'stripe',
          plan: 'pro',
          stripeSubscriptionId: 'sub_1',
          marketplaceSubscriptionId: null,
        }),
      ]);
      expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    });
  });

  describe('for someone now in an organization', () => {
    const OTHER = 'billing-pg-other';

    /** What creating an organization does, in its transaction. */
    const createOrganization = (ownerId: string, pause = 0) =>
      ds.transaction(async (manager) => {
        const { id } = await manager
          .getRepository(Organization)
          .save({ name: 'Org', ownerId });
        await manager
          .getRepository(User)
          .update(ownerId, { organizationId: id, role: 'owner' });
        await newService().convertToOrgSubscription(ownerId, id, manager);
        await wait(pause);
        return id;
      });

    beforeEach(async () => {
      inStripe = { sub_org: 'active', sub_1: 'active' };
      await addUser(OTHER);
      await ds.getRepository(Subscription).insert({
        userId: OWNER,
        stripeCustomerId: 'cus_owner',
        stripeSubscriptionId: 'sub_org',
        plan: 'business',
      });
    });

    const expectOnlyOrganizationPlan = async (organizationId: string) => {
      expect(await rows()).toEqual([
        expect.objectContaining({
          organizationId,
          userId: null,
          stripeSubscriptionId: 'sub_org',
          plan: 'business',
        }),
      ]);
      expect(inStripe).toEqual({ sub_org: 'active', sub_1: 'canceled' });
      expect(sendOpsNotification).toHaveBeenCalledTimes(1);
      const text = (sendOpsNotification.mock.calls as string[][])[0][2];
      expect(text).toContain(`Kept: org=${organizationId}`);
      expect(text).toContain('Canceled: sub_1');
    };

    it("cancels the owner's personal checkout", async () => {
      const id = await createOrganization(OWNER);
      await newService().handleWebhookEvent(completed('sub_1'));
      await expectOnlyOrganizationPlan(id);
    });

    it("cancels a member's personal checkout", async () => {
      const id = await createOrganization(OWNER);
      await ds.getRepository(User).update(OTHER, { organizationId: id });
      await newService().handleWebhookEvent(
        completed('sub_1', { userId: OTHER }),
      );
      await expectOnlyOrganizationPlan(id);
    });

    it('cancels it when it completes while the organization is being created', async () => {
      const creating = createOrganization(OWNER, 300);
      await wait(100);
      await newService().handleWebhookEvent(completed('sub_1'));
      await expectOnlyOrganizationPlan(await creating);
    });

    it('ignores a late copy of the event the organization plan came from', async () => {
      const id = await createOrganization(OWNER);
      await newService().handleWebhookEvent(completed('sub_org'));
      expect(await rows()).toEqual([
        expect.objectContaining({
          organizationId: id,
          stripeSubscriptionId: 'sub_org',
          plan: 'business',
        }),
      ]);
      expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    });

    it('closes only their own open checkouts', async () => {
      const id = await createOrganization(OWNER);
      await ds.getRepository(User).update(OTHER, { organizationId: id });
      await ds
        .getRepository(Subscription)
        .insert({ userId: OTHER, stripeCustomerId: 'cus_other' });
      const open: Record<string, object[]> = {
        cus_owner: [
          { id: 'cs_owner', metadata: { userId: OWNER } },
          { id: 'cs_org', metadata: { organizationId: id } },
        ],
        cus_other: [{ id: 'cs_other', metadata: { userId: OTHER } }],
      };
      stripe.checkout.sessions.list.mockImplementation(
        ({ customer }: { customer: string }) => open[customer],
      );
      const expired = () =>
        (stripe.checkout.sessions.expire.mock.calls as string[][]).map(
          ([session]) => session,
        );

      await newService().expireOpenCheckouts(OWNER);
      expect(expired()).toEqual(['cs_owner']);
      await newService().expireOpenCheckouts(OTHER);
      expect(expired()).toEqual(['cs_owner', 'cs_other']);
    });

    it("doesn't fail when Stripe can't be reached", async () => {
      stripe.checkout.sessions.list.mockImplementation(() => {
        throw new Error('network');
      });
      await expect(
        newService().expireOpenCheckouts(OWNER),
      ).resolves.toBeUndefined();
    });
  });

  it('replaces a subscription that ended in Stripe', async () => {
    inStripe = { sub_old: 'canceled', sub_1: 'active' };
    await ds.getRepository(Subscription).insert({
      userId: OWNER,
      stripeCustomerId: 'cus_owner',
      stripeSubscriptionId: 'sub_old',
      plan: 'pro',
    });
    await newService().handleWebhookEvent(completed('sub_1'));
    expect(await rows()).toEqual([
      expect.objectContaining({
        stripeSubscriptionId: 'sub_1',
        currentPeriodEnd: new Date(PERIOD_END * 1000),
      }),
    ]);
    expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
  });
});
