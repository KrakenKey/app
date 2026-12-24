import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { BillingService } from './billing.service';
import { Subscription } from './entities/subscription.entity';
import { User } from '../users/entities/user.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { UnrecoverableError } from 'bullmq';
import { EmailService } from '../notifications/email.service';
import { effectivePlan } from './entitlement';
import { Domain } from '../domains/entities/domain.entity';
import { TlsCrt } from '../certs/tls/entities/tls-crt.entity';
import { UserApiKey } from '../auth/entities/user-api-key.entity';

// Mock Stripe
const mockStripe = {
  customers: { create: jest.fn() },
  checkout: {
    sessions: { create: jest.fn(), list: jest.fn(), expire: jest.fn() },
  },
  billingPortal: { sessions: { create: jest.fn() } },
  subscriptions: {
    retrieve: jest.fn(),
    update: jest.fn(),
    cancel: jest.fn(),
    list: jest.fn(),
  },
  subscriptionSchedules: { release: jest.fn() },
  prices: { retrieve: jest.fn() },
  invoiceItems: { create: jest.fn() },
  invoices: { create: jest.fn(), pay: jest.fn(), createPreview: jest.fn() },
  webhooks: { constructEvent: jest.fn() },
};
jest.mock('stripe', () => {
  return jest.fn().mockImplementation(() => mockStripe);
});

