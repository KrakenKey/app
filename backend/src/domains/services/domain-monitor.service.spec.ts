import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  DomainMonitorService,
  INCONCLUSIVE_RETRY_DELAYS_MS,
  MAX_INCONCLUSIVE_RUNS,
  RUN_RETRY_BUDGET_MS,
} from './domain-monitor.service';
import { DomainsService } from '../domains.service';
import { Domain } from '../entities/domain.entity';
import { EmailService } from '../../notifications/email.service';
import { AlertsService } from '../../notifications/channels/alerts.service';
import { ScheduledJobLock } from '../../common/scheduling/scheduled-job-lock.service';
import {
  InMemoryLockStore,
  inMemoryJobLock,
} from '../../common/scheduling/scheduled-job-lock.testing';

// Only the "with real DNS classification" tests reach resolveTxt: the rest
// mock DomainsService.checkVerificationRecord.
const mockResolveTxt = jest.fn();
jest.mock('dns/promises', () => ({
  resolveTxt: (...args: unknown[]) => mockResolveTxt(...args) as unknown,
}));
jest.mock('../../common/net/authoritative-dns', () => ({
  resolveTxtAuthoritative: () => Promise.resolve(null),
}));

function dnsError(code: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(`queryTxt ${code} example.com`);
  err.code = code;
  return err;
}

const VERIFIED = { status: 'verified' } as const;
const MISSING = { status: 'missing' } as const;
const SERVFAIL = { status: 'inconclusive', errorCode: 'ESERVFAIL' } as const;

