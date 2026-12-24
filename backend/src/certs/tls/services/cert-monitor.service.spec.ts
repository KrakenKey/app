import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { In } from 'typeorm';
import { CertMonitorService } from './cert-monitor.service';
import { TlsService } from '../tls.service';
import { TlsCrt } from '../entities/tls-crt.entity';
import { User } from '../../../users/entities/user.entity';
import { CertStatus } from '@krakenkey/shared';
import { MetricsService } from '../../../metrics/metrics.service';
import { EmailService } from '../../../notifications/email.service';
import { AlertsService } from '../../../notifications/channels/alerts.service';
import { BillingService } from '../../../billing/billing.service';
import { ScheduledJobLock } from '../../../common/scheduling/scheduled-job-lock.service';
import {
  InMemoryLockStore,
  inMemoryJobLock,
} from '../../../common/scheduling/scheduled-job-lock.testing';

describe('CertMonitorService', () => {
  const mockAlerts = { emit: jest.fn().mockResolvedValue(0) };
  let service: CertMonitorService;
  let mockRepository: Record<string, jest.Mock>;
  let mockUserRepository: Record<string, jest.Mock>;
  let mockTlsService: Record<string, jest.Mock>;
  let module: TestingModule;
  let lockStore: InMemoryLockStore;

  const mockUser: User = {
    id: 'user-123',
    username: 'testuser',
    email: 'test@example.com',
    groups: [],
    displayName: null,
    notificationPreferences: {},
    createdAt: new Date(),
    autoRenewalConfirmedAt: new Date(), // freshly confirmed — not lapsed
    autoRenewalReminderSentAt: null,
    firstDomainAddedAt: null,
    firstCertIssuedAt: null,
    onboardingEmailSentAt: null,
    firstDomainVerifiedAt: null,
    firstCertRenewedAt: null,
    firstPaidAt: null,
    isInternal: false,
    signupSource: null,
    role: null,
    organizationId: null,
    organization: null as any,
    apiKeys: [],
    domains: [],
    tlsCrts: [],
  };

  const expiringCert = {
    id: 1,
    userId: 'user-123',
    user: mockUser,
    status: 'issued',
    autoRenew: true,
    expiresAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000), // 3 days from now (within free tier 5-day window)
  } as TlsCrt;

  beforeEach(async () => {
    mockRepository = {
      find: jest.fn(),
      count: jest.fn().mockResolvedValue(0),
    };

    mockUserRepository = {
      findOneBy: jest.fn().mockResolvedValue(mockUser),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      save: jest.fn().mockResolvedValue(mockUser),
    };

    mockTlsService = {
      renewInternal: jest.fn(),
    };

    const { lock, store } = inMemoryJobLock();
    lockStore = store;

    module = await Test.createTestingModule({
      providers: [
        CertMonitorService,
        { provide: ScheduledJobLock, useValue: lock },
        {
          provide: getRepositoryToken(TlsCrt),
          useValue: mockRepository,
        },
        {
          provide: getRepositoryToken(User),
          useValue: mockUserRepository,
        },
        {
          provide: TlsService,
          useValue: mockTlsService,
        },
        {
          provide: MetricsService,
          useValue: {
            activeCertificatesTotal: { set: jest.fn() },
            certExpiryDays: { set: jest.fn() },
          },
        },
        { provide: AlertsService, useValue: mockAlerts },
        {
          provide: EmailService,
          useValue: {
            sendCertExpiryWarning: jest.fn(),
            sendAutoRenewalPaused: jest.fn(),
          },
        },
        {
          provide: BillingService,
          useValue: { resolveUserTier: jest.fn().mockResolvedValue('free') },
        },
      ],
    }).compile();

    service = module.get<CertMonitorService>(CertMonitorService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('checkExpiringCertificates', () => {
    describe('with two API processes', () => {
      beforeEach(() => {
        jest.useFakeTimers({ now: new Date('2026-10-13T06:00:00.030Z') });
      });
      afterEach(() => jest.useRealTimers());

      const otherProcess = () =>
        new CertMonitorService(
          mockRepository as any,
          mockUserRepository as any,
          mockTlsService as any,
          module.get(MetricsService),
          module.get(EmailService),
          module.get(BillingService),
          mockAlerts as any,
          inMemoryJobLock(lockStore).lock,
        );

      it('warns and queues a renewal once per certificate', async () => {
        mockAlerts.emit.mockClear();
        mockRepository.find.mockResolvedValue([
          { ...expiringCert, expiresAt: new Date('2026-10-16T00:00:00Z') },
        ]);

        await Promise.all([
          service.checkExpiringCertificates(),
          otherProcess().checkExpiringCertificates(),
        ]);

        const email = module.get<Record<string, jest.Mock>>(EmailService);
        expect(email.sendCertExpiryWarning).toHaveBeenCalledTimes(1);
        expect(mockAlerts.emit).toHaveBeenCalledTimes(1);
        expect(mockTlsService.renewInternal).toHaveBeenCalledTimes(1);
      });

      it('runs again the next day', async () => {
        mockRepository.find.mockResolvedValue([]);
        await service.checkExpiringCertificates();
        await otherProcess().checkExpiringCertificates();
        expect(mockRepository.find).toHaveBeenCalledTimes(1);

        jest.setSystemTime(new Date('2026-10-14T06:00:00.030Z'));
        await otherProcess().checkExpiringCertificates();
        expect(mockRepository.find).toHaveBeenCalledTimes(2);
      });
    });

    it('keeps warning about a certificate whose last renewal failed, and leaves the retry timing to renewInternal', async () => {
      mockRepository.find.mockResolvedValue([
        {
          ...expiringCert,
          crtPem: 'old-leaf',
          renewalFailedAt: new Date(),
          failureReason: 'CAA record forbids',
        },
      ]);

      await service.checkExpiringCertificates();

      const email = module.get<Record<string, jest.Mock>>(EmailService);
      expect(email.sendCertExpiryWarning).toHaveBeenCalledWith(
        expect.objectContaining({ certId: 1 }),
      );
      expect(mockAlerts.emit).toHaveBeenCalledWith(
        'user-123',
        'cert.expiring',
        expect.anything(),
      );
      // renewInternal holds it back until the retry backoff has passed
      expect(mockTlsService.renewInternal).toHaveBeenCalledWith(1);
    });

    it('queues renewal for expiring certs', async () => {
      mockRepository.find.mockResolvedValue([expiringCert]);
      mockTlsService.renewInternal.mockResolvedValue(undefined);

      await service.checkExpiringCertificates();

      expect(mockTlsService.renewInternal).toHaveBeenCalledWith(1);
    });

    it('queries for all issued or renewing certs expiring within 30 days, whoever renews them', async () => {
      mockRepository.find.mockResolvedValue([]);

      await service.checkExpiringCertificates();

      expect(mockRepository.find).toHaveBeenCalledWith({
        where: {
          status: In([CertStatus.ISSUED, CertStatus.RENEWING]),
          expiresAt: expect.any(Object), // LessThan(threshold)
        },
        relations: ['user'],
      });
    });

    it('still warns about a certificate whose renewal is running or waiting, without queuing another', async () => {
      mockAlerts.emit.mockClear();
      mockRepository.find.mockResolvedValue([
        { ...expiringCert, status: CertStatus.RENEWING },
        {
          ...expiringCert,
          id: 2,
          status: CertStatus.RENEWING,
          renewalQueuedAt: new Date(),
        },
      ]);

      await service.checkExpiringCertificates();

      const email = module.get<Record<string, jest.Mock>>(EmailService);
      expect(email.sendCertExpiryWarning).toHaveBeenCalledTimes(2);
      expect(mockAlerts.emit).toHaveBeenCalledTimes(2);
      expect(mockAlerts.emit).toHaveBeenCalledWith(
        'user-123',
        'cert.expiring',
        expect.anything(),
      );
      expect(mockTlsService.renewInternal).not.toHaveBeenCalled();
    });

    describe('connector-managed certs', () => {
      const connectorCert = {
        ...expiringCert,
        id: 5,
        managedBy: 'connector',
      } as TlsCrt;

      it('sends the expiry warning but never queues a renewal', async () => {
        mockRepository.find.mockResolvedValue([connectorCert, expiringCert]);
        const email = (service as any).emailService;

        await service.checkExpiringCertificates();

        expect(mockTlsService.renewInternal).toHaveBeenCalledTimes(1);
        expect(mockTlsService.renewInternal).toHaveBeenCalledWith(1);
        expect(email.sendCertExpiryWarning).toHaveBeenCalledWith(
          expect.objectContaining({ certId: 5 }),
        );
        expect(mockAlerts.emit).toHaveBeenCalledWith(
          'user-123',
          'cert.expiring',
          expect.objectContaining({
            resource: { type: 'certificate', id: 5 },
          }),
        );
      });

      it('still warns when a free owner has not confirmed auto-renewal', async () => {
        const lapsedUser = { ...mockUser, autoRenewalConfirmedAt: null };
        mockRepository.find.mockResolvedValue([
          { ...connectorCert, user: lapsedUser },
        ]);
        const email = (service as any).emailService;

        await service.checkExpiringCertificates();

        expect(email.sendCertExpiryWarning).toHaveBeenCalledWith(
          expect.objectContaining({ certId: 5 }),
        );
        // The confirmation only gates server-side renewal
        expect(email.sendAutoRenewalPaused).not.toHaveBeenCalled();
        expect(mockTlsService.renewInternal).not.toHaveBeenCalled();
      });
    });

    it('writes only the reminder time when a free owner has not confirmed', async () => {
      const lapsedUser = { ...mockUser, autoRenewalConfirmedAt: null };
      mockRepository.find.mockResolvedValue([
        { ...expiringCert, user: lapsedUser },
      ]);

      await service.checkExpiringCertificates();

      expect(
        module.get(EmailService).sendAutoRenewalPaused,
      ).toHaveBeenCalledTimes(1);
      // Not save(): the loaded user is stale by now and would undo milestones
      expect(mockUserRepository.update).toHaveBeenCalledWith('user-123', {
        autoRenewalReminderSentAt: expect.any(Date),
      });
      expect(mockUserRepository.save).not.toHaveBeenCalled();
    });

    describe('certificates nobody renews', () => {
      const DAY = 24 * 60 * 60 * 1000;
      const inDays = (n: number) => new Date(Date.now() + n * DAY + 60_000);
      let email: Record<string, jest.Mock>;
      beforeEach(() => {
        email = module.get(EmailService);
        mockAlerts.emit.mockClear();
      });

      it('warns when the free owner has not confirmed auto-renewal, and does not renew', async () => {
        const user = {
          ...mockUser,
          autoRenewalConfirmedAt: null,
          autoRenewalReminderSentAt: new Date(Date.now() - 5 * DAY),
        };
        mockRepository.find.mockResolvedValue([{ ...expiringCert, user }]);

        await service.checkExpiringCertificates();

        expect(email.sendAutoRenewalPaused).not.toHaveBeenCalled();
        expect(email.sendCertExpiryWarning).toHaveBeenCalledTimes(1);
        expect(email.sendCertExpiryWarning).toHaveBeenCalledWith(
          expect.objectContaining({ certId: 1, renewal: 'paused' }),
        );
        expect(mockAlerts.emit).toHaveBeenCalledTimes(1);
        expect(mockTlsService.renewInternal).not.toHaveBeenCalled();
      });

      it('sends one email on the day of the paused reminder, and the alert', async () => {
        const user = { ...mockUser, autoRenewalConfirmedAt: null };
        mockRepository.find.mockResolvedValue([
          { ...expiringCert, user },
          { ...expiringCert, id: 2, user },
        ]);

        await service.checkExpiringCertificates();

        expect(email.sendAutoRenewalPaused).toHaveBeenCalledTimes(1);
        expect(email.sendCertExpiryWarning).not.toHaveBeenCalled();
        expect(mockAlerts.emit).toHaveBeenCalledTimes(2);
      });

      it('warns when auto-renewal is off, on some of the days, and does not renew', async () => {
        module
          .get<Record<string, jest.Mock>>(BillingService)
          .resolveUserTier.mockResolvedValue('pro');
        const days = [31, 30, 29, 15, 14, 13, 7, 6, 3, 2, 1, 0];
        mockRepository.find.mockResolvedValue(
          days.map((n) => ({
            ...expiringCert,
            id: 100 + n,
            autoRenew: false,
            expiresAt: inDays(n),
          })),
        );

        await service.checkExpiringCertificates();

        expect(
          email.sendCertExpiryWarning.mock.calls.map(([c]) => [
            c.certId - 100,
            c.renewal,
          ]),
        ).toEqual([30, 14, 7, 3, 2, 1, 0].map((n) => [n, 'off']));
        expect(mockAlerts.emit).toHaveBeenCalledTimes(7);
        expect(mockTlsService.renewInternal).not.toHaveBeenCalled();
        // They may expire on purpose, so they don't set the expiry gauge
        expect(
          module.get<any>(MetricsService).certExpiryDays.set,
        ).not.toHaveBeenCalled();
      });

      it('stops warning once a certificate has expired', async () => {
        const expired = {
          ...expiringCert,
          expiresAt: new Date(Date.now() - 1000),
        };
        mockRepository.find.mockResolvedValue([
          { ...expired, id: 1, autoRenew: false },
          { ...expired, id: 2, managedBy: 'connector' },
          { ...expired, id: 3 },
        ]);

        await service.checkExpiringCertificates();

        expect(email.sendCertExpiryWarning).not.toHaveBeenCalled();
        expect(mockAlerts.emit).not.toHaveBeenCalled();
        // KrakenKey still tries to replace the one it renews
        expect(mockTlsService.renewInternal.mock.calls).toEqual([[3]]);
      });

      it('says that a renewal is on its way when one is already running', async () => {
        mockRepository.find.mockResolvedValue([
          {
            ...expiringCert,
            autoRenew: false,
            status: CertStatus.RENEWING,
          },
        ]);
        await service.checkExpiringCertificates();
        expect(email.sendCertExpiryWarning).toHaveBeenCalledWith(
          expect.objectContaining({ renewal: 'krakenkey' }),
        );
      });
    });

    it('handles no expiring certs', async () => {
      mockRepository.find.mockResolvedValue([]);

      await service.checkExpiringCertificates();

      expect(mockTlsService.renewInternal).not.toHaveBeenCalled();
    });

    it('continues processing when one renewal fails', async () => {
      const cert2 = { ...expiringCert, id: 2 } as TlsCrt;
      mockRepository.find.mockResolvedValue([expiringCert, cert2]);
      mockTlsService.renewInternal
        .mockRejectedValueOnce(new Error('Queue full'))
        .mockResolvedValueOnce(undefined);

      await service.checkExpiringCertificates();

      expect(mockTlsService.renewInternal).toHaveBeenCalledTimes(2);
      expect(mockTlsService.renewInternal).toHaveBeenCalledWith(1);
      expect(mockTlsService.renewInternal).toHaveBeenCalledWith(2);
    });

    it('processes multiple expiring certs in order', async () => {
      const certs = [
        { ...expiringCert, id: 10 },
        { ...expiringCert, id: 20 },
        { ...expiringCert, id: 30 },
      ] as TlsCrt[];
      mockRepository.find.mockResolvedValue(certs);
      mockTlsService.renewInternal.mockResolvedValue(undefined);

      await service.checkExpiringCertificates();

      expect(mockTlsService.renewInternal).toHaveBeenCalledTimes(3);
      expect(mockTlsService.renewInternal).toHaveBeenNthCalledWith(1, 10);
      expect(mockTlsService.renewInternal).toHaveBeenNthCalledWith(2, 20);
      expect(mockTlsService.renewInternal).toHaveBeenNthCalledWith(3, 30);
    });
  });
  describe('retryFailedRenewals', () => {
    const HOUR = 3_600_000;
    const now = new Date('2026-10-14T13:00:00.000Z');
    const failed = (extra: Partial<TlsCrt> = {}) =>
      ({
        ...expiringCert,
        user: undefined,
        expiresAt: new Date(now.getTime() + 3 * 24 * HOUR),
        renewalFailedAt: new Date(now.getTime() - 21 * HOUR),
        lastRenewedAt: null,
        ariReplacementRequestedAt: null,
        ariWindowStart: null,
        ariWindowEnd: null,
        ...extra,
      }) as unknown as TlsCrt;

    it('looks only at issued certificates KrakenKey renews whose renewal failed', async () => {
      mockRepository.find.mockResolvedValue([]);
      await service.retryFailedRenewals(now);
      expect(mockRepository.find).toHaveBeenCalledWith({
        where: {
          status: CertStatus.ISSUED,
          autoRenew: true,
          managedBy: expect.anything(),
          renewalFailedAt: expect.anything(),
        },
      });
    });

    it('renews again once the retry time has passed', async () => {
      mockRepository.find.mockResolvedValue([failed()]);
      await service.retryFailedRenewals(now);
      expect(mockTlsService.renewInternal).toHaveBeenCalledWith(1);
    });

    it('waits until the retry time', async () => {
      mockRepository.find.mockResolvedValue([
        failed({ renewalFailedAt: new Date(now.getTime() - 5 * HOUR) }),
      ]);
      await service.retryFailedRenewals(now);
      expect(mockTlsService.renewInternal).not.toHaveBeenCalled();
    });

    it('retries sooner close to expiry', async () => {
      // 12 hours left at the failure: retry after 3 hours
      mockRepository.find.mockResolvedValue([
        failed({
          renewalFailedAt: new Date(now.getTime() - 3 * HOUR),
          expiresAt: new Date(now.getTime() + 9 * HOUR),
        }),
      ]);
      await service.retryFailedRenewals(now);
      expect(mockTlsService.renewInternal).toHaveBeenCalledWith(1);
    });

    it('leaves a failed early manual renewal until the certificate is due', async () => {
      mockRepository.find.mockResolvedValue([
        failed({ expiresAt: new Date(now.getTime() + 40 * 24 * HOUR) }),
      ]);
      await service.retryFailedRenewals(now);
      expect(mockTlsService.renewInternal).not.toHaveBeenCalled();
    });

    it('retries outside the window once a CA early-replacement window is open', async () => {
      mockRepository.find.mockResolvedValue([
        failed({
          expiresAt: new Date(now.getTime() + 40 * 24 * HOUR),
          ariReplacementRequestedAt: new Date(now.getTime() - 48 * HOUR),
          ariWindowStart: new Date(now.getTime() - 24 * HOUR),
          ariWindowEnd: new Date(now.getTime() + 10 * 24 * HOUR),
        }),
      ]);
      await service.retryFailedRenewals(now);
      expect(mockTlsService.renewInternal).toHaveBeenCalledWith(1);
    });

    it('skips a free-plan owner whose auto-renewal confirmation lapsed', async () => {
      mockUserRepository.findOneBy.mockResolvedValue({
        ...mockUser,
        autoRenewalConfirmedAt: null,
      });
      mockRepository.find.mockResolvedValue([failed()]);
      await service.retryFailedRenewals(now);
      expect(mockTlsService.renewInternal).not.toHaveBeenCalled();
    });
  });
});