describe('BillingService', () => {
  let service: BillingService;
  let mockRepository: Record<string, any>;
  let mockUserRepo: Record<string, jest.Mock>;
  let mockOrgRepo: Record<string, any>;
  let mockEmailService: {
    sendPaymentFailed: jest.Mock;
    sendOpsNotification: jest.Mock;
  };

  const userId = 'user-123';
  const mockSubscription: Partial<Subscription> = {
    id: 'sub-uuid-1',
    userId,
    stripeCustomerId: 'cus_test123',
    stripeSubscriptionId: 'sub_test123',
    plan: 'pro',
    status: 'active',
    currentPeriodEnd: new Date('2026-04-09'),
    cancelAtPeriodEnd: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(async () => {
    mockRepository = {
      findOne: jest.fn(),
      find: jest.fn(),
      create: jest.fn(),
      save: jest.fn(),
      upsert: jest.fn(),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      // Only ever asked whether a Stripe subscription is already stored
      existsBy: jest.fn(
        async (where: Partial<Subscription>) =>
          (await mockRepository.findOne())?.stripeSubscriptionId ===
          where.stripeSubscriptionId,
      ),
      manager: {
        transaction: (work: (manager: unknown) => unknown) =>
          work({
            getRepository: (entity: unknown) =>
              entity === Subscription
                ? mockRepository
                : entity === User
                  ? mockUserRepo
                  : mockOrgRepo,
          }),
      },
    };
    mockEmailService = {
      sendPaymentFailed: jest.fn(),
      sendOpsNotification: jest.fn(),
    };

    mockUserRepo = {
      findOne: jest
        .fn()
        .mockResolvedValue({ id: userId, organizationId: null }),
    };
    mockOrgRepo = {
      findOne: jest.fn(),
      update: jest.fn(),
      manager: {
        transaction: jest.fn().mockImplementation((cb: any) =>
          cb({
            findOne: jest.fn(),
            find: jest.fn(),
            save: jest.fn(),
            delete: jest.fn(),
            createQueryBuilder: jest.fn().mockReturnValue({
              update: jest.fn().mockReturnThis(),
              set: jest.fn().mockReturnThis(),
              where: jest.fn().mockReturnThis(),
              execute: jest.fn(),
            }),
          }),
        ),
      },
    };
    const mockDissolutionQueue = { add: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BillingService,
        {
          provide: getRepositoryToken(Subscription),
          useValue: mockRepository,
        },
        { provide: getRepositoryToken(User), useValue: mockUserRepo },
        { provide: getRepositoryToken(Organization), useValue: mockOrgRepo },
        {
          provide: getQueueToken('orgDissolution'),
          useValue: mockDissolutionQueue,
        },
        { provide: EmailService, useValue: mockEmailService },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultValue?: string) => {
              const config: Record<string, string> = {
                KK_STRIPE_SECRET_KEY: 'sk_test_123',
                KK_STRIPE_WEBHOOK_SECRET: 'whsec_test',
                KK_STRIPE_PRICE_PRO_MONTHLY: 'price_pro_month',
                KK_STRIPE_PRICE_PRO_YEARLY: 'price_pro_year',
                KK_STRIPE_PRICE_BUSINESS_MONTHLY: 'price_business_month',
                KK_STRIPE_PRICE_BUSINESS_YEARLY: 'price_business_year',
                // Old prices: never used for Pro or Business
                KK_STRIPE_PRICE_STARTER: 'price_starter_123',
                KK_STRIPE_PRICE_TEAM: 'price_team_456',
                KK_APP_DOMAIN: 'app.krakenkey.io',
              };
              return config[key] ?? defaultValue ?? '';
            }),
          },
        },
      ],
    }).compile();

    service = module.get<BillingService>(BillingService);
    jest.clearAllMocks();
  });

  /**
   * Delivers a webhook event. Stripe's current subscription is `current`; by
   * default it matches what the event says.
   */
  const deliver = (event: any, current?: unknown) => {
    const object = event.data.object;
    const matching = String(event.type).startsWith('invoice.')
      ? {
          id: 'sub_test123',
          status: event.type === 'invoice.paid' ? 'active' : 'past_due',
        }
      : object;
    mockStripe.subscriptions.retrieve.mockResolvedValue(current ?? matching);
    return service.handleWebhookEvent(event);
  };

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('boots without a Stripe key instead of crashing the app', () => {
    // Local dev has no Stripe secret; construction must not throw.
    expect(
      () =>
        new BillingService(
          {} as any,
          {} as any,
          {} as any,
          {} as any,
          { get: jest.fn(() => '') } as any,
          {} as any,
        ),
    ).not.toThrow();
  });

  describe('resolveUserTier', () => {
    it('returns plan for active subscription', async () => {
      mockRepository.findOne.mockResolvedValue(mockSubscription);
      const tier = await service.resolveUserTier(userId);
      expect(tier).toBe('pro');
    });

    it('returns free when no subscription exists', async () => {
      mockRepository.findOne.mockResolvedValue(null);
      const tier = await service.resolveUserTier(userId);
      expect(tier).toBe('free');
    });

    it('returns free when subscription is canceled', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        status: 'canceled',
      });
      const tier = await service.resolveUserTier(userId);
      expect(tier).toBe('free');
    });

    const daysAgo = (n: number) =>
      new Date(Date.now() - n * 24 * 60 * 60 * 1000);

    it('keeps the paid plan while past_due inside the grace period', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        status: 'past_due',
        pastDueSince: daysAgo(13),
      });
      expect(await service.resolveUserTier(userId)).toBe('pro');
    });

    it('drops to free once the grace period has passed', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        status: 'past_due',
        pastDueSince: daysAgo(15),
      });
      expect(await service.resolveUserTier(userId)).toBe('free');
    });

    it('gives no grace to a past_due row without pastDueSince', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        status: 'past_due',
        pastDueSince: null,
      });
      expect(await service.resolveUserTier(userId)).toBe('free');
    });

    it('returns free when the subscription is unpaid', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        status: 'unpaid',
        pastDueSince: daysAgo(1),
      });
      expect(await service.resolveUserTier(userId)).toBe('free');
    });

    it('applies the grace period to an org subscription', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: userId,
        organizationId: 'org-1',
      });
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        userId: null,
        organizationId: 'org-1',
        plan: 'business',
        status: 'past_due',
        pastDueSince: daysAgo(2),
      });
      expect(await service.resolveUserTier(userId)).toBe('business');
      expect(mockRepository.findOne).toHaveBeenCalledWith({
        where: { organizationId: 'org-1' },
      });
    });
  });

  describe('getSubscription', () => {
    it('returns subscription when found', async () => {
      mockRepository.findOne.mockResolvedValue(mockSubscription);
      const result = await service.getSubscription(userId);
      expect(result).toEqual(mockSubscription);
    });

    it('returns null when not found', async () => {
      mockRepository.findOne.mockResolvedValue(null);
      const result = await service.getSubscription(userId);
      expect(result).toBeNull();
    });
  });

  describe('getOrCreateCustomer', () => {
    it('returns existing subscription if found', async () => {
      mockRepository.findOne.mockResolvedValue(mockSubscription);
      const result = await service.getOrCreateCustomer(
        userId,
        'test@example.com',
      );
      expect(result).toEqual(mockSubscription);
      expect(mockStripe.customers.create).not.toHaveBeenCalled();
    });

    it('creates Stripe customer and subscription record if not found', async () => {
      mockRepository.findOne.mockResolvedValue(null);
      mockStripe.customers.create.mockResolvedValue({ id: 'cus_new' });
      mockRepository.create.mockReturnValue({
        userId,
        stripeCustomerId: 'cus_new',
        plan: 'free',
        status: 'active',
      });
      mockRepository.save.mockResolvedValue({
        userId,
        stripeCustomerId: 'cus_new',
        plan: 'free',
        status: 'active',
      });

      const result = await service.getOrCreateCustomer(
        userId,
        'test@example.com',
      );
      expect(mockStripe.customers.create).toHaveBeenCalledWith({
        email: 'test@example.com',
        metadata: { userId },
      });
      expect(result.stripeCustomerId).toBe('cus_new');
    });
  });

  describe('createCheckoutSession', () => {
    it('throws BadRequestException for unavailable plan', async () => {
      await expect(
        service.createCheckoutSession(userId, 'test@example.com', 'enterprise'),
      ).rejects.toThrow(BadRequestException);
    });

    const freeSubscription: Partial<Subscription> = {
      ...mockSubscription,
      stripeSubscriptionId: null,
      plan: 'free',
      status: 'active',
    };

    it('creates checkout session for valid plan', async () => {
      mockRepository.findOne.mockResolvedValue(freeSubscription);
      mockStripe.checkout.sessions.create.mockResolvedValue({
        url: 'https://checkout.stripe.com/session123',
      });

      const url = await service.createCheckoutSession(
        userId,
        'test@example.com',
        'pro',
      );
      expect(url).toBe('https://checkout.stripe.com/session123');
      expect(mockStripe.checkout.sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          customer: 'cus_test123',
          mode: 'subscription',
          metadata: expect.objectContaining({ plan: 'pro' }),
        }),
        {
          idempotencyKey: expect.stringMatching(
            new RegExp(`^checkout-user-${userId}-pro-month-\\d+$`),
          ),
        },
      );
    });

    it.each(['active', 'past_due', 'trialing', 'unpaid'])(
      'rejects with 409 when the user already has a %s subscription',
      async (status) => {
        mockRepository.findOne.mockResolvedValue({
          ...mockSubscription,
          status,
        });

        const err = await service
          .createCheckoutSession(userId, 'test@example.com', 'business')
          .catch((e: unknown) => e);

        expect(err).toBeInstanceOf(ConflictException);
        expect((err as ConflictException).message).toMatch(/billing portal/);
        expect(mockStripe.checkout.sessions.create).not.toHaveBeenCalled();
        expect(mockStripe.customers.create).not.toHaveBeenCalled();
      },
    );

    it('rejects with 409 while the first payment is still clearing', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        plan: 'pro',
        status: 'incomplete',
      });

      const err = await service
        .createCheckoutSession(userId, 'test@example.com', 'business')
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).message).toMatch(
        /still being processed/,
      );
      expect(mockStripe.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it('rejects with 409 when the org the owner bills for is already paid', async () => {
      const orgId = 'org-1';
      const userRepo = (service as any).userRepository;
      userRepo.findOne.mockResolvedValue({
        id: userId,
        organizationId: orgId,
        role: 'owner',
      });
      mockRepository.findOne.mockImplementation(({ where }: any) =>
        Promise.resolve(
          where.organizationId === orgId
            ? {
                ...mockSubscription,
                userId: null,
                organizationId: orgId,
                plan: 'business',
              }
            : null,
        ),
      );

      await expect(
        service.createCheckoutSession(userId, 'test@example.com', 'business'),
      ).rejects.toThrow(ConflictException);
      expect(mockRepository.findOne).toHaveBeenCalledWith({
        where: { organizationId: orgId },
      });
      expect(mockStripe.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it.each([
      ['a canceled subscription', { status: 'canceled' }],
      ['a free row', { stripeSubscriptionId: null }],
    ])('allows checkout with %s', async (_label, overrides) => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        ...overrides,
      });
      mockStripe.checkout.sessions.create.mockResolvedValue({
        url: 'https://checkout.stripe.com/session123',
      });

      await expect(
        service.createCheckoutSession(userId, 'test@example.com', 'pro'),
      ).resolves.toBe('https://checkout.stripe.com/session123');
    });

    it('allows checkout when there is no subscription row yet', async () => {
      mockRepository.findOne.mockResolvedValue(null);
      mockStripe.customers.create.mockResolvedValue({ id: 'cus_new' });
      mockRepository.create.mockImplementation((d: any) => d);
      mockRepository.save.mockImplementation((d: any) => Promise.resolve(d));
      mockStripe.checkout.sessions.create.mockResolvedValue({
        url: 'https://checkout.stripe.com/session123',
      });

      await expect(
        service.createCheckoutSession(userId, 'test@example.com', 'pro'),
      ).resolves.toBe('https://checkout.stripe.com/session123');
    });

    it('sends the same idempotency key for two quick clicks', async () => {
      mockRepository.findOne.mockResolvedValue(freeSubscription);
      mockStripe.checkout.sessions.create.mockResolvedValue({
        url: 'https://checkout.stripe.com/session123',
      });
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);

      try {
        await service.createCheckoutSession(userId, 'a@b.c', 'pro');
        await service.createCheckoutSession(userId, 'a@b.c', 'pro');
      } finally {
        now.mockRestore();
      }

      const [first, second] = mockStripe.checkout.sessions.create.mock.calls;
      expect(first[1].idempotencyKey).toBe(second[1].idempotencyKey);
    });

    it('maps a Stripe idempotency error to 409', async () => {
      mockRepository.findOne.mockResolvedValue(freeSubscription);
      mockStripe.checkout.sessions.create.mockRejectedValue(
        Object.assign(new Error('Keys for idempotent requests'), {
          type: 'StripeIdempotencyError',
        }),
      );

      await expect(
        service.createCheckoutSession(userId, 'test@example.com', 'business'),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('createPortalSession', () => {
    it('throws NotFoundException when no subscription', async () => {
      mockRepository.findOne.mockResolvedValue(null);
      await expect(service.createPortalSession(userId)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('creates portal session', async () => {
      mockRepository.findOne.mockResolvedValue(mockSubscription);
      mockStripe.billingPortal.sessions.create.mockResolvedValue({
        url: 'https://billing.stripe.com/portal123',
      });

      const url = await service.createPortalSession(userId);
      expect(url).toBe('https://billing.stripe.com/portal123');
    });
  });

  describe('handleWebhookEvent', () => {
    it('handles checkout.session.completed', async () => {
      mockStripe.subscriptions.retrieve.mockResolvedValue({
        status: 'active',
        current_period_end: Math.floor(Date.now() / 1000) + 86400 * 30,
        cancel_at_period_end: false,
      });
      // findOne returns the existing free row for find-then-save pattern
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        stripeSubscriptionId: null,
        plan: 'free',
      });
      mockRepository.save.mockResolvedValue({ ...mockSubscription });

      await service.handleWebhookEvent({
        type: 'checkout.session.completed',
        data: {
          object: {
            metadata: { userId, plan: 'pro' },
            subscription: 'sub_new123',
            customer: 'cus_test123',
          },
        },
      } as any);

      expect(mockRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          plan: 'pro',
          status: 'active',
          stripeSubscriptionId: 'sub_new123',
        }),
      );
    });

    it('keeps a checkout whose payment has not cleared incomplete', async () => {
      // A bank debit (or a card waiting for authentication) leaves the new
      // subscription incomplete when checkout completes.
      mockStripe.subscriptions.retrieve.mockResolvedValue({
        status: 'incomplete',
        current_period_end: Math.floor(Date.now() / 1000) + 86400 * 30,
        cancel_at_period_end: false,
        cancel_at: null,
      });
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        stripeSubscriptionId: null,
        plan: 'free',
      });

      await service.handleWebhookEvent({
        type: 'checkout.session.completed',
        data: {
          object: {
            metadata: { userId, plan: 'pro' },
            subscription: 'sub_new123',
            customer: 'cus_test123',
          },
        },
      } as any);

      expect(mockRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          plan: 'pro',
          status: 'incomplete',
          stripeSubscriptionId: 'sub_new123',
        }),
      );
      const saved = mockRepository.save.mock.calls[0][0];
      expect(effectivePlan(saved)).toBe('free');
    });

    it.each([
      ['checkout.session.async_payment_succeeded', 'active'],
      ['checkout.session.async_payment_failed', 'incomplete'],
    ])(
      'applies the subscription status from Stripe on %s',
      async (type, status) => {
        mockRepository.findOne.mockResolvedValue({
          ...mockSubscription,
          plan: 'pro',
          status: 'incomplete',
        });
        mockStripe.subscriptions.retrieve.mockResolvedValue({
          id: 'sub_test123',
          status,
          current_period_end: Math.floor(Date.now() / 1000) + 86400 * 30,
          cancel_at_period_end: false,
          cancel_at: null,
        });

        await service.handleWebhookEvent({
          type,
          data: {
            object: {
              id: 'cs_async',
              metadata: { userId, plan: 'pro' },
              subscription: 'sub_test123',
              customer: 'cus_test123',
            },
          },
        } as any);

        expect(mockStripe.subscriptions.retrieve).toHaveBeenCalledWith(
          'sub_test123',
        );
        expect(mockRepository.save).toHaveBeenCalledWith(
          expect.objectContaining({ status }),
        );
        const saved = mockRepository.save.mock.calls[0][0];
        expect(effectivePlan(saved)).toBe(status === 'active' ? 'pro' : 'free');
      },
    );

    describe('checkout.session.completed with an existing subscription', () => {
      const checkoutEvent = (subscription: string) =>
        ({
          type: 'checkout.session.completed',
          data: {
            object: {
              id: 'cs_test_2',
              metadata: { userId, plan: 'business' },
              subscription,
              customer: 'cus_test123',
            },
          },
        }) as any;

      const stripeSubs: Record<string, any> = {};
      beforeEach(() => {
        for (const k of Object.keys(stripeSubs)) delete stripeSubs[k];
        mockStripe.subscriptions.retrieve.mockImplementation((id: string) =>
          stripeSubs[id]
            ? Promise.resolve(stripeSubs[id])
            : Promise.reject(
                Object.assign(new Error('No such subscription'), {
                  type: 'StripeInvalidRequestError',
                  code: 'resource_missing',
                }),
              ),
        );
      });

      it('keeps the tracked subscription and cancels the duplicate', async () => {
        stripeSubs.sub_test123 = { id: 'sub_test123', status: 'active' };
        stripeSubs.sub_dup = { id: 'sub_dup', status: 'active' };
        mockRepository.findOne.mockResolvedValue({ ...mockSubscription });
        const errorLog = jest
          .spyOn((service as any).logger, 'error')
          .mockImplementation(() => undefined);

        await service.handleWebhookEvent(checkoutEvent('sub_dup'));

        expect(mockRepository.save).not.toHaveBeenCalled();
        expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_dup');
        expect(errorLog).toHaveBeenCalledWith(
          expect.stringMatching(/kept=sub_test123 duplicate=sub_dup/),
        );
        // KK_OPS_NOTIFY_EMAIL is not set
        expect(mockEmailService.sendOpsNotification).not.toHaveBeenCalled();
      });

      it('tells KK_OPS_NOTIFY_EMAIL that the duplicate needs a refund', async () => {
        stripeSubs.sub_test123 = { id: 'sub_test123', status: 'active' };
        stripeSubs.sub_dup = { id: 'sub_dup', status: 'active' };
        mockRepository.findOne.mockResolvedValue({ ...mockSubscription });
        jest
          .spyOn((service as any).logger, 'error')
          .mockImplementation(() => undefined);
        jest.spyOn((service as any).configService, 'get').mockImplementation(
          ((key: string, fallback?: string) =>
            ({
              KK_OPS_NOTIFY_EMAIL: 'ops@example.com',
              KK_STRIPE_SECRET_KEY: 'sk_test_123',
            })[key] ?? fallback) as any,
        );

        await service.handleWebhookEvent(checkoutEvent('sub_dup'));

        expect(mockEmailService.sendOpsNotification).toHaveBeenCalledTimes(1);
        const [to, subject, text] =
          mockEmailService.sendOpsNotification.mock.calls[0];
        expect(to).toBe('ops@example.com');
        expect(subject).not.toContain(userId);
        expect(text).toContain(userId);
        expect(text).toContain('Kept: sub_test123');
        expect(text).toContain('Checkout session: cs_test_2');
        expect(text).toContain(
          'https://dashboard.stripe.com/test/subscriptions/sub_dup',
        );
      });

      it('cancels a second checkout while the first payment is still clearing', async () => {
        stripeSubs.sub_test123 = { id: 'sub_test123', status: 'incomplete' };
        stripeSubs.sub_dup = { id: 'sub_dup', status: 'active' };
        mockRepository.findOne.mockResolvedValue({
          ...mockSubscription,
          status: 'incomplete',
        });
        jest
          .spyOn((service as any).logger, 'error')
          .mockImplementation(() => undefined);

        await service.handleWebhookEvent(checkoutEvent('sub_dup'));

        expect(mockRepository.save).not.toHaveBeenCalled();
        expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_dup');
      });

      it('does not cancel twice when the event is redelivered', async () => {
        stripeSubs.sub_test123 = { id: 'sub_test123', status: 'active' };
        stripeSubs.sub_dup = { id: 'sub_dup', status: 'canceled' };
        mockRepository.findOne.mockResolvedValue({ ...mockSubscription });

        await service.handleWebhookEvent(checkoutEvent('sub_dup'));

        expect(mockRepository.save).not.toHaveBeenCalled();
        expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalled();
        expect(mockEmailService.sendOpsNotification).not.toHaveBeenCalled();
      });

      it('replaces the row when Stripe says the old subscription ended', async () => {
        // The old subscription's deleted event has not arrived yet.
        stripeSubs.sub_test123 = { id: 'sub_test123', status: 'canceled' };
        stripeSubs.sub_new = {
          id: 'sub_new',
          status: 'active',
          current_period_end: Math.floor(Date.now() / 1000) + 86400 * 30,
          cancel_at_period_end: false,
          cancel_at: null,
        };
        mockRepository.findOne.mockResolvedValue({ ...mockSubscription });

        await service.handleWebhookEvent(checkoutEvent('sub_new'));

        expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalled();
        expect(mockRepository.save).toHaveBeenCalledWith(
          expect.objectContaining({
            stripeSubscriptionId: 'sub_new',
            plan: 'business',
          }),
        );
      });

      it('replaces a canceled row without asking Stripe about it', async () => {
        stripeSubs.sub_new = {
          id: 'sub_new',
          status: 'active',
          current_period_end: Math.floor(Date.now() / 1000) + 86400 * 30,
          cancel_at_period_end: false,
          cancel_at: null,
        };
        mockRepository.findOne.mockResolvedValue({
          ...mockSubscription,
          status: 'canceled',
        });

        await service.handleWebhookEvent(checkoutEvent('sub_new'));

        expect(mockStripe.subscriptions.retrieve).not.toHaveBeenCalledWith(
          'sub_test123',
        );
        expect(mockRepository.save).toHaveBeenCalledWith(
          expect.objectContaining({ stripeSubscriptionId: 'sub_new' }),
        );
      });

      it('is a no-op when the same session is delivered again', async () => {
        mockRepository.findOne.mockResolvedValue({
          ...mockSubscription,
          stripeSubscriptionId: 'sub_dup',
          plan: 'business',
        });

        await service.handleWebhookEvent(checkoutEvent('sub_dup'));

        expect(mockRepository.save).not.toHaveBeenCalled();
        expect(mockStripe.subscriptions.retrieve).not.toHaveBeenCalled();
        expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalled();
      });
    });

    it('handles customer.subscription.updated', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockSubscription });

      await deliver({
        type: 'customer.subscription.updated',
        data: {
          object: {
            id: 'sub_test123',
            status: 'active',
            current_period_end: Math.floor(Date.now() / 1000) + 86400 * 30,
            cancel_at_period_end: true,
          },
        },
      } as any);

      expect(mockRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          cancelAtPeriodEnd: true,
        }),
      );
    });

    it('handles customer.subscription.deleted', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockSubscription });

      await service.handleWebhookEvent({
        type: 'customer.subscription.deleted',
        data: {
          object: { id: 'sub_test123' },
        },
      } as any);

      expect(mockRepository.update).toHaveBeenCalledWith(
        mockSubscription.id,
        expect.objectContaining({
          plan: 'free',
          status: 'canceled',
          stripeSubscriptionId: null,
        }),
      );
    });

    it('marks the organization before its subscription, for a redelivery', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        plan: 'business',
        organizationId: 'org-1',
      });
      jest
        .spyOn(service, 'queueDissolution')
        .mockRejectedValue(new Error('redis down'));

      // Stripe gets an error; the hourly recovery finds the marked organization
      await expect(
        service.handleWebhookEvent({
          type: 'customer.subscription.deleted',
          data: { object: { id: 'sub_test123' } },
        } as any),
      ).rejects.toThrow('redis down');
      expect(mockOrgRepo.update).toHaveBeenCalledWith('org-1', {
        status: 'dissolving',
      });
      expect(mockOrgRepo.update.mock.invocationCallOrder[0]).toBeLessThan(
        mockRepository.update.mock.invocationCallOrder[0],
      );
    });

    it('syncs plan from price ID on subscription.updated', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockSubscription });

      await deliver({
        type: 'customer.subscription.updated',
        data: {
          object: {
            id: 'sub_test123',
            status: 'active',
            items: {
              data: [
                {
                  current_period_end:
                    Math.floor(Date.now() / 1000) + 86400 * 30,
                  price: { id: 'price_business_month' },
                },
              ],
            },
            cancel_at_period_end: false,
          },
        },
      } as any);

      expect(mockRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          plan: 'business',
        }),
      );
    });
  });

  describe('resolveTiers', () => {
    it('resolves many owners in one query, org plan first, legacy ids mapped', async () => {
      const qb = {
        leftJoin: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        setParameters: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([
          { id: 'a', plan: 'business' },
          { id: 'b', plan: null },
          { id: 'c', plan: 'starter' },
        ]),
      };
      mockUserRepo.createQueryBuilder = jest.fn(() => qb);

      const tiers = await service.resolveTiers(['a', 'b', 'c', 'a']);

      expect(tiers).toEqual(
        new Map([
          ['a', 'business'],
          ['b', 'free'],
          ['c', 'pro'],
        ]),
      );
      expect(mockUserRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
      expect(qb.where).toHaveBeenCalledWith('u.id IN (:...ids)', {
        ids: ['a', 'b', 'c'],
      });
      expect(qb.addSelect.mock.calls[0][0]).toContain(
        'CASE WHEN u."organizationId" IS NOT NULL THEN s_org.plan',
      );
    });

    it('skips the query for no users', async () => {
      mockUserRepo.createQueryBuilder = jest.fn();
      await expect(service.resolveTiers([])).resolves.toEqual(new Map());
      expect(mockUserRepo.createQueryBuilder).not.toHaveBeenCalled();
    });
  });

  describe('legacy plan ids (starter, team)', () => {
    const updated = (priceId?: string) =>
      ({
        type: 'customer.subscription.updated',
        data: {
          object: {
            id: 'sub_test123',
            status: 'active',
            items: {
              data: [
                {
                  current_period_end:
                    Math.floor(Date.now() / 1000) + 86400 * 30,
                  ...(priceId ? { price: { id: priceId } } : {}),
                },
              ],
            },
            cancel_at_period_end: false,
          },
        },
      }) as any;

    it('maps the Pro price to pro', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockSubscription });
      await deliver(updated('price_pro_month'));
      expect(mockRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({ plan: 'pro' }),
      );
    });

    it('stores pro for a checkout opened before the rename', async () => {
      mockStripe.subscriptions.retrieve.mockResolvedValue({
        current_period_end: Math.floor(Date.now() / 1000) + 86400 * 30,
        cancel_at_period_end: false,
      });
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        stripeSubscriptionId: null,
        plan: 'free',
      });
      await service.handleWebhookEvent({
        type: 'checkout.session.completed',
        data: {
          object: {
            metadata: { userId, plan: 'starter' },
            subscription: 'sub_new123',
            customer: 'cus_test123',
          },
        },
      } as any);
      expect(mockRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({ plan: 'pro' }),
      );
    });

    it('rewrites a legacy row and keeps its organization', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        plan: 'team',
        organizationId: 'org-1',
      });
      const dissolve = jest
        .spyOn(service, 'queueDissolution')
        .mockResolvedValue(undefined);
      await deliver(updated('price_unknown'));
      expect(mockRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({ plan: 'business' }),
      );
      expect(dissolve).not.toHaveBeenCalled();
    });

    it('warns about a price it does not know and keeps the plan', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockSubscription });
      const warn = jest
        .spyOn((service as any).logger, 'warn')
        .mockImplementation(() => undefined);
      await deliver(updated('price_team_456'));
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /unrecognized price price_team_456; kept plan pro/,
        ),
      );
      expect(mockRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({ plan: 'pro' }),
      );
    });

    it('reads a legacy row as its replacement plan for limits', async () => {
      mockUserRepo.findOne.mockResolvedValue({ id: userId });
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        plan: 'starter',
        status: 'active',
      });
      await expect(service.resolveUserTier(userId)).resolves.toBe('pro');
    });
  });

  describe('failed payments', () => {
    const invoice = (subscription = 'sub_test123') => ({
      customer: 'cus_test123',
      parent: { subscription_details: { subscription } },
    });
    const event = (type: string, object: unknown) =>
      ({ type, data: { object } }) as any;

    beforeEach(() => {
      mockUserRepo.findOne.mockResolvedValue({
        id: userId,
        email: 'owner@example.com',
        username: 'owner',
      });
    });

    it('marks the subscription past_due and starts the grace period once', async () => {
      const sub = { ...mockSubscription, pastDueSince: null };
      mockRepository.findOne.mockResolvedValue(sub);

      const before = Date.now();
      await deliver(event('invoice.payment_failed', invoice()));

      expect(mockRepository.findOne).toHaveBeenCalledWith({
        where: { stripeSubscriptionId: 'sub_test123' },
      });
      expect(mockRepository.update).toHaveBeenCalledWith(
        { id: 'sub-uuid-1', pastDueSince: expect.anything() },
        { pastDueSince: expect.any(Date) },
      );
      const saved = mockRepository.save.mock.calls[0][0];
      expect(saved.status).toBe('past_due');
      expect(saved.pastDueSince.getTime()).toBeGreaterThanOrEqual(before);

      expect(mockEmailService.sendPaymentFailed).toHaveBeenCalledTimes(1);
      const ctx = mockEmailService.sendPaymentFailed.mock.calls[0][0];
      expect(ctx).toMatchObject({
        userId,
        email: 'owner@example.com',
        username: 'owner',
        plan: 'pro',
      });
      expect(ctx.graceEndsAt.getTime() - saved.pastDueSince.getTime()).toBe(
        14 * 24 * 60 * 60 * 1000,
      );
    });

    it('does not move pastDueSince or email again on later failures', async () => {
      const first = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        status: 'past_due',
        pastDueSince: first,
      });

      await deliver(event('invoice.payment_failed', invoice()));

      expect(mockRepository.update).not.toHaveBeenCalled();
      expect(mockRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'past_due', pastDueSince: first }),
      );
      expect(mockEmailService.sendPaymentFailed).not.toHaveBeenCalled();
    });

    it('sends one email when subscription.updated wins the race', async () => {
      // Both webhooks loaded the row before either stamped it; the
      // conditional update only succeeds for one of them.
      const stamped = new Date();
      mockRepository.findOne
        .mockResolvedValueOnce({ ...mockSubscription, pastDueSince: null })
        .mockResolvedValueOnce({ ...mockSubscription, pastDueSince: stamped });
      mockRepository.update.mockResolvedValueOnce({ affected: 0 });

      await deliver(event('invoice.payment_failed', invoice()));

      expect(mockRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({ pastDueSince: stamped }),
      );
      expect(mockEmailService.sendPaymentFailed).not.toHaveBeenCalled();
    });

    it('starts the grace period from subscription.updated too', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        pastDueSince: null,
      });

      await deliver(
        event('customer.subscription.updated', {
          id: 'sub_test123',
          status: 'past_due',
          cancel_at_period_end: false,
          cancel_at: null,
        }),
      );

      expect(mockRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'past_due',
          pastDueSince: expect.any(Date),
        }),
      );
      expect(mockEmailService.sendPaymentFailed).toHaveBeenCalledTimes(1);
    });

    it('emails the org owner for an org subscription', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        userId: null,
        organizationId: 'org-1',
        plan: 'business',
        pastDueSince: null,
      });
      mockOrgRepo.findOne.mockResolvedValue({
        id: 'org-1',
        name: 'Acme',
        ownerId: 'owner-1',
      });
      mockUserRepo.findOne.mockResolvedValue({
        id: 'owner-1',
        email: 'boss@example.com',
        username: 'boss',
      });

      await deliver(event('invoice.payment_failed', invoice()));

      expect(mockUserRepo.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'owner-1' } }),
      );
      expect(mockEmailService.sendPaymentFailed).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'owner-1',
          email: 'boss@example.com',
          plan: 'business',
          organizationName: 'Acme',
        }),
      );
    });

    it('reads the subscription from older invoice payloads', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        pastDueSince: null,
      });

      await deliver(
        event('invoice.payment_failed', {
          customer: 'cus_test123',
          subscription: 'sub_test123',
        }),
      );

      expect(mockRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'past_due' }),
      );
    });

    it('ignores failed one-off invoices', async () => {
      await deliver(
        event('invoice.payment_failed', { customer: 'cus_test123' }),
      );

      expect(mockRepository.findOne).not.toHaveBeenCalled();
      expect(mockRepository.save).not.toHaveBeenCalled();
      expect(mockEmailService.sendPaymentFailed).not.toHaveBeenCalled();
    });

    it('does not reopen the grace period for an unpaid subscription', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        status: 'unpaid',
        pastDueSince: null,
      });

      await deliver(event('invoice.payment_failed', invoice()));

      expect(mockRepository.save).not.toHaveBeenCalled();
      expect(mockEmailService.sendPaymentFailed).not.toHaveBeenCalled();
    });

    it('keeps the webhook working when the email fails', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        pastDueSince: null,
      });
      mockEmailService.sendPaymentFailed.mockRejectedValueOnce(
        new Error('smtp down'),
      );

      await expect(
        deliver(event('invoice.payment_failed', invoice())),
      ).resolves.toBeUndefined();
    });

    it('clears the grace period when the invoice is paid', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        status: 'past_due',
        pastDueSince: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
      });

      await deliver(event('invoice.paid', invoice()));

      expect(mockRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'active', pastDueSince: null }),
      );
    });

    it('leaves an active subscription alone on invoice.paid', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockSubscription });

      await deliver(event('invoice.paid', invoice()));

      expect(mockRepository.save).not.toHaveBeenCalled();
    });

    it('clears the grace period when the subscription is active again', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        status: 'past_due',
        pastDueSince: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
      });

      await deliver(
        event('customer.subscription.updated', {
          id: 'sub_test123',
          status: 'active',
          cancel_at_period_end: false,
          cancel_at: null,
        }),
      );

      expect(mockRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'active', pastDueSince: null }),
      );
    });

    it('keeps pastDueSince when the subscription becomes unpaid', async () => {
      const first = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        status: 'past_due',
        pastDueSince: first,
      });

      await deliver(
        event('customer.subscription.updated', {
          id: 'sub_test123',
          status: 'unpaid',
          cancel_at_period_end: false,
          cancel_at: null,
        }),
      );

      const saved = mockRepository.save.mock.calls[0][0];
      expect(saved).toMatchObject({ status: 'unpaid', pastDueSince: first });
      // The row the webhook saved now resolves to Free.
      mockRepository.findOne.mockResolvedValue(saved);
      expect(await service.resolveUserTier(userId)).toBe('free');
    });

    it('downgrades and clears the grace period when Stripe deletes the subscription', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        status: 'past_due',
        pastDueSince: new Date(),
      });

      await deliver(
        event('customer.subscription.deleted', { id: 'sub_test123' }),
      );

      expect(mockRepository.update).toHaveBeenCalledWith(
        mockSubscription.id,
        expect.objectContaining({
          plan: 'free',
          status: 'canceled',
          pastDueSince: null,
        }),
      );
    });

    describe('events that arrive late', () => {
      const pastDue = {
        id: 'sub_test123',
        status: 'past_due',
        cancel_at_period_end: false,
        cancel_at: null,
      };
      const active = { ...pastDue, status: 'active' };

      it.each([
        ['customer.subscription.updated', pastDue],
        ['invoice.payment_failed', invoice()],
      ])(
        '%s from before the payment does not undo it',
        async (type, object) => {
          mockRepository.findOne.mockResolvedValue({
            ...mockSubscription,
            pastDueSince: null,
          });

          await deliver(event(type, object), active);

          for (const [saved] of mockRepository.save.mock.calls) {
            expect(saved).toMatchObject({
              status: 'active',
              pastDueSince: null,
            });
          }
          expect(mockRepository.update).not.toHaveBeenCalled();
          expect(mockEmailService.sendPaymentFailed).not.toHaveBeenCalled();
        },
      );

      it('invoice.paid does not end the grace period while Stripe is still owed', async () => {
        mockRepository.findOne.mockResolvedValue({
          ...mockSubscription,
          status: 'past_due',
          pastDueSince: new Date(),
        });

        await deliver(event('invoice.paid', invoice()), pastDue);

        expect(mockRepository.save).not.toHaveBeenCalled();
      });

      it('handles events for one subscription one after the other', async () => {
        const row = { ...mockSubscription, pastDueSince: null };
        mockRepository.findOne.mockImplementation(() =>
          Promise.resolve({ ...row }),
        );
        mockRepository.save.mockImplementation((saved) =>
          Promise.resolve(Object.assign(row, saved)),
        );
        // The first handler reads Stripe before the payment, but slowly.
        mockStripe.subscriptions.retrieve
          .mockReset()
          .mockImplementationOnce(
            () =>
              new Promise((resolve) => setTimeout(() => resolve(pastDue), 20)),
          )
          .mockResolvedValue(active);

        await Promise.all([
          service.handleWebhookEvent(
            event('customer.subscription.updated', pastDue),
          ),
          service.handleWebhookEvent(event('invoice.paid', invoice())),
        ]);

        expect(row).toMatchObject({ status: 'active', pastDueSince: null });
      });

      it('fails when Stripe cannot be reached, so Stripe sends the event again', async () => {
        mockStripe.subscriptions.retrieve
          .mockReset()
          .mockRejectedValueOnce(new Error('connection reset'))
          .mockResolvedValue(active);
        mockRepository.findOne.mockResolvedValue({
          ...mockSubscription,
          status: 'past_due',
          pastDueSince: new Date(),
        });
        const paid = event('invoice.paid', invoice());

        await expect(service.handleWebhookEvent(paid)).rejects.toThrow(
          'connection reset',
        );
        expect(mockRepository.save).not.toHaveBeenCalled();

        await service.handleWebhookEvent(paid);
        expect(mockRepository.save).toHaveBeenCalledWith(
          expect.objectContaining({ status: 'active' }),
        );
      });
    });
  });

  describe('previewUpgrade', () => {
    it('throws NotFoundException when no subscription exists', async () => {
      mockRepository.findOne.mockResolvedValue(null);
      await expect(service.previewUpgrade(userId, 'business')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('throws BadRequestException when subscription is not active', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        status: 'past_due',
      });
      await expect(service.previewUpgrade(userId, 'business')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('throws BadRequestException when target plan is not higher', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        plan: 'business',
      });
      await expect(service.previewUpgrade(userId, 'pro')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('throws BadRequestException for same plan', async () => {
      mockRepository.findOne.mockResolvedValue(mockSubscription);
      await expect(service.previewUpgrade(userId, 'pro')).rejects.toThrow(
        BadRequestException,
      );
    });

    const monthlyPro = {
      id: 'si_item1',
      price: {
        id: 'price_pro_month',
        unit_amount: 2900,
        recurring: { interval: 'month' },
      },
    };
    const yearlyPro = {
      id: 'si_item1',
      price: {
        id: 'price_pro_year',
        unit_amount: 29000,
        recurring: { interval: 'year' },
      },
    };

    it('previews the prorated amount Stripe will charge, keeping the interval', async () => {
      mockRepository.findOne.mockResolvedValue(mockSubscription);
      mockStripe.subscriptions.retrieve.mockResolvedValue({
        items: { data: [monthlyPro] },
      });
      mockStripe.invoices.createPreview.mockResolvedValue({
        amount_due: 6000,
        currency: 'usd',
      });

      const result = await service.previewUpgrade(userId, 'business');
      expect(result).toEqual({
        immediateAmountCents: 6000,
        currency: 'usd',
        targetPlan: 'business',
        targetInterval: 'month',
        currentPeriodEnd: mockSubscription.currentPeriodEnd!.toISOString(),
        prorationDate: expect.any(Number),
        cancelsScheduledChange: false,
      });
      expect(mockStripe.invoices.createPreview).toHaveBeenCalledWith({
        customer: 'cus_test123',
        subscription: 'sub_test123',
        subscription_details: {
          items: [{ id: 'si_item1', price: 'price_business_month' }],
          proration_behavior: 'always_invoice',
          proration_date: result.prorationDate,
        },
      });
    });

    it('keeps a yearly subscription yearly', async () => {
      mockRepository.findOne.mockResolvedValue(mockSubscription);
      mockStripe.subscriptions.retrieve.mockResolvedValue({
        items: { data: [yearlyPro] },
      });
      mockStripe.invoices.createPreview.mockResolvedValue({
        amount_due: 60000,
        currency: 'usd',
      });

      const result = await service.previewUpgrade(userId, 'business');
      expect(result).toMatchObject({
        immediateAmountCents: 60000,
        targetInterval: 'year',
      });
      expect(
        mockStripe.invoices.createPreview.mock.calls[0][0].subscription_details
          .items[0].price,
      ).toBe('price_business_year');
    });

    it('asks Stripe for the prorated amount when the interval changes', async () => {
      mockRepository.findOne.mockResolvedValue(mockSubscription);
      mockStripe.subscriptions.retrieve.mockResolvedValue({
        items: { data: [monthlyPro] },
      });
      mockStripe.invoices.createPreview.mockResolvedValue({
        amount_due: 147100,
        currency: 'usd',
      });

      const result = await service.previewUpgrade(userId, 'business', 'year');
      expect(result).toMatchObject({
        immediateAmountCents: 147100,
        targetPlan: 'business',
        targetInterval: 'year',
      });
      expect(mockStripe.invoices.createPreview).toHaveBeenCalledWith({
        customer: 'cus_test123',
        subscription: 'sub_test123',
        subscription_details: {
          items: [{ id: 'si_item1', price: 'price_business_year' }],
          proration_behavior: 'always_invoice',
          billing_cycle_anchor: 'now',
          proration_date: result.prorationDate,
        },
      });
      // The new yearly period starts now
      const end = new Date(result.currentPeriodEnd).getTime();
      expect(end - Date.now()).toBeGreaterThan(360 * 86_400_000);
    });
  });

  describe('upgradeSubscription', () => {
    it('throws NotFoundException when no subscription exists', async () => {
      mockRepository.findOne.mockResolvedValue(null);
      await expect(
        service.upgradeSubscription(userId, 'business'),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws BadRequestException when target plan is not higher', async () => {
      mockRepository.findOne.mockResolvedValue(mockSubscription);
      await expect(service.upgradeSubscription(userId, 'pro')).rejects.toThrow(
        BadRequestException,
      );
    });

    const monthlyItem = {
      items: {
        data: [
          {
            id: 'si_item1',
            price: {
              id: 'price_pro_month',
              unit_amount: 2900,
              recurring: { interval: 'month' },
            },
          },
        ],
      },
    };

    it('upgrades through Stripe proration, paid before anything changes', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockSubscription });
      mockStripe.subscriptions.retrieve.mockResolvedValue(monthlyItem);
      const periodEnd = Math.floor(Date.now() / 1000) + 20 * 86400;
      mockStripe.subscriptions.update.mockResolvedValue({
        items: { data: [{ current_period_end: periodEnd }] },
      });

      const result = await service.upgradeSubscription(userId, 'business');

      expect(result).toMatchObject({ plan: 'business', interval: 'month' });
      expect(mockStripe.subscriptions.update).toHaveBeenCalledWith(
        'sub_test123',
        {
          items: [{ id: 'si_item1', price: 'price_business_month' }],
          proration_behavior: 'always_invoice',
          payment_behavior: 'error_if_incomplete',
        },
        {
          idempotencyKey: expect.stringMatching(
            /^upgrade-sub-uuid-1-[0-9a-f-]{36}$/,
          ),
        },
      );
      // No separate charge: Stripe's prorated invoice is the payment
      expect(mockStripe.invoiceItems.create).not.toHaveBeenCalled();
      expect(mockStripe.invoices.create).not.toHaveBeenCalled();
      expect(mockRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({ plan: 'business', billingInterval: 'month' }),
      );
    });

    describe('with a cancellation pending', () => {
      const periodEnd = Math.floor(Date.now() / 1000) + 20 * 86400;
      const canceling = { ...mockSubscription, cancelAtPeriodEnd: true };
      const upgraded = {
        items: { data: [{ current_period_end: periodEnd }] },
        cancel_at_period_end: false,
        cancel_at: null,
      };

      // The portal sets one or the other, depending on the billing mode
      it.each([
        [
          'cancel_at_period_end',
          { cancel_at_period_end: true, cancel_at: periodEnd },
          { cancel_at_period_end: false },
        ],
        [
          'cancel_at',
          { cancel_at_period_end: false, cancel_at: periodEnd },
          { cancel_at: '' },
        ],
      ])(
        'clears %s in the same update as the upgrade',
        async (_name, pending, cleared) => {
          mockRepository.findOne.mockResolvedValue({ ...canceling });
          mockStripe.subscriptions.retrieve.mockResolvedValue({
            ...monthlyItem,
            ...pending,
          });
          mockStripe.subscriptions.update.mockResolvedValue(upgraded);

          const result = await service.upgradeSubscription(userId, 'business');

          expect(mockStripe.subscriptions.update).toHaveBeenCalledTimes(1);
          expect(mockStripe.subscriptions.update.mock.calls[0][1]).toEqual({
            items: [{ id: 'si_item1', price: 'price_business_month' }],
            proration_behavior: 'always_invoice',
            payment_behavior: 'error_if_incomplete',
            ...cleared,
          });
          expect(mockRepository.save).toHaveBeenCalledWith(
            expect.objectContaining({
              plan: 'business',
              cancelAtPeriodEnd: false,
            }),
          );
          expect(result.cancelAtPeriodEnd).toBe(false);
        },
      );

      it('previews the same change', async () => {
        mockRepository.findOne.mockResolvedValue({ ...canceling });
        mockStripe.subscriptions.retrieve.mockResolvedValue({
          ...monthlyItem,
          cancel_at_period_end: false,
          cancel_at: periodEnd,
        });
        mockStripe.invoices.createPreview.mockResolvedValue({
          amount_due: 6000,
          currency: 'usd',
        });

        await service.previewUpgrade(userId, 'business');

        expect(
          mockStripe.invoices.createPreview.mock.calls[0][0]
            .subscription_details,
        ).toMatchObject({ cancel_at: '' });
      });

      it('keeps the cancellation when the payment fails', async () => {
        mockRepository.findOne.mockResolvedValue({ ...canceling });
        mockStripe.subscriptions.retrieve.mockResolvedValue({
          ...monthlyItem,
          cancel_at_period_end: true,
          cancel_at: periodEnd,
        });
        mockStripe.subscriptions.update.mockRejectedValue(
          Object.assign(new Error('Your card was declined.'), {
            type: 'StripeCardError',
          }),
        );

        const err = await service
          .upgradeSubscription(userId, 'business')
          .catch((e) => e);

        expect(err.getStatus()).toBe(402);
        // One all-or-nothing update carries the resume, and the row is kept
        expect(mockStripe.subscriptions.update).toHaveBeenCalledTimes(1);
        expect(mockStripe.subscriptions.update.mock.calls[0][1]).toMatchObject({
          cancel_at_period_end: false,
          payment_behavior: 'error_if_incomplete',
        });
        expect(mockRepository.save).not.toHaveBeenCalled();
      });
    });

    it('leaves the plan and price unchanged when the card is declined', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockSubscription });
      mockStripe.subscriptions.retrieve.mockResolvedValue(monthlyItem);
      mockStripe.subscriptions.update.mockRejectedValue(
        Object.assign(new Error('Your card was declined.'), {
          type: 'StripeCardError',
          code: 'card_declined',
        }),
      );

      const err = await service
        .upgradeSubscription(userId, 'business')
        .catch((e) => e);

      expect(err.getStatus()).toBe(402);
      expect(err.getResponse().message).toBe(
        "The payment for the upgrade didn't go through: Your card was declined. Your plan hasn't changed.",
      );
      // error_if_incomplete: Stripe applied nothing, and neither do we
      expect(mockRepository.save).not.toHaveBeenCalled();
    });

    it('charges correctly when retried after a declined card', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockSubscription });
      mockStripe.subscriptions.retrieve.mockResolvedValue(monthlyItem);
      mockStripe.subscriptions.update
        .mockRejectedValueOnce(
          Object.assign(new Error('Your card was declined.'), {
            type: 'StripeCardError',
          }),
        )
        .mockResolvedValueOnce({
          items: { data: [{ current_period_end: 2_000_000_000 }] },
        });

      await expect(
        service.upgradeSubscription(userId, 'business'),
      ).rejects.toMatchObject({ status: 402 });
      await expect(
        service.upgradeSubscription(userId, 'business'),
      ).resolves.toMatchObject({ plan: 'business' });

      const [first, second] = mockStripe.subscriptions.update.mock.calls;
      // The same change, under a new idempotency key, so Stripe doesn't
      // replay the declined attempt
      expect(second[1]).toEqual(first[1]);
      expect(second[2].idempotencyKey).not.toBe(first[2].idempotencyKey);
      expect(mockRepository.save).toHaveBeenCalledTimes(1);
    });

    it('treats any 402 from Stripe as a payment that did not go through', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockSubscription });
      mockStripe.subscriptions.retrieve.mockResolvedValue(monthlyItem);
      mockStripe.subscriptions.update.mockRejectedValue(
        Object.assign(
          new Error('This customer has no attached payment source.'),
          {
            type: 'StripeInvalidRequestError',
            statusCode: 402,
          },
        ),
      );
      const err = await service
        .upgradeSubscription(userId, 'business')
        .catch((e) => e);
      expect(err.getStatus()).toBe(402);
      expect(err.getResponse().message).toMatch(/Your plan hasn't changed\.$/);
      expect(mockRepository.save).not.toHaveBeenCalled();
    });

    it('sends a payment that needs the bank to the billing portal', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockSubscription });
      mockStripe.subscriptions.retrieve.mockResolvedValue(monthlyItem);
      mockStripe.subscriptions.update.mockRejectedValue(
        Object.assign(new Error('requires action'), {
          type: 'StripeCardError',
          statusCode: 402,
          code: 'subscription_payment_intent_requires_action',
        }),
      );
      const err = await service
        .upgradeSubscription(userId, 'business')
        .catch((e) => e);
      expect(err.getStatus()).toBe(402);
      expect(err.getResponse().message).toMatch(/billing portal/);
      expect(mockRepository.save).not.toHaveBeenCalled();
    });

    it('prorates from the time the preview showed', async () => {
      // A fresh Pro row each time: a successful upgrade changes the row
      mockRepository.findOne.mockImplementation(async () => ({
        ...mockSubscription,
      }));
      mockStripe.subscriptions.retrieve.mockResolvedValue(monthlyItem);
      mockStripe.invoices.createPreview.mockResolvedValue({
        amount_due: 6000,
        currency: 'usd',
      });
      mockStripe.subscriptions.update.mockResolvedValue({
        items: { data: [{ current_period_end: 2_000_000_000 }] },
      });

      const preview = await service.previewUpgrade(userId, 'business');
      expect(
        mockStripe.invoices.createPreview.mock.calls[0][0].subscription_details
          .proration_date,
      ).toBe(preview.prorationDate);

      await service.upgradeSubscription(
        userId,
        'business',
        undefined,
        preview.prorationDate,
      );
      expect(
        mockStripe.subscriptions.update.mock.calls[0][1].proration_date,
      ).toBe(preview.prorationDate);

      // A stale or future time is ignored: Stripe prorates from now
      for (const stale of [
        preview.prorationDate - 2 * 3600,
        preview.prorationDate + 3600,
      ]) {
        mockStripe.subscriptions.update.mockClear();
        await service.upgradeSubscription(userId, 'business', undefined, stale);
        expect(
          mockStripe.subscriptions.update.mock.calls[0][1].proration_date,
        ).toBeUndefined();
      }
    });

    describe('with a change scheduled in the portal', () => {
      const scheduled = {
        ...monthlyItem,
        schedule: 'sub_sched_1',
      };
      const order: string[] = [];

      beforeEach(() => {
        order.length = 0;
        mockStripe.subscriptions.retrieve.mockResolvedValue(scheduled);
        mockStripe.subscriptionSchedules.release.mockImplementation(
          async () => {
            order.push('release');
            return {};
          },
        );
      });

      it('says in the preview that the scheduled change will be canceled', async () => {
        mockRepository.findOne.mockResolvedValue({ ...mockSubscription });
        mockStripe.invoices.createPreview.mockResolvedValue({
          amount_due: 6000,
          currency: 'usd',
        });
        const preview = await service.previewUpgrade(userId, 'business');
        expect(preview.cancelsScheduledChange).toBe(true);
        // A preview changes nothing
        expect(mockStripe.subscriptionSchedules.release).not.toHaveBeenCalled();
      });

      it('releases the schedule, then upgrades, so the upgrade is final', async () => {
        mockRepository.findOne.mockResolvedValue({ ...mockSubscription });
        mockStripe.subscriptions.update.mockImplementation(async () => {
          order.push('update');
          return { items: { data: [{ current_period_end: 2_000_000_000 }] } };
        });

        await expect(
          service.upgradeSubscription(userId, 'business'),
        ).resolves.toMatchObject({ plan: 'business' });
        expect(mockStripe.subscriptionSchedules.release).toHaveBeenCalledWith(
          'sub_sched_1',
        );
        expect(order).toEqual(['release', 'update']);
      });

      it('says the scheduled change is gone when the payment then fails', async () => {
        mockRepository.findOne.mockResolvedValue({ ...mockSubscription });
        mockStripe.subscriptions.update.mockRejectedValue(
          Object.assign(new Error('Your card was declined.'), {
            type: 'StripeCardError',
            statusCode: 402,
          }),
        );
        const warn = jest
          .spyOn((service as any).logger, 'warn')
          .mockImplementation(() => undefined);

        const err = await service
          .upgradeSubscription(userId, 'business')
          .catch((e) => e);

        expect(err.getStatus()).toBe(402);
        expect(err.getResponse().message).toBe(
          "The payment for the upgrade didn't go through: Your card was declined. Your plan hasn't changed. The change that was scheduled for the end of your billing period was canceled.",
        );
        expect(warn).toHaveBeenCalledWith(
          expect.stringMatching(/after releasing schedule sub_sched_1/),
        );
        expect(mockRepository.save).not.toHaveBeenCalled();
      });

      it('leaves the schedule alone when the upgrade is refused before Stripe', async () => {
        mockRepository.findOne.mockResolvedValue({ ...mockSubscription });
        await expect(
          service.upgradeSubscription(userId, 'enterprise'),
        ).rejects.toThrow(BadRequestException);
        await expect(
          service.upgradeSubscription(userId, 'pro'),
        ).rejects.toThrow(BadRequestException);
        expect(mockStripe.subscriptionSchedules.release).not.toHaveBeenCalled();
      });

      it('refuses the portal interval switch while a change is scheduled', async () => {
        mockRepository.findOne.mockResolvedValue({ ...mockSubscription });
        await expect(
          service.createPortalSession(userId, 'switch_interval'),
        ).rejects.toThrow(ConflictException);
        expect(mockStripe.billingPortal.sessions.create).not.toHaveBeenCalled();
        expect(mockStripe.subscriptionSchedules.release).not.toHaveBeenCalled();
      });
    });

    it('starts a new period when moving to yearly', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockSubscription });
      mockStripe.subscriptions.retrieve.mockResolvedValue(monthlyItem);
      const periodEnd = Math.floor(Date.now() / 1000) + 365 * 86400;
      mockStripe.subscriptions.update.mockResolvedValue({
        current_period_end: periodEnd,
        items: { data: [{ current_period_end: periodEnd }] },
      });

      const result = await service.upgradeSubscription(
        userId,
        'business',
        'year',
      );

      expect(mockStripe.subscriptions.update).toHaveBeenCalledWith(
        'sub_test123',
        {
          items: [{ id: 'si_item1', price: 'price_business_year' }],
          proration_behavior: 'always_invoice',
          billing_cycle_anchor: 'now',
          payment_behavior: 'error_if_incomplete',
        },
        { idempotencyKey: expect.any(String) },
      );
      expect(result).toMatchObject({ plan: 'business', interval: 'year' });
      expect(result.currentPeriodEnd).toBe(
        new Date(periodEnd * 1000).toISOString(),
      );
      expect(mockRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({ plan: 'business', billingInterval: 'year' }),
      );
    });

    it('refuses an interval with no price', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockSubscription });
      mockStripe.subscriptions.retrieve.mockResolvedValue({
        items: {
          data: [{ id: 'si_item1', price: { id: 'price_pro_month' } }],
        },
      });
      // Enterprise has no Stripe price at all
      await expect(
        service.upgradeSubscription(userId, 'enterprise', 'year'),
      ).rejects.toThrow('The Enterprise plan is not available for purchase');
    });
  });

  describe('plans without their own price', () => {
    const withPrices = (env: Record<string, string>) =>
      new BillingService(
        mockRepository as any,
        mockUserRepo as any,
        mockOrgRepo as any,
        {} as any,
        {
          get: (key: string, d?: string) =>
            ({ KK_STRIPE_SECRET_KEY: 'sk_test_123', ...env })[key] ?? d,
        } as any,
        mockEmailService as any,
      );

    it('does not sell Business at the old Team price', async () => {
      const svc = withPrices({
        KK_STRIPE_PRICE_PRO_MONTHLY: 'price_pro_month',
        KK_STRIPE_PRICE_TEAM: 'price_team_456',
      });
      await expect(
        svc.createCheckoutSession(userId, 'a@example.com', 'business'),
      ).rejects.toThrow('The Business plan is not available for purchase');
      expect(svc.purchasablePlans()).toEqual([
        { plan: 'pro', intervals: ['month'] },
      ]);
    });

    it('answers a clear 400 for a yearly checkout without a yearly price', async () => {
      const svc = withPrices({
        KK_STRIPE_PRICE_PRO_MONTHLY: 'price_pro_month',
      });
      await expect(
        svc.createCheckoutSession(userId, 'a@example.com', 'pro', 'year'),
      ).rejects.toThrow('Yearly billing for the Pro plan is not available yet');
    });
  });

  describe('annual billing', () => {
    it('opens a yearly checkout with the yearly price', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        stripeSubscriptionId: null,
        plan: 'free',
      });
      mockStripe.checkout.sessions.create.mockResolvedValue({
        url: 'https://checkout.stripe.com/y',
      });

      await service.createCheckoutSession(
        userId,
        'test@example.com',
        'business',
        'year',
      );

      expect(mockStripe.checkout.sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          line_items: [{ price: 'price_business_year', quantity: 1 }],
          metadata: expect.objectContaining({
            plan: 'business',
            interval: 'year',
          }),
        }),
        {
          idempotencyKey: expect.stringMatching(
            new RegExp(`^checkout-user-${userId}-business-year-\\d+$`),
          ),
        },
      );
    });

    it('stores the plan and interval from the paid price on checkout', async () => {
      mockStripe.subscriptions.retrieve.mockResolvedValue({
        current_period_end: Math.floor(Date.now() / 1000) + 86400 * 365,
        cancel_at_period_end: false,
        cancel_at: null,
        items: { data: [{ price: { id: 'price_pro_year' } }] },
      });
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        stripeSubscriptionId: null,
        plan: 'free',
      });

      await service.handleWebhookEvent({
        type: 'checkout.session.completed',
        data: {
          object: {
            metadata: { userId, plan: 'pro', interval: 'year' },
            subscription: 'sub_new',
            customer: 'cus_test123',
          },
        },
      } as any);

      expect(mockRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({ plan: 'pro', billingInterval: 'year' }),
      );
    });

    it('follows a switch to yearly made in the portal', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockSubscription });

      await deliver({
        type: 'customer.subscription.updated',
        data: {
          object: {
            id: 'sub_test123',
            status: 'active',
            items: {
              data: [
                {
                  current_period_end:
                    Math.floor(Date.now() / 1000) + 86400 * 365,
                  price: { id: 'price_business_year' },
                },
              ],
            },
            cancel_at_period_end: false,
            cancel_at: null,
          },
        },
      } as any);

      expect(mockRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          plan: 'business',
          billingInterval: 'year',
        }),
      );
    });

    it('opens the portal on confirming the switch to yearly', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockSubscription });
      mockStripe.subscriptions.retrieve.mockResolvedValue({
        items: {
          data: [{ id: 'si_item1', price: { id: 'price_pro_month' } }],
        },
      });
      mockStripe.billingPortal.sessions.create.mockResolvedValue({
        url: 'https://billing.stripe.com/flow',
      });

      await expect(
        service.createPortalSession(userId, 'switch_interval'),
      ).resolves.toBe('https://billing.stripe.com/flow');
      expect(mockStripe.billingPortal.sessions.create).toHaveBeenCalledWith({
        customer: 'cus_test123',
        return_url: 'https://app.krakenkey.io/dashboard/billing',
        flow_data: {
          type: 'subscription_update_confirm',
          subscription_update_confirm: {
            subscription: 'sub_test123',
            items: [{ id: 'si_item1', price: 'price_pro_year', quantity: 1 }],
          },
          after_completion: {
            type: 'redirect',
            redirect: {
              return_url: 'https://app.krakenkey.io/dashboard/billing',
            },
          },
        },
      });
    });

    it('switches yearly back to monthly', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockSubscription });
      mockStripe.subscriptions.retrieve.mockResolvedValue({
        items: { data: [{ id: 'si_item1', price: { id: 'price_pro_year' } }] },
      });
      mockStripe.billingPortal.sessions.create.mockResolvedValue({ url: 'u' });

      await service.createPortalSession(userId, 'switch_interval');
      const params = mockStripe.billingPortal.sessions.create.mock.calls[0][0];
      expect(params.flow_data.subscription_update_confirm.items[0].price).toBe(
        'price_pro_month',
      );
    });

    it('refuses a switch for an account without a subscription', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        stripeSubscriptionId: null,
        plan: 'free',
      });
      await expect(
        service.createPortalSession(userId, 'switch_interval'),
      ).rejects.toThrow(BadRequestException);
      expect(mockStripe.billingPortal.sessions.create).not.toHaveBeenCalled();
    });
  });

  describe('queueDissolution', () => {
    const orgId = 'org-1';
    let queue: { add: jest.Mock; getJob: jest.Mock };

    beforeEach(() => {
      queue = (service as any).dissolutionQueue;
      queue.getJob = jest.fn();
    });

    it('should remove a failed job with the same id before re-queueing', async () => {
      const failed = {
        isFailed: jest.fn().mockResolvedValue(true),
        remove: jest.fn(),
        failedReason: 'boom',
        data: { organizationId: orgId, cancelSubscription: true },
      };
      queue.getJob.mockResolvedValue(failed);

      // The failed job's cancelSubscription is kept
      await service.queueDissolution(orgId);

      expect(queue.getJob).toHaveBeenCalledWith(`dissolve-${orgId}`);
      expect(failed.remove).toHaveBeenCalled();
      expect(queue.add).toHaveBeenCalledWith(
        'orgDissolution',
        { organizationId: orgId, cancelSubscription: true },
        expect.objectContaining({ jobId: `dissolve-${orgId}` }),
      );
    });

    it('should leave a job that has not failed in place', async () => {
      const pending = {
        isFailed: jest.fn().mockResolvedValue(false),
        remove: jest.fn(),
      };
      queue.getJob.mockResolvedValue(pending);

      await service.queueDissolution(orgId);

      expect(pending.remove).not.toHaveBeenCalled();
      expect(queue.add).toHaveBeenCalled();
    });
  });

  describe('dissolveOrganization', () => {
    const orgId = 'org-1';
    const ownerId = 'owner-1';
    let manager: Record<string, jest.Mock>;

    const orgSub = (): Partial<Subscription> => ({
      id: 'org-sub',
      userId: null,
      organizationId: orgId,
      stripeSubscriptionId: 'sub_org',
      plan: 'business',
      status: 'active',
    });

    function setup(personalSub: Partial<Subscription> | null) {
      const subs = { org: orgSub(), personal: personalSub };
      manager = {
        findOne: jest.fn((entity: unknown, opts: { where: any }) => {
          if (entity === Organization) {
            return Promise.resolve({ id: orgId, ownerId });
          }
          if (opts.where.organizationId) return Promise.resolve(subs.org);
          if (opts.where.userId === ownerId) {
            return Promise.resolve(subs.personal);
          }
          return Promise.resolve(null);
        }),
        find: jest.fn().mockResolvedValue([{ id: ownerId, role: 'owner' }]),
        save: jest.fn(),
        delete: jest.fn(),
        update: jest.fn(),
        createQueryBuilder: jest.fn().mockReturnValue({
          update: jest.fn().mockReturnThis(),
          set: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          execute: jest.fn(),
        }),
      };
      const orgRepo = (service as any).orgRepository;
      orgRepo.manager.transaction.mockImplementation((cb: any) => cb(manager));
      return subs;
    }

    it('should convert the org subscription to the owner when they have none', async () => {
      setup(null);

      await service.dissolveOrganization(orgId);

      expect(manager.save).toHaveBeenCalledWith(
        Subscription,
        expect.objectContaining({
          id: 'org-sub',
          userId: ownerId,
          organizationId: null,
        }),
      );
      expect(manager.delete).toHaveBeenCalledWith(Organization, orgId);
    });

    it('should drop the canceled org subscription and keep the owner paid one', async () => {
      setup({
        id: 'personal-sub',
        userId: ownerId,
        stripeSubscriptionId: 'sub_personal',
        plan: 'pro',
        status: 'active',
      });

      await service.dissolveOrganization(orgId, true);

      expect(manager.delete).toHaveBeenCalledWith(Subscription, 'org-sub');
      expect(manager.delete).not.toHaveBeenCalledWith(
        Subscription,
        'personal-sub',
      );
      expect(manager.save).not.toHaveBeenCalledWith(
        Subscription,
        expect.anything(),
      );
      expect(manager.delete).toHaveBeenCalledWith(Organization, orgId);
    });

    it('should replace an inactive owner subscription with the org one', async () => {
      setup({
        id: 'personal-sub',
        userId: ownerId,
        stripeSubscriptionId: null,
        plan: 'free',
        status: 'active',
      });

      await service.dissolveOrganization(orgId);

      const deleteOrder = manager.delete.mock.invocationCallOrder[0];
      const saveOrder = manager.save.mock.invocationCallOrder[0];
      expect(manager.delete).toHaveBeenCalledWith(Subscription, 'personal-sub');
      expect(deleteOrder).toBeLessThan(saveOrder);
      expect(manager.save).toHaveBeenCalledWith(
        Subscription,
        expect.objectContaining({ id: 'org-sub', userId: ownerId }),
      );
    });

    it('should treat a canceled Stripe subscription as inactive', async () => {
      setup({
        id: 'personal-sub',
        userId: ownerId,
        stripeSubscriptionId: 'sub_old',
        plan: 'pro',
        status: 'canceled',
      });

      await service.dissolveOrganization(orgId);

      expect(manager.delete).toHaveBeenCalledWith(Subscription, 'personal-sub');
      expect(manager.save).toHaveBeenCalledWith(
        Subscription,
        expect.objectContaining({ id: 'org-sub', userId: ownerId }),
      );
    });

    it("moves members' domains and certificates to the owner but leaves their API keys", async () => {
      setup(null);
      manager.find.mockImplementation((entity: unknown) =>
        Promise.resolve(
          entity === User
            ? [
                { id: ownerId, role: 'owner' },
                { id: 'member-1', role: 'member' },
              ]
            : [],
        ),
      );

      await service.dissolveOrganization(orgId);

      const qb = manager.createQueryBuilder();
      const updated = (qb.update as jest.Mock).mock.calls.map((c) => c[0]);
      expect(updated).toContain(TlsCrt);
      expect(manager.update).toHaveBeenCalledWith(Domain, expect.anything(), {
        userId: ownerId,
      });
      // A member's key moved to the owner would act as the owner
      expect(updated).not.toContain(UserApiKey);
      expect(qb.set).toHaveBeenCalledWith({ userId: ownerId });
    });

    it('should fail without retry when both subscriptions are still billing', async () => {
      setup({
        id: 'personal-sub',
        userId: ownerId,
        stripeSubscriptionId: 'sub_personal',
        plan: 'pro',
        status: 'past_due',
      });

      await expect(service.dissolveOrganization(orgId)).rejects.toBeInstanceOf(
        UnrecoverableError,
      );
      expect(manager.delete).not.toHaveBeenCalledWith(
        Subscription,
        expect.anything(),
      );
      expect(manager.delete).not.toHaveBeenCalledWith(Organization, orgId);
    });
  });

  describe('Microsoft Marketplace subscriptions (one live subscription across sources)', () => {
    const marketplaceSub = (status: string): Partial<Subscription> => ({
      ...mockSubscription,
      source: 'marketplace',
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      marketplaceSubscriptionId: 'mp-sub-1',
      marketplaceStatus: status === 'active' ? 'Subscribed' : 'Suspended',
      plan: 'business',
      status,
    });

    it.each(['active', 'past_due'])(
      'refuses a Stripe checkout with 409 while a Marketplace subscription is %s',
      async (status) => {
        mockRepository.findOne.mockResolvedValue(marketplaceSub(status));

        const err = await service
          .createCheckoutSession(userId, 'test@example.com', 'business')
          .catch((e: unknown) => e);

        expect(err).toBeInstanceOf(ConflictException);
        expect((err as ConflictException).message).toMatch(/Microsoft/);
        expect(mockStripe.checkout.sessions.create).not.toHaveBeenCalled();
        expect(mockStripe.customers.create).not.toHaveBeenCalled();
      },
    );

    it('allows a Stripe checkout after the Marketplace subscription ended, creating the Stripe customer', async () => {
      const ended = { ...marketplaceSub('canceled'), plan: 'free' };
      mockRepository.findOne.mockResolvedValue(ended);
      mockStripe.customers.create.mockResolvedValue({ id: 'cus_new' });
      mockRepository.save.mockImplementation((d: any) => Promise.resolve(d));
      mockStripe.checkout.sessions.create.mockResolvedValue({
        url: 'https://checkout.stripe.com/session123',
      });

      await expect(
        service.createCheckoutSession(userId, 'test@example.com', 'pro'),
      ).resolves.toBe('https://checkout.stripe.com/session123');
      // Only the customer column is written, so a Marketplace activation
      // that changed the row meanwhile isn't undone.
      expect(mockRepository.update).toHaveBeenCalledWith(
        { id: ended.id, stripeCustomerId: expect.anything() },
        { stripeCustomerId: 'cus_new', updatedAt: expect.any(Function) },
      );
      expect(mockRepository.save).not.toHaveBeenCalled();
      expect(mockStripe.checkout.sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({ customer: 'cus_new' }),
        expect.anything(),
      );
    });

    it('refuses a Stripe checkout with 409 while a Marketplace purchase is being activated', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...marketplaceSub('incomplete'),
        plan: 'free',
        marketplaceStatus: 'PendingFulfillmentStart',
        updatedAt: new Date(),
      });
      await expect(
        service.createCheckoutSession(userId, 'test@example.com', 'pro'),
      ).rejects.toThrow(/being activated/);
      expect(mockStripe.customers.create).not.toHaveBeenCalled();
    });

    it('allows a Stripe checkout over a Marketplace claim that was abandoned', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...marketplaceSub('incomplete'),
        plan: 'free',
        stripeCustomerId: 'cus_1',
        marketplaceStatus: 'PendingFulfillmentStart',
        updatedAt: new Date(Date.now() - 60 * 60 * 1000),
      });
      mockStripe.checkout.sessions.create.mockResolvedValue({
        url: 'https://checkout.stripe.com/session123',
      });
      await expect(
        service.createCheckoutSession(userId, 'test@example.com', 'pro'),
      ).resolves.toBe('https://checkout.stripe.com/session123');
    });

    it('refuses the Stripe portal with 409', async () => {
      mockRepository.findOne.mockResolvedValue(marketplaceSub('active'));
      await expect(service.createPortalSession(userId)).rejects.toThrow(
        ConflictException,
      );
      expect(mockStripe.billingPortal.sessions.create).not.toHaveBeenCalled();
    });

    it('refuses a Stripe upgrade with 409', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...marketplaceSub('active'),
        plan: 'pro',
      });
      await expect(service.previewUpgrade(userId, 'business')).rejects.toThrow(
        ConflictException,
      );
      await expect(
        service.upgradeSubscription(userId, 'business'),
      ).rejects.toThrow(ConflictException);
      expect(mockStripe.subscriptions.update).not.toHaveBeenCalled();
    });

    it('cancels a Stripe checkout that completes after Microsoft started billing', async () => {
      mockRepository.findOne.mockResolvedValue(marketplaceSub('active'));
      mockStripe.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_new',
        status: 'active',
      });
      jest
        .spyOn((service as any).logger, 'error')
        .mockImplementation(() => undefined);

      await service.handleWebhookEvent({
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_late',
            metadata: { userId, plan: 'pro' },
            subscription: 'sub_new',
            customer: 'cus_test123',
          },
        },
      } as any);

      expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_new');
      expect(mockRepository.save).not.toHaveBeenCalled();
    });

    it('cancels the Stripe subscription when Microsoft started billing while checkout completed', async () => {
      let row = {
        ...mockSubscription,
        stripeSubscriptionId: null,
        plan: 'free',
      } as Partial<Subscription>;
      mockRepository.findOne.mockImplementation(() => Promise.resolve(row));
      // Microsoft's activation lands while Stripe is being asked
      mockStripe.subscriptions.retrieve.mockImplementation(() => {
        row = marketplaceSub('active');
        return Promise.resolve({
          id: 'sub_new',
          status: 'active',
          current_period_end: Math.floor(Date.now() / 1000) + 86400 * 30,
          cancel_at_period_end: false,
          cancel_at: null,
        });
      });
      jest
        .spyOn((service as any).logger, 'error')
        .mockImplementation(() => undefined);

      await service.handleWebhookEvent({
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_race',
            metadata: { userId, plan: 'pro' },
            subscription: 'sub_new',
            customer: 'cus_test123',
          },
        },
      } as any);

      expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_new');
      expect(mockRepository.save).not.toHaveBeenCalled();
    });

    it('clears the Marketplace fields when a Stripe checkout replaces an ended one', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...marketplaceSub('canceled'),
        plan: 'free',
      });
      mockStripe.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_new',
        status: 'active',
        current_period_end: Math.floor(Date.now() / 1000) + 86400 * 30,
        cancel_at_period_end: false,
        cancel_at: null,
      });

      await service.handleWebhookEvent({
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_new',
            metadata: { userId, plan: 'pro' },
            subscription: 'sub_new',
            customer: 'cus_test123',
          },
        },
      } as any);

      expect(mockRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'stripe',
          stripeSubscriptionId: 'sub_new',
          marketplaceSubscriptionId: null,
          marketplaceStatus: null,
          plan: 'pro',
        }),
      );
    });
  });

  describe('AWS Marketplace subscriptions (one live subscription across sources)', () => {
    const awsSub = (
      overrides: Partial<Subscription> = {},
    ): Partial<Subscription> => ({
      ...mockSubscription,
      source: 'aws_marketplace',
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      marketplaceSubscriptionId:
        'arn:aws:license-manager::111122223333:license:l-abc',
      marketplaceOfferId: 'prod-code',
      marketplacePlanId: 'business',
      marketplaceStatus: 'active',
      awsCustomerAccountId: '444455556666',
      awsAgreementId: 'agmt-1',
      plan: 'business',
      status: 'active',
      updatedAt: new Date(),
      ...overrides,
    });

    it('refuses a Stripe checkout with 409 while AWS bills the account', async () => {
      mockRepository.findOne.mockResolvedValue(awsSub());
      await expect(
        service.createCheckoutSession(userId, 'test@example.com', 'business'),
      ).rejects.toThrow(/billed through AWS Marketplace/);
      expect(mockStripe.customers.create).not.toHaveBeenCalled();
      expect(mockStripe.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it('refuses a Stripe checkout with 409 while a linked AWS purchase waits for its entitlement', async () => {
      mockRepository.findOne.mockResolvedValue(
        awsSub({
          marketplaceStatus: 'pending',
          status: 'incomplete',
          plan: 'free',
        }),
      );
      await expect(
        service.createCheckoutSession(userId, 'test@example.com', 'pro'),
      ).rejects.toThrow(/waiting for AWS to confirm it/);
      expect(mockStripe.customers.create).not.toHaveBeenCalled();
    });

    it('keeps refusing a Stripe checkout for a pending AWS link however old it is', async () => {
      mockRepository.findOne.mockResolvedValue(
        awsSub({
          marketplaceStatus: 'pending',
          status: 'incomplete',
          plan: 'free',
          stripeCustomerId: 'cus_1',
          updatedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
        }),
      );
      await expect(
        service.createCheckoutSession(userId, 'test@example.com', 'pro'),
      ).rejects.toThrow(/remove the pending purchase on the billing page/);
      expect(mockStripe.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it('allows a Stripe checkout once the AWS license ended', async () => {
      mockStripe.checkout.sessions.create.mockResolvedValue({
        url: 'https://checkout.stripe.com/session123',
      });
      mockRepository.findOne.mockResolvedValue(
        awsSub({
          marketplaceStatus: 'ended',
          status: 'canceled',
          plan: 'free',
          stripeCustomerId: 'cus_1',
        }),
      );
      await expect(
        service.createCheckoutSession(userId, 'test@example.com', 'pro'),
      ).resolves.toBe('https://checkout.stripe.com/session123');
    });

    it('refuses the Stripe portal and upgrades with 409', async () => {
      mockRepository.findOne.mockResolvedValue(awsSub({ plan: 'pro' }));
      await expect(service.createPortalSession(userId)).rejects.toThrow(
        /AWS Marketplace console/,
      );
      await expect(service.previewUpgrade(userId, 'business')).rejects.toThrow(
        /AWS Marketplace console/,
      );
      await expect(
        service.upgradeSubscription(userId, 'business'),
      ).rejects.toThrow(ConflictException);
      expect(mockStripe.billingPortal.sessions.create).not.toHaveBeenCalled();
      expect(mockStripe.subscriptions.update).not.toHaveBeenCalled();
    });

    it('cancels a Stripe checkout that completes after AWS started billing', async () => {
      mockRepository.findOne.mockResolvedValue(awsSub());
      mockStripe.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_new',
        status: 'active',
      });
      jest
        .spyOn((service as any).logger, 'error')
        .mockImplementation(() => undefined);

      await service.handleWebhookEvent({
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_late',
            metadata: { userId, plan: 'pro' },
            subscription: 'sub_new',
            customer: 'cus_test123',
          },
        },
      } as any);

      expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_new');
      expect(mockRepository.save).not.toHaveBeenCalled();
    });

    it('clears the AWS fields when a Stripe checkout replaces an ended license', async () => {
      mockRepository.findOne.mockResolvedValue(
        awsSub({
          marketplaceStatus: 'ended',
          status: 'canceled',
          plan: 'free',
        }),
      );
      mockStripe.subscriptions.retrieve.mockResolvedValue({
        id: 'sub_new',
        status: 'active',
        current_period_end: Math.floor(Date.now() / 1000) + 86400 * 30,
        cancel_at_period_end: false,
        cancel_at: null,
        items: { data: [] },
      });
      mockRepository.save.mockImplementation((d: any) => Promise.resolve(d));

      await service.handleWebhookEvent({
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_new',
            metadata: { userId, plan: 'pro' },
            subscription: 'sub_new',
            customer: 'cus_test123',
          },
        },
      } as any);

      expect(mockRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'stripe',
          stripeSubscriptionId: 'sub_new',
          marketplaceSubscriptionId: null,
          marketplaceStatus: null,
          awsCustomerAccountId: null,
          awsAgreementId: null,
        }),
      );
    });

    it('reports no scheduled change for an AWS subscription', async () => {
      await expect(
        service.scheduledChange(awsSub() as Subscription),
      ).resolves.toBeNull();
      expect(mockStripe.subscriptions.retrieve).not.toHaveBeenCalled();
    });
  });

  describe('scheduledChange', () => {
    const periodEnd = Math.floor(Date.parse('2027-10-14T00:00:00Z') / 1000);
    const periodStart = periodEnd - 365 * 86400;
    const yearlyPro = {
      ...mockSubscription,
      plan: 'pro',
      billingInterval: 'year',
      source: 'stripe',
    } as Subscription;

    /** A Stripe subscription on `priceId` with the schedule the portal attaches. */
    function stripeSub(
      priceId: string,
      schedule: Record<string, unknown> | string | null,
    ) {
      return {
        id: 'sub_test123',
        items: { data: [{ price: { id: priceId } }] },
        schedule,
      };
    }

    function portalSchedule(nextPrice: string, overrides = {}) {
      return {
        id: 'sub_sched_1',
        status: 'active',
        current_phase: { start_date: periodStart, end_date: periodEnd },
        phases: [
          {
            start_date: periodStart,
            end_date: periodEnd,
            items: [{ price: 'price_pro_year', quantity: 1 }],
          },
          {
            start_date: periodEnd,
            end_date: periodEnd + 30 * 86400,
            items: [{ price: nextPrice, quantity: 1 }],
          },
        ],
        ...overrides,
      };
    }

    it('reports a yearly-to-monthly switch from the next schedule phase', async () => {
      mockStripe.subscriptions.retrieve.mockResolvedValue(
        stripeSub('price_pro_year', portalSchedule('price_pro_month')),
      );

      await expect(service.scheduledChange(yearlyPro)).resolves.toEqual({
        plan: 'pro',
        interval: 'month',
        effectiveAt: '2027-10-14T00:00:00.000Z',
      });
      expect(mockStripe.subscriptions.retrieve).toHaveBeenCalledWith(
        'sub_test123',
        { expand: ['schedule'] },
        expect.objectContaining({ maxNetworkRetries: 0 }),
      );
    });

    it('reports a downgrade to a lower plan', async () => {
      const business = {
        ...yearlyPro,
        plan: 'business',
        billingInterval: 'month',
      } as Subscription;
      mockStripe.subscriptions.retrieve.mockResolvedValue(
        stripeSub(
          'price_business_month',
          portalSchedule('price_pro_month', {
            phases: [
              {
                start_date: periodStart,
                end_date: periodEnd,
                items: [{ price: { id: 'price_business_month' } }],
              },
              {
                start_date: periodEnd,
                end_date: periodEnd + 30 * 86400,
                // Expanded price objects are read too
                items: [{ price: { id: 'price_pro_month' } }],
              },
            ],
          }),
        ),
      );

      await expect(service.scheduledChange(business)).resolves.toEqual({
        plan: 'pro',
        interval: 'month',
        effectiveAt: '2027-10-14T00:00:00.000Z',
      });
    });

    it('is null without a schedule', async () => {
      mockStripe.subscriptions.retrieve.mockResolvedValue(
        stripeSub('price_pro_year', null),
      );
      await expect(service.scheduledChange(yearlyPro)).resolves.toBeNull();
    });

    it('is null when the schedule is released or has no later phase', async () => {
      mockStripe.subscriptions.retrieve.mockResolvedValueOnce(
        stripeSub(
          'price_pro_year',
          portalSchedule('price_pro_month', { status: 'released' }),
        ),
      );
      await expect(service.scheduledChange(yearlyPro)).resolves.toBeNull();

      const onlyCurrent = portalSchedule('price_pro_month');
      onlyCurrent.phases = onlyCurrent.phases.slice(0, 1);
      mockStripe.subscriptions.retrieve.mockResolvedValueOnce(
        stripeSub('price_pro_year', onlyCurrent),
      );
      await expect(service.scheduledChange(yearlyPro)).resolves.toBeNull();
    });

    it('is null when the next phase keeps the same plan and interval', async () => {
      mockStripe.subscriptions.retrieve.mockResolvedValue(
        stripeSub('price_pro_year', portalSchedule('price_pro_year')),
      );
      await expect(service.scheduledChange(yearlyPro)).resolves.toBeNull();
    });

    it("doesn't guess a plan for a price that isn't configured", async () => {
      mockStripe.subscriptions.retrieve.mockResolvedValue(
        stripeSub('price_pro_year', portalSchedule('price_team_456')),
      );
      await expect(service.scheduledChange(yearlyPro)).resolves.toBeNull();
    });

    it('logs and returns null when Stripe fails', async () => {
      const warn = jest
        .spyOn((service as any).logger, 'warn')
        .mockImplementation(() => undefined);
      mockStripe.subscriptions.retrieve.mockRejectedValue(
        Object.assign(new Error('secret detail'), {
          type: 'StripeConnectionError',
        }),
      );

      await expect(service.scheduledChange(yearlyPro)).resolves.toBeNull();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('StripeConnectionError'),
      );
      expect(warn).not.toHaveBeenCalledWith(
        expect.stringContaining('secret detail'),
      );
    });

    it("doesn't call Stripe for free, Marketplace, ended or canceling subscriptions", async () => {
      const cases = [
        null,
        { ...yearlyPro, stripeSubscriptionId: null },
        { ...yearlyPro, source: 'marketplace' },
        { ...yearlyPro, status: 'canceled' },
        { ...yearlyPro, cancelAtPeriodEnd: true },
      ] as (Subscription | null)[];
      for (const sub of cases) {
        await expect(service.scheduledChange(sub)).resolves.toBeNull();
      }
      expect(mockStripe.subscriptions.retrieve).not.toHaveBeenCalled();
    });
  });

  describe('endBillingForAccountDeletion', () => {
    const list = (...items: object[]) =>
      (async function* () {
        yield* await Promise.resolve(items);
      })();

    beforeEach(() => {
      jest.clearAllMocks();
      mockStripe.checkout.sessions.list.mockReturnValue(list());
      mockStripe.subscriptions.list.mockReturnValue(list());
    });

    it('expires open checkouts, then cancels every subscription that has not ended', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockSubscription });
      mockStripe.checkout.sessions.list.mockReturnValue(list({ id: 'cs_1' }));
      mockStripe.subscriptions.list.mockReturnValue(
        list(
          { id: 'sub_active', status: 'active' },
          { id: 'sub_old', status: 'canceled' },
          { id: 'sub_expired', status: 'incomplete_expired' },
          { id: 'sub_debit', status: 'incomplete' },
        ),
      );

      await service.endBillingForAccountDeletion(userId);

      expect(mockStripe.subscriptions.list).toHaveBeenCalledWith({
        customer: 'cus_test123',
        status: 'all',
      });
      expect(mockStripe.checkout.sessions.expire.mock.calls).toEqual([
        ['cs_1'],
      ]);
      expect(mockStripe.subscriptions.cancel.mock.calls).toEqual([
        ['sub_active'],
        ['sub_debit'],
      ]);
      expect(
        mockStripe.checkout.sessions.expire.mock.invocationCallOrder[0],
      ).toBeLessThan(mockStripe.subscriptions.list.mock.invocationCallOrder[0]);
    });

    it('cancels a subscription our own row does not know about', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        stripeSubscriptionId: null,
        plan: 'free',
      });
      mockStripe.subscriptions.list.mockReturnValue(
        list({ id: 'sub_new', status: 'active' }),
      );

      await service.endBillingForAccountDeletion(userId);

      expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_new');
    });

    it('does not call Stripe for a user who never had billing', async () => {
      mockRepository.findOne.mockResolvedValue(null);
      await service.endBillingForAccountDeletion(userId);
      mockRepository.findOne.mockResolvedValue({
        ...mockSubscription,
        stripeCustomerId: null,
      });
      await service.endBillingForAccountDeletion(userId);

      expect(mockStripe.subscriptions.list).not.toHaveBeenCalled();
    });

    it('fails when Stripe cannot cancel, so the account is kept', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockSubscription });
      mockStripe.subscriptions.list.mockReturnValue(
        list({ id: 'sub_active', status: 'active' }),
      );
      mockStripe.subscriptions.cancel.mockRejectedValueOnce(
        new Error('network'),
      );

      await expect(
        service.endBillingForAccountDeletion(userId),
      ).rejects.toMatchObject({ status: 503 });
    });

    it('goes on when the customer no longer exists in Stripe', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockSubscription });
      mockStripe.checkout.sessions.list.mockImplementation(() => {
        throw {
          type: 'StripeInvalidRequestError',
          code: 'resource_missing',
          param: 'customer',
        };
      });

      await expect(
        service.endBillingForAccountDeletion(userId),
      ).resolves.toBeUndefined();
    });

    it.each([
      [
        'live Microsoft',
        {
          source: 'marketplace',
          marketplaceSubscriptionId: 'ms-1',
          status: 'past_due',
        },
        /Azure portal/,
      ],
      [
        'activating Microsoft',
        {
          source: 'marketplace',
          marketplaceStatus: 'PendingFulfillmentStart',
          status: 'canceled',
          updatedAt: new Date(),
        },
        /Azure portal/,
      ],
      [
        'live AWS',
        {
          source: 'aws_marketplace',
          marketplaceSubscriptionId: 'arn:1',
          marketplaceStatus: 'active',
          status: 'active',
        },
        /AWS Marketplace console/,
      ],
      [
        'pending AWS',
        { source: 'aws_marketplace', marketplaceStatus: 'pending' },
        /pending purchase/,
      ],
    ])('refuses while a %s purchase bills it', async (_name, row, message) => {
      mockRepository.findOne.mockResolvedValue({ ...mockSubscription, ...row });

      const error: unknown = await service
        .endBillingForAccountDeletion(userId)
        .catch((e: unknown) => e);

      expect(error).toMatchObject({ status: 409 });
      expect((error as Error).message).toMatch(message);
      expect(mockStripe.subscriptions.list).not.toHaveBeenCalled();
    });
  });
});