describe('DomainMonitorService', () => {
  const mockAlerts = { emit: jest.fn().mockResolvedValue(0) };
  let service: DomainMonitorService;
  let mockRepository: Record<string, jest.Mock>;
  let mockDomainsService: Record<string, jest.Mock>;
  let mockEmailService: Record<string, jest.Mock>;
  let lockStore: InMemoryLockStore;
  let sleep: jest.SpyInstance;

  const verifiedDomain: Domain = {
    id: 'd1',
    hostname: 'example.com',
    verificationCode: 'krakenkey-site-verification=abc',
    isVerified: true,
    verifiedAt: null,
    userId: 'u1',
    owner: {
      id: 'u1',
      username: 'testuser',
      email: 'test@example.com',
      groups: [],
      displayName: null,
      createdAt: new Date(),
      apiKeys: [],
      tlsCrts: [],
      notificationPreferences: {},
      autoRenewalConfirmedAt: new Date(),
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
    },
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(async () => {
    mockRepository = {
      find: jest.fn(),
      update: jest.fn(),
    };

    mockDomainsService = {
      checkVerificationRecord: jest.fn(),
    };

    mockEmailService = {
      sendDomainVerificationFailed: jest.fn().mockResolvedValue(undefined),
    };

    mockAlerts.emit.mockClear();
    mockResolveTxt.mockReset();
    sleep = jest
      .spyOn(DomainMonitorService.prototype as any, 'sleep')
      .mockResolvedValue(undefined);

    const { lock, store } = inMemoryJobLock();
    lockStore = store;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DomainMonitorService,
        { provide: ScheduledJobLock, useValue: lock },
        {
          provide: getRepositoryToken(Domain),
          useValue: mockRepository,
        },
        {
          provide: DomainsService,
          useValue: mockDomainsService,
        },
        { provide: AlertsService, useValue: mockAlerts },
        {
          provide: EmailService,
          useValue: mockEmailService,
        },
      ],
    }).compile();

    service = module.get<DomainMonitorService>(DomainMonitorService);
  });

  afterEach(() => sleep.mockRestore());

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('checkVerifiedDomains', () => {
    describe('with two API processes', () => {
      beforeEach(() => {
        jest.useFakeTimers({ now: new Date('2026-10-13T02:00:00.020Z') });
      });
      afterEach(() => jest.useRealTimers());

      it('sends one email and one alert for a domain failing that night', async () => {
        mockAlerts.emit.mockClear();
        mockRepository.find.mockResolvedValue([verifiedDomain]);
        mockDomainsService.checkVerificationRecord.mockResolvedValue(MISSING);
        const other = new DomainMonitorService(
          mockRepository as any,
          mockDomainsService as any,
          mockEmailService as any,
          mockAlerts as any,
          inMemoryJobLock(lockStore).lock,
        );

        await Promise.all([
          service.checkVerifiedDomains(),
          other.checkVerifiedDomains(),
        ]);

        expect(mockRepository.find).toHaveBeenCalledTimes(1);
        expect(
          mockEmailService.sendDomainVerificationFailed,
        ).toHaveBeenCalledTimes(1);
        expect(mockAlerts.emit).toHaveBeenCalledTimes(1);
      });

      it('runs again the next night', async () => {
        mockRepository.find.mockResolvedValue([]);
        await service.checkVerifiedDomains();
        jest.setSystemTime(new Date('2026-10-14T02:00:00.020Z'));
        await service.checkVerifiedDomains();
        expect(mockRepository.find).toHaveBeenCalledTimes(2);
      });
    });

    it('does nothing when TXT records are still present', async () => {
      mockRepository.find.mockResolvedValue([verifiedDomain]);
      mockDomainsService.checkVerificationRecord.mockResolvedValue(VERIFIED);

      await service.checkVerifiedDomains();

      expect(mockRepository.update).not.toHaveBeenCalled();
      expect(
        mockEmailService.sendDomainVerificationFailed,
      ).not.toHaveBeenCalled();
    });

    it('marks domain as unverified and sends email when TXT record is missing', async () => {
      mockRepository.find.mockResolvedValue([verifiedDomain]);
      mockDomainsService.checkVerificationRecord.mockResolvedValue(MISSING);

      await service.checkVerifiedDomains();

      expect(mockRepository.update).toHaveBeenCalledWith('d1', {
        isVerified: false,
        verificationCheckFailures: 0,
      });
      expect(
        mockEmailService.sendDomainVerificationFailed,
      ).toHaveBeenCalledWith({
        userId: 'u1',
        username: 'testuser',
        email: 'test@example.com',
        hostname: 'example.com',
        verificationCode: 'krakenkey-site-verification=abc',
      });
      expect(mockAlerts.emit).toHaveBeenCalledWith(
        expect.anything(),
        'domain.verification_failed',
        expect.objectContaining({
          subject: verifiedDomain.hostname,
          resource: { type: 'domain', id: verifiedDomain.id },
          details: { reason: 'TXT verification record not found' },
        }),
      );
      // Definitive answers are never retried.
      expect(mockDomainsService.checkVerificationRecord).toHaveBeenCalledTimes(
        1,
      );
      expect(sleep).not.toHaveBeenCalled();
    });

    it('skips email when domain has no owner', async () => {
      const domainNoOwner = {
        ...verifiedDomain,
        owner: undefined as any,
      };
      mockRepository.find.mockResolvedValue([domainNoOwner]);
      mockDomainsService.checkVerificationRecord.mockResolvedValue(MISSING);

      await service.checkVerifiedDomains();

      expect(mockRepository.update).toHaveBeenCalledWith('d1', {
        isVerified: false,
        verificationCheckFailures: 0,
      });
      expect(
        mockEmailService.sendDomainVerificationFailed,
      ).not.toHaveBeenCalled();
    });

    it('continues processing other domains when one errors', async () => {
      const domain2 = { ...verifiedDomain, id: 'd2', hostname: 'other.com' };
      mockRepository.find.mockResolvedValue([verifiedDomain, domain2]);
      mockDomainsService.checkVerificationRecord
        .mockRejectedValueOnce(new Error('DNS fail'))
        .mockResolvedValueOnce(MISSING);

      await service.checkVerifiedDomains();

      // First domain errored, second was processed
      expect(mockRepository.update).toHaveBeenCalledWith('d2', {
        isVerified: false,
        verificationCheckFailures: 0,
      });
    });

    it('resets the failed-check count when the record is found again', async () => {
      mockRepository.find.mockResolvedValue([
        { ...verifiedDomain, verificationCheckFailures: 2 },
      ]);
      mockDomainsService.checkVerificationRecord.mockResolvedValue(VERIFIED);

      await service.checkVerifiedDomains();

      expect(mockRepository.update).toHaveBeenCalledTimes(1);
      expect(mockRepository.update).toHaveBeenCalledWith('d1', {
        verificationCheckFailures: 0,
      });
      expect(
        mockEmailService.sendDomainVerificationFailed,
      ).not.toHaveBeenCalled();
      expect(mockAlerts.emit).not.toHaveBeenCalled();
    });

    describe('when the DNS lookup gets no answer', () => {
      it('retries and does nothing when a retry finds the record', async () => {
        mockRepository.find.mockResolvedValue([verifiedDomain]);
        mockDomainsService.checkVerificationRecord
          .mockResolvedValueOnce(SERVFAIL)
          .mockResolvedValueOnce(VERIFIED);

        await service.checkVerifiedDomains();

        expect(
          mockDomainsService.checkVerificationRecord,
        ).toHaveBeenCalledTimes(2);
        expect(sleep).toHaveBeenCalledTimes(1);
        expect(sleep).toHaveBeenCalledWith(INCONCLUSIVE_RETRY_DELAYS_MS[0]);
        expect(mockRepository.update).not.toHaveBeenCalled();
        expect(
          mockEmailService.sendDomainVerificationFailed,
        ).not.toHaveBeenCalled();
        expect(mockAlerts.emit).not.toHaveBeenCalled();
      });

      it('unverifies as missing when a retry gets a definitive answer', async () => {
        mockRepository.find.mockResolvedValue([verifiedDomain]);
        mockDomainsService.checkVerificationRecord
          .mockResolvedValueOnce(SERVFAIL)
          .mockResolvedValueOnce({ status: 'missing', errorCode: 'ENODATA' });

        await service.checkVerifiedDomains();

        expect(mockRepository.update).toHaveBeenCalledWith('d1', {
          isVerified: false,
          verificationCheckFailures: 0,
        });
        expect(
          mockEmailService.sendDomainVerificationFailed,
        ).toHaveBeenCalledWith(
          expect.not.objectContaining({ dnsError: expect.anything() }),
        );
      });

      it('keeps the domain verified, sends nothing and counts the run when every attempt fails', async () => {
        mockRepository.find.mockResolvedValue([verifiedDomain]);
        mockDomainsService.checkVerificationRecord.mockResolvedValue(SERVFAIL);

        await service.checkVerifiedDomains();

        expect(
          mockDomainsService.checkVerificationRecord,
        ).toHaveBeenCalledTimes(1 + INCONCLUSIVE_RETRY_DELAYS_MS.length);
        expect(sleep.mock.calls.map(([ms]) => ms as number)).toEqual(
          INCONCLUSIVE_RETRY_DELAYS_MS,
        );
        expect(mockRepository.update).toHaveBeenCalledTimes(1);
        expect(mockRepository.update).toHaveBeenCalledWith('d1', {
          verificationCheckFailures: 1,
        });
        expect(
          mockEmailService.sendDomainVerificationFailed,
        ).not.toHaveBeenCalled();
        expect(mockAlerts.emit).not.toHaveBeenCalled();
      });

      it('increments an existing count below the limit', async () => {
        mockRepository.find.mockResolvedValue([
          {
            ...verifiedDomain,
            verificationCheckFailures: MAX_INCONCLUSIVE_RUNS - 2,
          },
        ]);
        mockDomainsService.checkVerificationRecord.mockResolvedValue(SERVFAIL);

        await service.checkVerifiedDomains();

        expect(mockRepository.update).toHaveBeenCalledWith('d1', {
          verificationCheckFailures: MAX_INCONCLUSIVE_RUNS - 1,
        });
        expect(
          mockEmailService.sendDomainVerificationFailed,
        ).not.toHaveBeenCalled();
      });

      it(`unverifies on the ${MAX_INCONCLUSIVE_RUNS}rd run in a row, saying the record could not be checked`, async () => {
        expect(MAX_INCONCLUSIVE_RUNS).toBe(3);
        mockRepository.find.mockResolvedValue([
          { ...verifiedDomain, verificationCheckFailures: 2 },
        ]);
        mockDomainsService.checkVerificationRecord.mockResolvedValue(SERVFAIL);

        await service.checkVerifiedDomains();

        expect(mockRepository.update).toHaveBeenCalledTimes(1);
        expect(mockRepository.update).toHaveBeenCalledWith('d1', {
          isVerified: false,
          verificationCheckFailures: 0,
        });
        expect(
          mockEmailService.sendDomainVerificationFailed,
        ).toHaveBeenCalledWith({
          userId: 'u1',
          username: 'testuser',
          email: 'test@example.com',
          hostname: 'example.com',
          verificationCode: 'krakenkey-site-verification=abc',
          dnsError: 'ESERVFAIL',
          failedChecks: 3,
        });
        expect(mockAlerts.emit).toHaveBeenCalledWith(
          'u1',
          'domain.verification_failed',
          {
            subject: 'example.com',
            resource: { type: 'domain', id: 'd1' },
            details: {
              reason:
                'TXT verification record could not be checked: DNS lookups failed on 3 daily checks in a row',
              dnsError: 'ESERVFAIL',
            },
          },
        );
      });

      it('walks a domain from verified to unverified over three nights', async () => {
        const row = { ...verifiedDomain, verificationCheckFailures: 0 };
        mockRepository.find.mockImplementation(() =>
          Promise.resolve([{ ...row }]),
        );
        mockRepository.update.mockImplementation(
          (_id: string, patch: Partial<Domain>) => {
            Object.assign(row, patch);
            return Promise.resolve({ affected: 1 });
          },
        );
        mockDomainsService.checkVerificationRecord.mockResolvedValue(SERVFAIL);

        jest.useFakeTimers({ now: new Date('2026-10-13T02:00:00Z') });
        try {
          for (let night = 1; night <= 3; night++) {
            await service.checkVerifiedDomains();
            jest.setSystemTime(new Date(Date.now() + 24 * 3600 * 1000));
            if (night < 3) {
              expect(row.isVerified).toBe(true);
              expect(row.verificationCheckFailures).toBe(night);
              expect(
                mockEmailService.sendDomainVerificationFailed,
              ).not.toHaveBeenCalled();
            }
          }
        } finally {
          jest.useRealTimers();
        }

        expect(row.isVerified).toBe(false);
        expect(row.verificationCheckFailures).toBe(0);
        expect(
          mockEmailService.sendDomainVerificationFailed,
        ).toHaveBeenCalledTimes(1);
        expect(mockAlerts.emit).toHaveBeenCalledTimes(1);
      });

      it('caps the total retry wait across a run', async () => {
        const domains = Array.from({ length: 40 }, (_, i) => ({
          ...verifiedDomain,
          id: `d${i}`,
          hostname: `h${i}.example.com`,
        }));
        mockRepository.find.mockResolvedValue(domains);
        mockDomainsService.checkVerificationRecord.mockResolvedValue(SERVFAIL);

        await service.checkVerifiedDomains();

        const waited = sleep.mock.calls.reduce(
          (sum: number, [ms]) => sum + (ms as number),
          0,
        );
        expect(waited).toBeGreaterThan(0);
        expect(waited).toBeLessThanOrEqual(RUN_RETRY_BUDGET_MS);
        // Every domain was still looked up at least once.
        expect(
          mockDomainsService.checkVerificationRecord.mock.calls.length,
        ).toBeGreaterThanOrEqual(40);
      });

      it('does not count the run when most lookups fail (resolver outage)', async () => {
        const domains = Array.from({ length: 10 }, (_, i) => ({
          ...verifiedDomain,
          id: `d${i}`,
          hostname: `h${i}.example.com`,
          verificationCheckFailures: 2,
        }));
        mockRepository.find.mockResolvedValue(domains);
        mockDomainsService.checkVerificationRecord.mockImplementation(
          (d: Domain) =>
            Promise.resolve(
              ['d0', 'd1', 'd2', 'd3'].includes(d.id) ? VERIFIED : SERVFAIL,
            ),
        );

        await service.checkVerifiedDomains();

        // Only the verified domains' counts are reset; nobody is unverified.
        expect(mockRepository.update).toHaveBeenCalledTimes(4);
        for (const call of mockRepository.update.mock.calls) {
          expect(call[1]).toEqual({ verificationCheckFailures: 0 });
        }
        expect(
          mockEmailService.sendDomainVerificationFailed,
        ).not.toHaveBeenCalled();
        expect(mockAlerts.emit).not.toHaveBeenCalled();
      });

      it('still counts a few failing domains among many healthy ones', async () => {
        const domains = Array.from({ length: 10 }, (_, i) => ({
          ...verifiedDomain,
          id: `d${i}`,
          hostname: `h${i}.example.com`,
        }));
        mockRepository.find.mockResolvedValue(domains);
        mockDomainsService.checkVerificationRecord.mockImplementation(
          (d: Domain) => Promise.resolve(d.id === 'd9' ? SERVFAIL : VERIFIED),
        );

        await service.checkVerifiedDomains();

        expect(mockRepository.update).toHaveBeenCalledTimes(1);
        expect(mockRepository.update).toHaveBeenCalledWith('d9', {
          verificationCheckFailures: 1,
        });
      });
    });

    describe('with real DNS classification', () => {
      let realService: DomainMonitorService;

      beforeEach(() => {
        const domainsService = new DomainsService(
          mockRepository as any,
          {} as any,
          { domainsVerifiedTotal: { inc: jest.fn() } } as any,
          {} as any,
          { record: jest.fn(), markFirst: jest.fn() } as any,
        );
        realService = new DomainMonitorService(
          mockRepository as any,
          domainsService,
          mockEmailService as any,
          mockAlerts as any,
          inMemoryJobLock().lock,
        );
        mockRepository.find.mockResolvedValue([verifiedDomain]);
      });

      it('leaves the domain alone when the code is found', async () => {
        mockResolveTxt.mockResolvedValue([[verifiedDomain.verificationCode]]);

        await realService.checkVerifiedDomains();

        expect(mockRepository.update).not.toHaveBeenCalled();
      });

      it.each([
        ['ENODATA', () => Promise.reject(dnsError('ENODATA'))],
        ['ENOTFOUND', () => Promise.reject(dnsError('ENOTFOUND'))],
        ['a TXT record with the wrong code', () => Promise.resolve([['nope']])],
      ])('unverifies at once on %s', async (_name, answer) => {
        mockResolveTxt.mockImplementation(answer);

        await realService.checkVerifiedDomains();

        expect(mockResolveTxt).toHaveBeenCalledTimes(1);
        expect(mockRepository.update).toHaveBeenCalledWith('d1', {
          isVerified: false,
          verificationCheckFailures: 0,
        });
        expect(
          mockEmailService.sendDomainVerificationFailed,
        ).toHaveBeenCalledTimes(1);
      });

      it('recovers from a SERVFAIL on retry', async () => {
        mockResolveTxt
          .mockRejectedValueOnce(dnsError('ESERVFAIL'))
          .mockResolvedValueOnce([[verifiedDomain.verificationCode]]);

        await realService.checkVerifiedDomains();

        expect(mockResolveTxt).toHaveBeenCalledTimes(2);
        expect(mockRepository.update).not.toHaveBeenCalled();
        expect(
          mockEmailService.sendDomainVerificationFailed,
        ).not.toHaveBeenCalled();
      });

      it('counts a persistent SERVFAIL without unverifying or emailing', async () => {
        mockResolveTxt.mockRejectedValue(dnsError('ESERVFAIL'));

        await realService.checkVerifiedDomains();

        expect(mockResolveTxt).toHaveBeenCalledTimes(3);
        expect(mockRepository.update).toHaveBeenCalledWith('d1', {
          verificationCheckFailures: 1,
        });
        expect(
          mockEmailService.sendDomainVerificationFailed,
        ).not.toHaveBeenCalled();
        expect(mockAlerts.emit).not.toHaveBeenCalled();
      });
    });

    it('handles empty list of verified domains', async () => {
      mockRepository.find.mockResolvedValue([]);

      await service.checkVerifiedDomains();

      expect(mockDomainsService.checkVerificationRecord).not.toHaveBeenCalled();
      expect(mockRepository.update).not.toHaveBeenCalled();
    });
  });
});
