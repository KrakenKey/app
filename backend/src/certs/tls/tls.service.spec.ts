import { mockManager } from '../../billing/limits/account-lock.testing';
import { CertificateUsage } from './entities/certificate-usage.entity';
import { Test, TestingModule } from '@nestjs/testing';
import {
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
} from '@nestjs/common';
import { In, IsNull, Not } from 'typeorm';
import { TlsService } from './tls.service';
import { CsrUtilService } from './util/csr-util.service';
import { CertUtilService } from './util/cert-util.service';
import { DomainsService } from '../../domains/domains.service';
import { AcmeIssuerStrategy } from './strategies/acme-issuer.strategy';
import { getRepositoryToken } from '@nestjs/typeorm';
import { TlsCrt } from './entities/tls-crt.entity';
import { User } from '../../users/entities/user.entity';
import { getQueueToken } from '@nestjs/bullmq';
import type { ParsedCsr } from '@krakenkey/shared';
import { EmailService } from '../../notifications/email.service';
import { AlertsService } from '../../notifications/channels/alerts.service';
import { BillingService } from '../../billing/billing.service';
import { MetricsService } from '../../metrics/metrics.service';

describe('TlsService', () => {
  const mockAlerts = { emit: jest.fn().mockResolvedValue(0) };
  let service: TlsService;
  let csrUtilService: CsrUtilService;
  let certUtilService: CertUtilService;
  let domainsService: DomainsService;
  let mockAcme: Record<string, jest.Mock>;
  let mockUsage: { sum: jest.Mock };
  let mockRepository: any;
  let mockQueue: any;
  let billingService: { resolveUserTier: jest.Mock };
  /** Renewals claimed through mockRepository.update, waiting for a slot. */
  let claimed: { id: number; renewalQueuedAt: Date }[];

  const userId = 'user123';

  /** The claim renew/renewInternal make: issued -> renewing, queued. */
  const claimOf = (id: number, extra: Record<string, unknown> = {}) => [
    { id, status: 'issued', ...extra },
    expect.objectContaining({
      status: 'renewing',
      renewalQueuedAt: expect.any(Date),
    }),
  ];
  /** A renewal job added for this certificate. */
  const renewalJob = (certId: number) => ({
    name: 'tlsCertRenewal',
    data: { certId, inFlightSince: expect.any(Number) },
    opts: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
      jobId: expect.stringMatching(new RegExp(`^renewal-${certId}-\\d+$`)),
    },
  });
  const started = { status: 'renewing', skipped: false, queued: false };
  /** renew() reads the cert, then re-reads it after trying to start it. */
  const stillQueuedAfter = (cert: Record<string, unknown>) =>
    mockRepository.findOneBy.mockResolvedValueOnce(cert).mockResolvedValueOnce({
      ...cert,
      status: 'renewing',
      renewalQueuedAt: new Date(),
    });

  beforeEach(async () => {
    mockRepository = {
      save: jest.fn().mockResolvedValue({ id: 1, status: 'pending' }),
      create: jest.fn().mockReturnValue({}),
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      findOneBy: jest.fn().mockResolvedValue(null),
      update: jest.fn(
        (criteria: { id?: number; status?: string }, changes: any) => {
          if (criteria?.status === 'issued' && changes?.renewalQueuedAt) {
            claimed.push({
              id: criteria.id!,
              renewalQueuedAt: changes.renewalQueuedAt,
            });
          }
          return Promise.resolve({ affected: 1 });
        },
      ),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      count: jest.fn().mockResolvedValue(0),
    };
    // The queue lookup in startQueuedRenewals sees the claimed renewals
    claimed = [];
    mockRepository.find = jest.fn(
      ({ where }: { where?: { renewalQueuedAt?: unknown } } = {}) =>
        Promise.resolve(where?.renewalQueuedAt ? claimed : []),
    );
    mockUsage = { sum: jest.fn().mockResolvedValue(null) };
    mockRepository.manager = mockManager(
      [TlsCrt, mockRepository],
      [CertificateUsage, mockUsage],
    );

    mockQueue = {
      add: jest.fn().mockResolvedValue({}),
      addBulk: jest.fn().mockResolvedValue([]),
    };

    mockAcme = {
      issue: jest.fn(),
      revoke: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TlsService,
        {
          provide: CsrUtilService,
          useValue: {
            validateAndParse: jest.fn().mockReturnValue({
              raw: 'pem-data',
              parsed: {},
              domains: ['example.com'],
              publicKeyLength: 2048,
            }),
            isAuthorized: jest.fn(),
          },
        },
        {
          provide: DomainsService,
          useValue: {
            findAllVerified: jest.fn().mockResolvedValue([
              { hostname: 'example.com', isVerified: true },
              { hostname: 'www.example.com', isVerified: true },
            ]),
          },
        },
        {
          provide: CertUtilService,
          useValue: {
            getDetails: jest.fn().mockReturnValue({
              serialNumber: '03A1B2C3D4E5F6',
              issuer: "C=US, O=Let's Encrypt, CN=R3",
              subject: 'CN=example.com',
              validFrom: '2025-06-15T00:00:00.000Z',
              validTo: '2026-06-15T00:00:00.000Z',
              keyType: 'RSA',
              keySize: 2048,
              fingerprint: 'AB:CD:EF:01:23:45:67:89',
            }),
            getChainInfo: jest.fn().mockReturnValue({
              leafCert: {
                serialNumber: '03A1B2C3D4E5F6',
                issuer: "C=US, O=Let's Encrypt, CN=R3",
                subject: 'CN=example.com',
                validFrom: '2025-06-15T00:00:00.000Z',
                validTo: '2026-06-15T00:00:00.000Z',
                keyType: 'RSA',
                keySize: 2048,
                fingerprint: 'AB:CD:EF:01:23:45:67:89',
              },
              intermediates: [],
              fullChainPem: 'full-chain-pem',
            }),
          },
        },
        {
          provide: AcmeIssuerStrategy,
          useValue: mockAcme,
        },
        {
          provide: getRepositoryToken(TlsCrt),
          useValue: mockRepository,
        },
        {
          provide: getRepositoryToken(User),
          useValue: {
            findOne: jest.fn().mockResolvedValue(null),
            find: jest.fn().mockResolvedValue([]),
          },
        },
        {
          provide: getQueueToken('tlsCertIssuance'),
          useValue: mockQueue,
        },
        { provide: AlertsService, useValue: mockAlerts },
        {
          provide: MetricsService,
          useValue: { certIssuanceTotal: { inc: jest.fn() } },
        },
        {
          provide: EmailService,
          useValue: {
            sendCertIssued: jest.fn(),
            sendCertRenewed: jest.fn(),
            sendCertExpiryWarning: jest.fn(),
            sendCertFailed: jest.fn(),
            sendCertRevoked: jest.fn(),
            sendPlanLimitReached: jest.fn(),
          },
        },
        {
          provide: BillingService,
          useValue: {
            resolveUserTier: jest.fn().mockResolvedValue('free'),
            getResourceCountUserIds: jest
              .fn()
              .mockImplementation((uid: string) => Promise.resolve([uid])),
          },
        },
      ],
    }).compile();

    service = module.get<TlsService>(TlsService);
    csrUtilService = module.get<CsrUtilService>(CsrUtilService);
    certUtilService = module.get<CertUtilService>(CertUtilService);
    domainsService = module.get<DomainsService>(DomainsService);
    billingService = module.get(BillingService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  // ─── findAll ──────────────────────────────────────────────────────────
  describe('findAll', () => {
    it('returns certs for user', async () => {
      const certs = [{ id: 1 }, { id: 2 }];
      mockRepository.find.mockResolvedValue(certs);

      expect(await service.findAll(userId)).toEqual(certs);
      expect(mockRepository.find).toHaveBeenCalledWith({
        where: { userId },
      });
    });
  });

  // ─── toResponses (renewAfter) ─────────────────────────────────────────
  describe('toResponses', () => {
    const DAY = 86_400_000;
    const expiresAt = new Date('2026-12-31T00:00:00.000Z');
    const issued = (over: Record<string, unknown> = {}) =>
      ({
        id: 1,
        userId,
        status: 'issued',
        expiresAt,
        ariWindowStart: null,
        managedBy: null,
        ...over,
      }) as unknown as TlsCrt;

    it('uses the plan window: 10 days on free', async () => {
      billingService.resolveUserTier.mockResolvedValue('free');

      const [res] = await service.toResponses([issued()]);

      expect(res.renewAfter).toBe(
        new Date(expiresAt.getTime() - 10 * DAY).toISOString(),
      );
      expect(billingService.resolveUserTier).toHaveBeenCalledWith(userId);
    });

    it('uses the plan window: 30 days on paid plans', async () => {
      billingService.resolveUserTier.mockResolvedValue('business');

      const [res] = await service.toResponses([issued()]);

      expect(res.renewAfter).toBe(
        new Date(expiresAt.getTime() - 30 * DAY).toISOString(),
      );
    });

    it('gives connector-managed certs at least 30 days, even on free', async () => {
      billingService.resolveUserTier.mockResolvedValue('free');

      const [res] = await service.toResponses([
        issued({ managedBy: 'connector' }),
      ]);

      expect(res.renewAfter).toBe(
        new Date(expiresAt.getTime() - 30 * DAY).toISOString(),
      );
    });

    it('uses a routine ARI window start for a connector-managed cert', async () => {
      billingService.resolveUserTier.mockResolvedValue('pro');
      const ariWindowStart = new Date(expiresAt.getTime() - 45 * DAY);

      const [res] = await service.toResponses([
        issued({ managedBy: 'connector', ariWindowStart }),
      ]);

      expect(res.renewAfter).toBe(ariWindowStart.toISOString());
    });

    it('ignores a routine ARI window for other certs, as the server does', async () => {
      billingService.resolveUserTier.mockResolvedValue('free');
      const ariWindowStart = new Date(expiresAt.getTime() - 30 * DAY);

      const [res] = await service.toResponses([issued({ ariWindowStart })]);

      expect(res.renewAfter).toBe(
        new Date(expiresAt.getTime() - 10 * DAY).toISOString(),
      );
    });

    it('uses the ARI window start for other certs once the CA asked for early replacement', async () => {
      billingService.resolveUserTier.mockResolvedValue('pro');
      const ariWindowStart = new Date(expiresAt.getTime() - 45 * DAY);

      const [res] = await service.toResponses([
        issued({ ariWindowStart, ariReplacementRequestedAt: new Date() }),
      ]);

      expect(res.renewAfter).toBe(ariWindowStart.toISOString());
    });

    it('keeps the plan window when the ARI window starts later', async () => {
      billingService.resolveUserTier.mockResolvedValue('pro');
      const ariWindowStart = new Date(expiresAt.getTime() - 10 * DAY);

      const [res] = await service.toResponses([
        issued({ managedBy: 'connector', ariWindowStart }),
      ]);

      expect(res.renewAfter).toBe(
        new Date(expiresAt.getTime() - 30 * DAY).toISOString(),
      );
    });

    it('is null for a certificate that is not issued yet', async () => {
      const [res] = await service.toResponses([
        issued({ status: 'pending', expiresAt: null }),
      ]);

      expect(res.renewAfter).toBeNull();
      expect(billingService.resolveUserTier).not.toHaveBeenCalled();
    });

    it('keeps the stored fields and looks up each owner plan once', async () => {
      billingService.resolveUserTier.mockResolvedValue('free');

      const res = await service.toResponses([
        issued({ id: 1 }),
        issued({ id: 2 }),
        issued({ id: 3, userId: 'other-user' }),
      ]);

      expect(res.map((c) => c.id)).toEqual([1, 2, 3]);
      expect(res[0]).toMatchObject({ status: 'issued', managedBy: null });
      expect(billingService.resolveUserTier).toHaveBeenCalledTimes(2);
    });
  });

  // ─── create ───────────────────────────────────────────────────────────
  describe('create', () => {
    const createDto = { csrPem: 'valid-csr-pem' };

    it('should successfully create certificate when domain is authorized', async () => {
      jest.spyOn(csrUtilService, 'validateAndParse').mockResolvedValue({
        raw: 'pem-data',
        parsed: {} as ParsedCsr,
        domains: ['example.com'],
        publicKeyLength: 2048,
      });
      jest
        .spyOn(domainsService, 'findAllVerified')
        .mockResolvedValue([
          { id: 1, hostname: 'example.com', isVerified: true, userId } as any,
        ]);
      jest.spyOn(csrUtilService, 'isAuthorized').mockReturnValue(undefined);

      const result = await service.create(userId, createDto);

      expect(result).toEqual({ id: 1, status: 'pending' });
      expect(domainsService.findAllVerified).toHaveBeenCalledWith(userId);
      expect(csrUtilService.isAuthorized).toHaveBeenCalledWith(
        ['example.com'],
        ['example.com'],
      );
      expect(mockRepository.save).toHaveBeenCalledWith({
        rawCsr: 'pem-data',
        parsedCsr: {},
        status: 'pending',
        inFlightSince: expect.any(Date),
        userId,
      });
      // The job carries the row's inFlightSince as its fencing token
      const { inFlightSince } = mockRepository.save.mock.calls[0][0];
      expect(mockQueue.add).toHaveBeenCalledWith(
        'tlsCertIssuance',
        { certId: 1, inFlightSince: inFlightSince.getTime() },
        { attempts: 3, backoff: { type: 'exponential', delay: 5000 } },
      );
    });

    it('should throw error when user has no verified domains', async () => {
      jest.spyOn(domainsService, 'findAllVerified').mockResolvedValue([]);

      await expect(service.create(userId, createDto)).rejects.toThrow(
        BadRequestException,
      );
      await expect(service.create(userId, createDto)).rejects.toThrow(
        /No verified domains found/,
      );
    });

    it('should throw error when CSR contains unauthorized domain', async () => {
      jest.spyOn(csrUtilService, 'validateAndParse').mockResolvedValue({
        raw: 'pem-data',
        parsed: {} as ParsedCsr,
        domains: ['example.com', 'unauthorized.com'],
        publicKeyLength: 2048,
      });
      jest
        .spyOn(domainsService, 'findAllVerified')
        .mockResolvedValue([
          { id: 1, hostname: 'example.com', isVerified: true, userId } as any,
        ]);
      jest.spyOn(csrUtilService, 'isAuthorized').mockImplementation(() => {
        throw new BadRequestException(
          'Domain unauthorized.com is not verified',
        );
      });

      await expect(service.create(userId, createDto)).rejects.toThrow(
        BadRequestException,
      );
      await expect(service.create(userId, createDto)).rejects.toThrow(
        /not verified/,
      );
    });

    it('should allow CSR with multiple authorized domains', async () => {
      jest.spyOn(csrUtilService, 'validateAndParse').mockResolvedValue({
        raw: 'pem-data',
        parsed: {} as ParsedCsr,
        domains: ['example.com', 'www.example.com', 'api.example.com'],
        publicKeyLength: 2048,
      });
      jest.spyOn(domainsService, 'findAllVerified').mockResolvedValue([
        { id: 1, hostname: 'example.com', isVerified: true, userId } as any,
        {
          id: 2,
          hostname: 'www.example.com',
          isVerified: true,
          userId,
        } as any,
        {
          id: 3,
          hostname: 'api.example.com',
          isVerified: true,
          userId,
        } as any,
      ]);
      jest.spyOn(csrUtilService, 'isAuthorized').mockReturnValue(undefined);

      const result = await service.create(userId, createDto);

      expect(result).toEqual({ id: 1, status: 'pending' });
      expect(csrUtilService.isAuthorized).toHaveBeenCalledWith(
        ['example.com', 'www.example.com', 'api.example.com'],
        ['example.com', 'www.example.com', 'api.example.com'],
      );
    });

    it('should accept ECDSA CSRs with correct bit length', async () => {
      jest.spyOn(csrUtilService, 'validateAndParse').mockResolvedValue({
        raw: 'pem-data',
        parsed: {} as ParsedCsr,
        domains: ['example.com'],
        publicKeyLength: 384, // ECDSA P-384
      });
      jest
        .spyOn(domainsService, 'findAllVerified')
        .mockResolvedValue([
          { id: 1, hostname: 'example.com', isVerified: true, userId } as any,
        ]);
      jest.spyOn(csrUtilService, 'isAuthorized').mockReturnValue(undefined);

      const result = await service.create(userId, createDto);
      expect(result).toEqual({ id: 1, status: 'pending' });
    });
  });

  // ─── create idempotency ───────────────────────────────────────────────
  describe('create idempotency', () => {
    const createDto = { csrPem: 'valid-csr-pem' };
    let mockRedis: { set: jest.Mock; get: jest.Mock; del: jest.Mock };

    beforeEach(() => {
      mockRedis = {
        set: jest.fn().mockResolvedValue('OK'),
        get: jest.fn().mockResolvedValue(null),
        del: jest.fn().mockResolvedValue(1),
      };
      mockQueue.client = Promise.resolve(mockRedis);

      jest.spyOn(csrUtilService, 'validateAndParse').mockResolvedValue({
        raw: 'pem-data',
        parsed: {} as ParsedCsr,
        domains: ['example.com'],
        publicKeyLength: 2048,
      });
      jest
        .spyOn(domainsService, 'findAllVerified')
        .mockResolvedValue([
          { id: 1, hostname: 'example.com', isVerified: true, userId } as any,
        ]);
      jest.spyOn(csrUtilService, 'isAuthorized').mockReturnValue(undefined);
    });

    it('claims the idempotency key and stores the cert id on success', async () => {
      const result = await service.create(userId, createDto);

      expect(result).toEqual({ id: 1, status: 'pending' });
      // First set: NX claim with pending marker; second set: cert id.
      expect(mockRedis.set).toHaveBeenNthCalledWith(
        1,
        expect.stringMatching(new RegExp(`^tls:idem:${userId}:[0-9a-f]{64}$`)),
        '__pending__',
        'EX',
        60,
        'NX',
      );
      expect(mockRedis.set).toHaveBeenNthCalledWith(
        2,
        expect.stringMatching(new RegExp(`^tls:idem:${userId}:[0-9a-f]{64}$`)),
        '1',
        'EX',
        900,
      );
    });

    it('replays the original response for a duplicate request', async () => {
      mockRedis.set.mockResolvedValue(null); // claim fails
      mockRedis.get.mockResolvedValue('42');
      mockRepository.findOneBy.mockResolvedValue({ id: 42, status: 'issuing' });

      const result = await service.create(userId, createDto);

      expect(result).toEqual({ id: 42, status: 'issuing' });
      expect(mockRepository.save).not.toHaveBeenCalled();
      expect(mockQueue.add).not.toHaveBeenCalled();
    });

    it('returns 409 when an identical request is still in flight', async () => {
      mockRedis.set.mockResolvedValue(null);
      mockRedis.get.mockResolvedValue('__pending__');

      await expect(service.create(userId, createDto)).rejects.toMatchObject({
        status: 409,
      });
      expect(mockRepository.save).not.toHaveBeenCalled();
    });

    it('creates a fresh cert when the cached cert failed', async () => {
      mockRedis.set
        .mockResolvedValueOnce(null) // initial claim fails
        .mockResolvedValueOnce('OK') // re-claim after stale key removal
        .mockResolvedValue('OK'); // stores new cert id
      mockRedis.get.mockResolvedValue('42');
      mockRepository.findOneBy.mockResolvedValue({ id: 42, status: 'failed' });

      const result = await service.create(userId, createDto);

      expect(result).toEqual({ id: 1, status: 'pending' });
      expect(mockRedis.del).toHaveBeenCalled();
      expect(mockRepository.save).toHaveBeenCalled();
    });

    it('releases the claim when creation fails', async () => {
      mockQueue.add.mockRejectedValue(new Error('queue down'));

      await expect(service.create(userId, createDto)).rejects.toThrow(
        'queue down',
      );
      expect(mockRedis.del).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`^tls:idem:${userId}:`)),
      );
    });

    it('leaves no certificate behind when the job cannot be queued', async () => {
      mockQueue.add.mockRejectedValue(new Error('queue down'));
      mockRepository.delete.mockResolvedValue({ affected: 1 });

      await expect(service.create(userId, createDto)).rejects.toThrow(
        'queue down',
      );
      // Only while no job has touched it
      expect(mockRepository.delete).toHaveBeenCalledWith({
        id: 1,
        status: 'pending',
        inFlightSince: expect.any(Date),
      });
    });

    it('succeeds when the job was queued although Redis gave an error', async () => {
      mockQueue.add.mockRejectedValue(new Error('Connection is closed.'));
      // A worker has the certificate already
      mockRepository.delete.mockResolvedValue({ affected: 0 });

      await expect(service.create(userId, createDto)).resolves.toEqual({
        id: 1,
        status: 'pending',
      });
      expect(mockRedis.del).not.toHaveBeenCalled();
    });

    it('proceeds without idempotency when Redis is unavailable', async () => {
      mockRedis.set.mockRejectedValue(new Error('redis down'));

      const result = await service.create(userId, createDto);

      expect(result).toEqual({ id: 1, status: 'pending' });
      expect(mockRepository.save).toHaveBeenCalled();
    });
  });

  // ─── pending certificates (awaiting_csr) ──────────────────────────────
  describe('create by names (awaiting_csr)', () => {
    const namesDto = {
      names: ['WWW.Example.com', 'example.com', 'www.example.com'],
      managedBy: 'connector' as const,
    };
    const ACTIVE = In(['issued', 'awaiting_csr']);
    const IN_FLIGHT = In(['pending', 'issuing', 'renewing']);
    const countWhere = (call: unknown[]) =>
      (call[0] as { where: Record<string, unknown> }).where;

    beforeEach(() => {
      mockRepository.save.mockResolvedValue({ id: 7, status: 'awaiting_csr' });
    });

    it('creates an awaiting_csr certificate without a CSR or a job', async () => {
      const result = await service.create(userId, namesDto);

      expect(result).toEqual({ id: 7, status: 'awaiting_csr' });
      expect(csrUtilService.validateAndParse).not.toHaveBeenCalled();
      expect(mockRepository.save).toHaveBeenCalledWith({
        rawCsr: null,
        parsedCsr: null,
        // Lowercased and deduplicated, first name first
        requestedNames: ['www.example.com', 'example.com'],
        status: 'awaiting_csr',
        managedBy: 'connector',
        autoRenew: false,
        userId,
      });
      expect(mockQueue.add).not.toHaveBeenCalled();
    });

    it('checks the names against the verified domains like CSR names', async () => {
      await service.create(userId, namesDto);

      expect(domainsService.findAllVerified).toHaveBeenCalledWith(userId);
      expect(csrUtilService.isAuthorized).toHaveBeenCalledWith(
        ['www.example.com', 'example.com'],
        ['example.com', 'www.example.com'],
      );
    });

    it('refuses when the account has no verified domains', async () => {
      jest.spyOn(domainsService, 'findAllVerified').mockResolvedValue([]);

      await expect(service.create(userId, namesDto)).rejects.toThrow(
        /No verified domains found/,
      );
      expect(mockRepository.save).not.toHaveBeenCalled();
    });

    it('refuses a name outside the verified domains', async () => {
      jest.spyOn(csrUtilService, 'isAuthorized').mockImplementation(() => {
        throw new BadRequestException(
          'CSR contains unauthorized domains: other.com',
        );
      });

      await expect(
        service.create(userId, {
          names: ['other.com'],
          managedBy: 'connector',
        }),
      ).rejects.toThrow(BadRequestException);
      expect(mockRepository.save).not.toHaveBeenCalled();
    });

    it('keeps an API key limited to domains to names under them', async () => {
      await expect(
        service.create(userId, namesDto, {
          restrictToHostnames: ['www.example.com'],
        }),
      ).rejects.toThrow(ForbiddenException);
      expect(mockRepository.save).not.toHaveBeenCalled();

      await expect(
        service.create(
          userId,
          { names: ['a.www.example.com'], managedBy: 'connector' },
          { restrictToHostnames: ['www.example.com'] },
        ),
      ).resolves.toEqual({ id: 7, status: 'awaiting_csr' });
    });

    it('needs exactly one of csrPem and names', async () => {
      await expect(
        service.create(userId, { csrPem: 'pem', ...namesDto }),
      ).rejects.toThrow('Send exactly one of csrPem or names');
      await expect(service.create(userId, {})).rejects.toThrow(
        'Send exactly one of csrPem or names',
      );
      expect(mockRepository.save).not.toHaveBeenCalled();
    });

    it("needs managedBy: 'connector' with names, and refuses it with a CSR", async () => {
      await expect(
        service.create(userId, { names: ['example.com'] }),
      ).rejects.toThrow(/names needs managedBy: 'connector'/);
      await expect(
        service.create(userId, {
          names: ['example.com'],
          managedBy: null as any,
        }),
      ).rejects.toThrow(/names needs managedBy: 'connector'/);
      await expect(
        service.create(userId, { csrPem: 'pem', managedBy: 'connector' }),
      ).rejects.toThrow(/managedBy is only accepted with names/);
      await expect(
        service.create(userId, { csrPem: 'pem', managedBy: null as any }),
      ).rejects.toThrow(/managedBy is only accepted with names/);
      expect(mockRepository.save).not.toHaveBeenCalled();
    });

    it('skips the concurrent pending limit', async () => {
      // Every in-flight slot taken: a CSR request would get 402
      mockRepository.count.mockImplementation(
        ({ where }: { where: { status: unknown } }) =>
          Promise.resolve(
            JSON.stringify(where.status) === JSON.stringify(IN_FLIGHT)
              ? 100
              : 0,
          ),
      );

      await expect(service.create(userId, namesDto)).resolves.toEqual({
        id: 7,
        status: 'awaiting_csr',
      });
      expect(
        mockRepository.count.mock.calls.map((c: unknown[]) => countWhere(c)),
      ).not.toContainEqual(expect.objectContaining({ status: IN_FLIGHT }));
    });

    it('counts toward the total active certificate limit', async () => {
      // Free plan: 10 active
      mockRepository.count.mockImplementation(
        ({ where }: { where: { status: unknown } }) =>
          Promise.resolve(
            JSON.stringify(where.status) === JSON.stringify(ACTIVE) ? 10 : 0,
          ),
      );

      await expect(service.create(userId, namesDto)).rejects.toMatchObject({
        status: 402,
        response: expect.objectContaining({
          message: 'Total active certificate limit reached',
        }),
      });
      expect(mockRepository.save).not.toHaveBeenCalled();
    });

    it('is refused by the monthly limit', async () => {
      mockRepository.count.mockImplementation(
        ({ where }: { where: { createdAt?: unknown } }) =>
          Promise.resolve(where.createdAt ? 5 : 0),
      );

      await expect(service.create(userId, namesDto)).rejects.toMatchObject({
        status: 402,
        response: expect.objectContaining({
          message: 'Monthly certificate limit reached',
        }),
      });
    });

    it('is idempotent on the set of names', async () => {
      const mockRedis = {
        set: jest.fn().mockResolvedValue('OK'),
        get: jest.fn().mockResolvedValue(null),
        del: jest.fn().mockResolvedValue(1),
      };
      mockQueue.client = Promise.resolve(mockRedis);

      await service.create(userId, namesDto);
      await service.create(userId, {
        names: ['example.com', 'www.example.com'],
        managedBy: 'connector',
      });

      const keys = mockRedis.set.mock.calls
        .filter((c: unknown[]) => c[4] === 'NX')
        .map((c: unknown[]) => c[0]);
      expect(keys).toHaveLength(2);
      expect(keys[0]).toMatch(
        new RegExp(`^tls:idem:${userId}:names:[0-9a-f]{64}$`),
      );
      expect(keys[1]).toBe(keys[0]);
    });

    it('replays an awaiting_csr certificate for a repeated request', async () => {
      const mockRedis = {
        set: jest.fn().mockResolvedValue(null),
        get: jest.fn().mockResolvedValue('7'),
        del: jest.fn().mockResolvedValue(1),
      };
      mockQueue.client = Promise.resolve(mockRedis);
      mockRepository.findOneBy.mockResolvedValue({
        id: 7,
        status: 'awaiting_csr',
      });

      await expect(service.create(userId, namesDto)).resolves.toEqual({
        id: 7,
        status: 'awaiting_csr',
      });
      expect(mockRepository.save).not.toHaveBeenCalled();
    });
  });

  describe('concurrent pending limit for CSR requests', () => {
    it('counts pending, issuing and started renewals, not awaiting_csr or queued renewals', async () => {
      await service.create(userId, { csrPem: 'valid-csr-pem' });

      expect(mockRepository.count).toHaveBeenCalledWith({
        where: [
          { userId: In([userId]), status: In(['pending', 'issuing']) },
          {
            userId: In([userId]),
            status: 'renewing',
            renewalQueuedAt: IsNull(),
          },
        ],
      });
      expect(mockRepository.count).toHaveBeenCalledWith({
        where: {
          userId: In([userId]),
          status: In(['issued', 'awaiting_csr']),
        },
      });
    });
  });

  describe('renew an awaiting_csr certificate', () => {
    const createdAt = new Date('2026-10-01T12:00:00.000Z');
    const awaiting = () => ({
      id: 5,
      userId,
      status: 'awaiting_csr',
      rawCsr: null,
      parsedCsr: null,
      requestedNames: ['www.example.com', 'example.com'],
      managedBy: 'connector',
      autoRenew: false,
      expiresAt: null,
      createdAt,
    });
    const parsedFor = (cn: string, sans: string[]) =>
      ({
        subject: [{ name: 'commonName', shortName: 'CN', value: cn }],
        attributes: [],
        publicKey: { keyType: 'ECDSA', bitLength: 256 },
        extensions: [
          {
            name: 'subjectAltName',
            altNames: sans.map((value) => ({ type: 2, value })),
          },
        ],
      }) as unknown as ParsedCsr;
    const csrPem =
      '-----BEGIN CERTIFICATE REQUEST-----\nconnector\n-----END CERTIFICATE REQUEST-----';
    const mockCsr = (parsed: ParsedCsr, domains: string[]) =>
      (csrUtilService.validateAndParse as jest.Mock).mockResolvedValue({
        raw: 'connector-pem',
        parsed,
        domains,
        publicKeyLength: 256,
      });

    beforeEach(() => {
      mockRepository.findOneBy.mockResolvedValue(awaiting());
      mockCsr(parsedFor('Example.com', ['example.com', 'WWW.example.com']), [
        'Example.com',
        'WWW.example.com',
      ]);
    });

    it('goes back to waiting for a CSR when the job cannot be queued', async () => {
      mockRepository.update.mockResolvedValue({ affected: 1 });
      mockQueue.add.mockRejectedValue(new Error('redis down'));

      await expect(service.renew(5, userId, { csrPem })).rejects.toThrow(
        'redis down',
      );
      expect(mockRepository.update).toHaveBeenLastCalledWith(
        { id: 5, status: 'pending', inFlightSince: expect.any(Date) },
        expect.objectContaining({ status: 'awaiting_csr', rawCsr: null }),
      );
    });

    it('stores the CSR and queues a first issuance when the names match', async () => {
      const result = await service.renew(5, userId, { csrPem });

      expect(csrUtilService.validateAndParse).toHaveBeenCalledWith(csrPem);
      // Domains are checked again: one may have lost its verification
      expect(csrUtilService.isAuthorized).toHaveBeenCalledWith(
        ['Example.com', 'WWW.example.com'],
        ['example.com', 'www.example.com'],
      );
      expect(mockRepository.update).toHaveBeenCalledWith(
        { id: 5, status: 'awaiting_csr' },
        {
          rawCsr: 'connector-pem',
          parsedCsr: expect.objectContaining({ subject: expect.any(Array) }),
          status: 'pending',
          failureReason: null,
          inFlightSince: expect.any(Date),
        },
      );
      expect(mockQueue.add).toHaveBeenCalledWith(
        'tlsCertIssuance',
        { certId: 5, inFlightSince: expect.any(Number) },
        { attempts: 3, backoff: { type: 'exponential', delay: 5000 } },
      );
      expect(result).toEqual({ id: 5, status: 'pending', skipped: false });
    });

    it('needs a CSR', async () => {
      await expect(service.renew(5, userId)).rejects.toThrow(
        new BadRequestException('This certificate is waiting for a CSR'),
      );
      await expect(service.renew(5, userId, { ifDue: true })).rejects.toThrow(
        'This certificate is waiting for a CSR',
      );
      expect(mockRepository.update).not.toHaveBeenCalled();
      expect(mockQueue.add).not.toHaveBeenCalled();
    });

    it('refuses a CSR whose names differ from requestedNames', async () => {
      mockCsr(parsedFor('example.com', ['example.com']), ['example.com']);

      await expect(service.renew(5, userId, { csrPem })).rejects.toThrow(
        'CSR names must match the certificate',
      );
      mockCsr(
        parsedFor('example.com', [
          'example.com',
          'www.example.com',
          'api.example.com',
        ]),
        [],
      );
      await expect(service.renew(5, userId, { csrPem })).rejects.toThrow(
        'CSR names must match the certificate',
      );
      expect(mockRepository.update).not.toHaveBeenCalled();
      expect(mockQueue.add).not.toHaveBeenCalled();
    });

    it('rejects an invalid CSR with the issuance validation error', async () => {
      (csrUtilService.validateAndParse as jest.Mock).mockRejectedValue(
        new BadRequestException('RSA key must be at least 2048 bits'),
      );

      await expect(service.renew(5, userId, { csrPem })).rejects.toThrow(
        'RSA key must be at least 2048 bits',
      );
      expect(mockRepository.update).not.toHaveBeenCalled();
    });

    it('always treats it as due with ifDue', async () => {
      const result = await service.renew(5, userId, { ifDue: true, csrPem });

      expect(result).toEqual({ id: 5, status: 'pending', skipped: false });
      expect(mockQueue.add).toHaveBeenCalled();
    });

    it('refuses when the names are no longer under a verified domain', async () => {
      jest.spyOn(domainsService, 'findAllVerified').mockResolvedValue([]);

      await expect(service.renew(5, userId, { csrPem })).rejects.toThrow(
        /No verified domains found/,
      );
      expect(mockRepository.update).not.toHaveBeenCalled();
    });

    it('leaves itself out of the total active and monthly counts', async () => {
      await service.renew(5, userId, { csrPem });

      const wheres = mockRepository.count.mock.calls.map(
        (c: unknown[]) => (c[0] as { where: Record<string, unknown> }).where,
      );
      expect(wheres).toContainEqual({
        userId: In([userId]),
        status: In(['issued', 'awaiting_csr']),
        id: Not(5),
      });
      expect(wheres).toContainEqual({
        userId: In([userId]),
        createdAt: expect.anything(),
        id: Not(5),
      });
    });

    it('is refused by the concurrent pending limit', async () => {
      // The in-flight count is the only query with several conditions
      mockRepository.count.mockImplementation(({ where }: { where: unknown }) =>
        Promise.resolve(Array.isArray(where) ? 2 : 0),
      );

      await expect(service.renew(5, userId, { csrPem })).rejects.toMatchObject({
        status: 402,
      });
      expect(mockRepository.update).not.toHaveBeenCalled();
      expect(mockQueue.add).not.toHaveBeenCalled();
    });

    it('returns 409 when another request completed it first', async () => {
      mockRepository.update.mockResolvedValue({ affected: 0 });

      await expect(service.renew(5, userId, { csrPem })).rejects.toThrow(
        ConflictException,
      );
      expect(mockQueue.add).not.toHaveBeenCalled();
    });

    it('can be deleted', async () => {
      const result = await service.remove(5, userId);

      expect(mockRepository.delete).toHaveBeenCalledWith(5);
      expect(result).toEqual({ id: 5 });
    });

    it('cannot be retried or revoked', async () => {
      await expect(service.retry(5, userId)).rejects.toThrow(
        /'failed' state to retry/,
      );
      mockRepository.findOne.mockResolvedValue(awaiting());
      await expect(service.revoke(5, userId)).rejects.toThrow(
        /'issued' state to revoke/,
      );
      expect(mockQueue.add).not.toHaveBeenCalled();
    });

    it('is never auto-renewed', async () => {
      mockRepository.findOne.mockResolvedValue(awaiting());

      await service.renewInternal(5);

      expect(mockRepository.update).not.toHaveBeenCalled();
      expect(mockQueue.add).not.toHaveBeenCalled();
    });

    it('reports renewAfter as its creation time, without a plan lookup', async () => {
      const [res] = await service.toResponses([
        awaiting() as unknown as TlsCrt,
      ]);

      expect(res.renewAfter).toBe(createdAt.toISOString());
      expect(res.requestedNames).toEqual(['www.example.com', 'example.com']);
      expect(billingService.resolveUserTier).not.toHaveBeenCalled();
    });
  });

  // ─── findOne ──────────────────────────────────────────────────────────
  describe('findOne', () => {
    it('returns cert when found', async () => {
      const cert = { id: 1, userId, status: 'issued' };
      mockRepository.findOneBy.mockResolvedValue(cert);

      expect(await service.findOne(1, userId)).toEqual(cert);
      expect(mockRepository.findOneBy).toHaveBeenCalledWith({ id: 1, userId });
    });

    it('throws NotFoundException when not found', async () => {
      mockRepository.findOneBy.mockResolvedValue(null);

      await expect(service.findOne(999, userId)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  // ─── getDetails ─────────────────────────────────────────────────────────
  describe('getDetails', () => {
    const issuedCert = {
      id: 1,
      userId,
      status: 'issued',
      crtPem: '-----BEGIN CERTIFICATE-----\nfake\n-----END CERTIFICATE-----',
    };

    it('returns parsed details for issued cert', async () => {
      mockRepository.findOneBy.mockResolvedValue({ ...issuedCert });

      const result = await service.getDetails(1, userId);

      expect(result).toEqual({
        serialNumber: '03A1B2C3D4E5F6',
        issuer: "C=US, O=Let's Encrypt, CN=R3",
        subject: 'CN=example.com',
        validFrom: '2025-06-15T00:00:00.000Z',
        validTo: '2026-06-15T00:00:00.000Z',
        keyType: 'RSA',
        keySize: 2048,
        fingerprint: 'AB:CD:EF:01:23:45:67:89',
      });
      expect(certUtilService.getDetails).toHaveBeenCalledWith(
        issuedCert.crtPem,
      );
    });

    it('throws BadRequestException when crtPem is null', async () => {
      mockRepository.findOneBy.mockResolvedValue({
        ...issuedCert,
        crtPem: null,
      });

      await expect(service.getDetails(1, userId)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('throws NotFoundException when cert not found', async () => {
      mockRepository.findOneBy.mockResolvedValue(null);

      await expect(service.getDetails(999, userId)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  // ─── getChain ──────────────────────────────────────────────────────────
  describe('getChain', () => {
    const issuedCert = {
      id: 1,
      userId,
      status: 'issued',
      crtPem: '-----BEGIN CERTIFICATE-----\nleaf\n-----END CERTIFICATE-----',
      chainPem:
        '-----BEGIN CERTIFICATE-----\nintermediate\n-----END CERTIFICATE-----',
    };

    it('returns chain info for issued cert', async () => {
      mockRepository.findOneBy.mockResolvedValue({ ...issuedCert });

      const result = await service.getChain(1, userId);

      expect(result).toEqual(
        expect.objectContaining({
          leafCert: expect.objectContaining({
            serialNumber: '03A1B2C3D4E5F6',
          }),
          intermediates: [],
          fullChainPem: 'full-chain-pem',
        }),
      );
      expect(certUtilService.getChainInfo).toHaveBeenCalledWith(
        issuedCert.crtPem,
        issuedCert.chainPem,
      );
    });

    it('throws BadRequestException when crtPem is null', async () => {
      mockRepository.findOneBy.mockResolvedValue({
        ...issuedCert,
        crtPem: null,
      });

      await expect(service.getChain(1, userId)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('throws NotFoundException when cert not found', async () => {
      mockRepository.findOneBy.mockResolvedValue(null);

      await expect(service.getChain(999, userId)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  // ─── update ───────────────────────────────────────────────────────────
  describe('update', () => {
    it('updates and returns the cert', async () => {
      const cert = { id: 1, userId, status: 'issued' };
      mockRepository.findOneBy.mockResolvedValue(cert);

      const result = await service.update(1, userId, {
        autoRenew: false,
      } as any);

      expect(mockRepository.update).toHaveBeenCalledWith(1, {
        autoRenew: false,
      });
      expect(result).toEqual(cert);
    });

    it('copies only autoRenew and managedBy, never csrPem or other fields', async () => {
      const cert = { id: 1, userId, status: 'issued' };
      mockRepository.findOneBy.mockResolvedValue(cert);

      await service.update(1, userId, {
        managedBy: 'connector',
        csrPem:
          '-----BEGIN CERTIFICATE REQUEST-----\nMIIB\n-----END CERTIFICATE REQUEST-----',
        status: 'issued',
        crtPem: 'x',
      } as any);

      expect(mockRepository.update).toHaveBeenCalledTimes(1);
      expect(mockRepository.update).toHaveBeenCalledWith(1, {
        managedBy: 'connector',
      });
    });

    it('skips the write when nothing updatable is given', async () => {
      const cert = { id: 1, userId, status: 'issued' };
      mockRepository.findOneBy.mockResolvedValue(cert);

      const result = await service.update(1, userId, {
        csrPem:
          '-----BEGIN CERTIFICATE REQUEST-----\nMIIB\n-----END CERTIFICATE REQUEST-----',
      } as any);

      expect(mockRepository.update).not.toHaveBeenCalled();
      expect(result).toEqual(cert);
    });
  });

  // ─── revoke ───────────────────────────────────────────────────────────
  describe('revoke', () => {
    const issuedCert = {
      id: 1,
      userId,
      status: 'issued',
      crtPem: '-----BEGIN CERTIFICATE-----\nfoo\n-----END CERTIFICATE-----',
    };

    it('revokes an issued cert successfully', async () => {
      mockRepository.findOne.mockResolvedValue({ ...issuedCert });

      const result = await service.revoke(1, userId, 4);

      // Claimed only while still issued
      expect(mockRepository.update).toHaveBeenCalledWith(
        { id: 1, status: 'issued' },
        {
          status: 'revoking',
          revocationReason: 4,
          renewalQueuedAt: null,
          inFlightSince: expect.any(Date),
          recoveryCount: 0,
        },
      );
      expect(mockAcme.revoke).toHaveBeenCalledWith(issuedCert.crtPem, 4);
      expect(mockRepository.update).toHaveBeenCalledWith(
        { id: 1, status: 'revoking', inFlightSince: expect.any(Date) },
        {
          status: 'revoked',
          revocationReason: 4,
          revokedAt: expect.any(Date),
          inFlightSince: null,
          recoveryCount: 0,
          renewalFailedAt: null,
          failureReason: null,
        },
      );
      expect(result).toEqual({ id: 1, status: 'revoked' });
    });

    it('defaults revocation reason to 0 when not provided', async () => {
      mockRepository.findOne.mockResolvedValue({ ...issuedCert });

      await service.revoke(1, userId);

      expect(mockRepository.update).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ status: 'revoked', revocationReason: 0 }),
      );
    });

    it('throws BadRequestException when cert is not issued', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...issuedCert,
        status: 'pending',
      });

      await expect(service.revoke(1, userId)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('throws BadRequestException when cert has no PEM data', async () => {
      mockRepository.findOne.mockResolvedValue({
        ...issuedCert,
        crtPem: null,
      });

      await expect(service.revoke(1, userId)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('reverts to issued and throws InternalServerErrorException on ACME failure', async () => {
      mockRepository.findOne.mockResolvedValue({ ...issuedCert });
      mockAcme.revoke.mockRejectedValue(new Error('ACME error'));

      await expect(service.revoke(1, userId)).rejects.toThrow(
        InternalServerErrorException,
      );
      expect(mockRepository.update).toHaveBeenLastCalledWith(
        { id: 1, status: 'revoking', inFlightSince: expect.any(Date) },
        { status: 'issued', revocationReason: null, inFlightSince: null },
      );
    });
  });

  // ─── remove ───────────────────────────────────────────────────────────
  describe('remove', () => {
    it('deletes a failed cert', async () => {
      mockRepository.findOneBy.mockResolvedValue({
        id: 1,
        userId,
        status: 'failed',
      });

      const result = await service.remove(1, userId);

      expect(mockRepository.delete).toHaveBeenCalledWith(1);
      expect(result).toEqual({ id: 1 });
    });

    it('deletes a revoked cert', async () => {
      mockRepository.findOneBy.mockResolvedValue({
        id: 1,
        userId,
        status: 'revoked',
      });

      const result = await service.remove(1, userId);
      expect(result).toEqual({ id: 1 });
    });

    it('throws BadRequestException when cert is not failed or revoked', async () => {
      mockRepository.findOneBy.mockResolvedValue({
        id: 1,
        userId,
        status: 'issued',
      });

      await expect(service.remove(1, userId)).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  // ─── renew ────────────────────────────────────────────────────────────
  describe('renew', () => {
    const issuedCert = {
      id: 1,
      userId,
      status: 'issued',
      rawCsr: 'pem-csr-data',
    };

    it('queues renewal for an issued cert', async () => {
      mockRepository.findOneBy.mockResolvedValue({ ...issuedCert });

      const result = await service.renew(1, userId);

      expect(mockRepository.update).toHaveBeenCalledWith(...claimOf(1));
      expect(mockQueue.addBulk).toHaveBeenCalledWith([renewalJob(1)]);
      expect(mockQueue.add).not.toHaveBeenCalled();
      expect(result).toEqual({ id: 1, ...started });
    });

    it("checks that the owner may still get the certificate's names", async () => {
      mockRepository.findOneBy.mockResolvedValue({ ...issuedCert });

      await service.renew(1, userId);

      expect(csrUtilService.validateAndParse).toHaveBeenCalledWith(
        'pem-csr-data',
      );
      expect(domainsService.findAllVerified).toHaveBeenCalledWith(userId);
      expect(csrUtilService.isAuthorized).toHaveBeenCalledWith(
        ['example.com'],
        ['example.com', 'www.example.com'],
      );
    });

    it('refuses to renew names the owner no longer has (left the org, domain removed)', async () => {
      mockRepository.findOneBy.mockResolvedValue({ ...issuedCert });
      jest
        .spyOn(domainsService, 'findAllVerified')
        .mockResolvedValue([
          { hostname: 'other.example', isVerified: true } as any,
        ]);
      (csrUtilService.isAuthorized as jest.Mock).mockImplementation(() => {
        throw new BadRequestException(
          'CSR contains unauthorized domains: example.com',
        );
      });

      await expect(service.renew(1, userId)).rejects.toThrow(
        'CSR contains unauthorized domains: example.com',
      );
      expect(mockRepository.update).not.toHaveBeenCalled();
      expect(mockQueue.addBulk).not.toHaveBeenCalled();
    });

    it('refuses to renew from a stored CSR that fails the strict checks', async () => {
      mockRepository.findOneBy.mockResolvedValue({ ...issuedCert });
      (csrUtilService.validateAndParse as jest.Mock).mockRejectedValue(
        new BadRequestException(
          'CSR must not contain more than one Common Name (CN)',
        ),
      );

      await expect(service.renew(1, userId)).rejects.toThrow(
        'CSR must not contain more than one Common Name (CN)',
      );
      expect(mockQueue.addBulk).not.toHaveBeenCalled();
    });

    it('returns 409 when another request claimed the certificate first', async () => {
      mockRepository.findOneBy.mockResolvedValue({ ...issuedCert });
      mockRepository.update.mockResolvedValue({ affected: 0 });

      await expect(service.renew(1, userId)).rejects.toThrow(
        new ConflictException(
          'A renewal of this certificate is already in progress',
        ),
      );
      expect(mockQueue.addBulk).not.toHaveBeenCalled();
    });

    it('renews at the total active certificate limit', async () => {
      mockRepository.findOneBy.mockResolvedValue({ ...issuedCert });
      // Free plan: 10 active certs, and this one is among them
      mockRepository.count.mockImplementation(async ({ where }) =>
        where.status?.value?.includes?.('issued') ? 10 : 0,
      );

      const result = await service.renew(1, userId);

      expect(result).toEqual({ id: 1, ...started });
      expect(mockQueue.addBulk).toHaveBeenCalled();
    });

    it('renews after the monthly new-certificate limit is used up', async () => {
      mockRepository.findOneBy.mockResolvedValue({ ...issuedCert });
      mockRepository.count.mockImplementation(async ({ where }) =>
        where.createdAt ? 5 : 0,
      );

      const result = await service.renew(1, userId);

      expect(result).toEqual({ id: 1, ...started });
    });

    it('waits past the concurrent pending limit instead of being refused', async () => {
      stillQueuedAfter({ ...issuedCert });
      // Free plan: both slots taken
      mockRepository.count.mockImplementation(async ({ where }) =>
        Array.isArray(where) ? 2 : 0,
      );

      const result = await service.renew(1, userId);

      expect(result).toEqual({
        id: 1,
        status: 'renewing',
        skipped: false,
        queued: true,
      });
      expect(mockRepository.update).toHaveBeenCalledWith(...claimOf(1));
      expect(mockQueue.addBulk).not.toHaveBeenCalled();
      expect(mockQueue.add).not.toHaveBeenCalled();
    });

    it('stays queued, not failed, when the queue is unreachable', async () => {
      stillQueuedAfter({ ...issuedCert });
      mockQueue.addBulk.mockRejectedValue(new Error('Connection is closed.'));

      const result = await service.renew(1, userId);

      expect(result).toMatchObject({ status: 'renewing', queued: true });
    });

    it('throws BadRequestException when cert is not issued', async () => {
      mockRepository.findOneBy.mockResolvedValue({
        ...issuedCert,
        status: 'failed',
      });

      await expect(service.renew(1, userId)).rejects.toThrow(
        BadRequestException,
      );
    });

    describe('with ifDue', () => {
      const DAY = 86_400_000;
      const expiringIn = (days: number) =>
        new Date(Date.now() + days * DAY + 60_000);

      it('forces renewal without ifDue even when far from expiry', async () => {
        mockRepository.findOneBy.mockResolvedValue({
          ...issuedCert,
          expiresAt: expiringIn(80),
        });

        const result = await service.renew(1, userId);

        expect(result).toEqual({ id: 1, ...started });
        expect(mockQueue.addBulk).toHaveBeenCalled();
        expect(billingService.resolveUserTier).toHaveBeenCalledTimes(1); // limits only
      });

      it('renews outside the window when the CA asked for early replacement', async () => {
        mockRepository.findOneBy.mockResolvedValue({
          ...issuedCert,
          expiresAt: expiringIn(60),
          ariReplacementRequestedAt: new Date(),
        });
        billingService.resolveUserTier.mockResolvedValue('pro');

        const result = await service.renew(1, userId, { ifDue: true });

        expect(result).toEqual({ id: 1, ...started });
        expect(mockQueue.addBulk).toHaveBeenCalled();
      });

      it('skips without touching status, quota or queue when outside the window', async () => {
        const expiresAt = expiringIn(60);
        mockRepository.findOneBy.mockResolvedValue({
          ...issuedCert,
          expiresAt,
        });
        billingService.resolveUserTier.mockResolvedValue('pro');

        const result = await service.renew(1, userId, { ifDue: true });

        expect(result).toEqual({
          id: 1,
          status: 'issued',
          skipped: true,
          reason: 'not_due',
          expiresAt: expiresAt.toISOString(),
          renewalWindowDays: 30,
        });
        expect(mockRepository.update).not.toHaveBeenCalled();
        expect(mockQueue.add).not.toHaveBeenCalled();
        // resolveUserTier is called once for the window; enforceCertLimits
        // would call it again and count certs
        expect(billingService.resolveUserTier).toHaveBeenCalledTimes(1);
        expect(mockRepository.count).not.toHaveBeenCalled();
      });

      it('renews when inside the window', async () => {
        mockRepository.findOneBy.mockResolvedValue({
          ...issuedCert,
          expiresAt: expiringIn(20),
        });
        billingService.resolveUserTier.mockResolvedValue('pro');

        const result = await service.renew(1, userId, { ifDue: true });

        expect(result).toEqual({ id: 1, ...started });
        expect(mockRepository.update).toHaveBeenCalledWith(...claimOf(1));
        expect(mockQueue.addBulk).toHaveBeenCalledWith([renewalJob(1)]);
      });

      it('uses the 10-day free window: 20 days out is skipped', async () => {
        mockRepository.findOneBy.mockResolvedValue({
          ...issuedCert,
          expiresAt: expiringIn(20),
        });
        billingService.resolveUserTier.mockResolvedValue('free');

        const result = await service.renew(1, userId, { ifDue: true });

        expect(result).toMatchObject({ skipped: true, renewalWindowDays: 10 });
        expect(mockQueue.add).not.toHaveBeenCalled();
      });

      it('uses the 10-day free window: 9 days out renews', async () => {
        mockRepository.findOneBy.mockResolvedValue({
          ...issuedCert,
          expiresAt: expiringIn(9),
        });
        billingService.resolveUserTier.mockResolvedValue('free');

        const result = await service.renew(1, userId, { ifDue: true });

        expect(result).toEqual({ id: 1, ...started });
        expect(mockQueue.addBulk).toHaveBeenCalled();
      });

      it('resolves the window from the cert owner', async () => {
        mockRepository.findOneBy.mockResolvedValue({
          ...issuedCert,
          userId: 'owner-1',
          expiresAt: expiringIn(60),
        });

        await service.renew(1, userId, { ifDue: true });

        expect(billingService.resolveUserTier).toHaveBeenCalledWith('owner-1');
      });

      it('renews when the cert has no expiresAt', async () => {
        mockRepository.findOneBy.mockResolvedValue({
          ...issuedCert,
          expiresAt: null,
        });

        const result = await service.renew(1, userId, { ifDue: true });

        expect(result).toEqual({ id: 1, ...started });
      });

      it('still rejects a cert that is not issued', async () => {
        mockRepository.findOneBy.mockResolvedValue({
          ...issuedCert,
          status: 'failed',
          expiresAt: expiringIn(60),
        });

        await expect(service.renew(1, userId, { ifDue: true })).rejects.toThrow(
          BadRequestException,
        );
        expect(mockQueue.add).not.toHaveBeenCalled();
      });
    });

    it('throws BadRequestException when CSR data is missing', async () => {
      mockRepository.findOneBy.mockResolvedValue({
        ...issuedCert,
        rawCsr: null,
      });

      await expect(service.renew(1, userId)).rejects.toThrow(
        BadRequestException,
      );
    });

    describe('with a new CSR', () => {
      const DAY = 86_400_000;
      const parsedFor = (cn: string, sans: string[]) =>
        ({
          subject: [{ name: 'commonName', shortName: 'CN', value: cn }],
          attributes: [],
          publicKey: { keyType: 'ECDSA', bitLength: 256 },
          extensions: [
            {
              name: 'subjectAltName',
              altNames: sans.map((value) => ({ type: 2, value })),
            },
          ],
        }) as unknown as ParsedCsr;
      const certWithNames = {
        ...issuedCert,
        parsedCsr: parsedFor('example.com', ['example.com', 'www.example.com']),
      };
      const newCsrPem =
        '-----BEGIN CERTIFICATE REQUEST-----\nnew\n-----END CERTIFICATE REQUEST-----';
      const mockNewCsr = (parsed: ParsedCsr) =>
        (csrUtilService.validateAndParse as jest.Mock).mockResolvedValue({
          raw: 'new-normalized-pem',
          parsed,
          domains: [],
          publicKeyLength: 256,
        });

      it('stores the new CSR and queues the renewal when the names match', async () => {
        mockRepository.findOneBy.mockResolvedValue({ ...certWithNames });
        // Same names in another order and case, with a duplicate
        const parsed = parsedFor('WWW.example.com', [
          'Example.com',
          'www.example.com',
          'example.com',
        ]);
        mockNewCsr(parsed);

        const result = await service.renew(1, userId, { csrPem: newCsrPem });

        expect(csrUtilService.validateAndParse).toHaveBeenCalledWith(newCsrPem);
        expect(mockRepository.update).toHaveBeenCalledWith(
          { id: 1, status: 'issued' },
          {
            rawCsr: 'new-normalized-pem',
            parsedCsr: parsed,
            status: 'renewing',
            renewalQueuedAt: expect.any(Date),
            renewalFailedAt: null,
            failureReason: null,
            recoveryCount: 0,
            previousRawCsr: expect.any(Function),
            previousParsedCsr: expect.any(Function),
          },
        );
        expect(mockQueue.addBulk).toHaveBeenCalledWith([renewalJob(1)]);
        expect(result).toEqual({ id: 1, ...started });
      });

      it('rejects a CSR whose names differ from the certificate', async () => {
        mockRepository.findOneBy.mockResolvedValue({ ...certWithNames });
        mockNewCsr(
          parsedFor('example.com', ['example.com', 'api.example.com']),
        );

        await expect(
          service.renew(1, userId, { csrPem: newCsrPem }),
        ).rejects.toThrow(
          new BadRequestException('CSR names must match the certificate'),
        );
        expect(mockRepository.update).not.toHaveBeenCalled();
        expect(mockQueue.add).not.toHaveBeenCalled();
      });

      it('rejects a CSR that covers fewer names than the certificate', async () => {
        mockRepository.findOneBy.mockResolvedValue({ ...certWithNames });
        mockNewCsr(parsedFor('example.com', ['example.com']));

        await expect(
          service.renew(1, userId, { csrPem: newCsrPem }),
        ).rejects.toThrow('CSR names must match the certificate');
        expect(mockQueue.add).not.toHaveBeenCalled();
      });

      it('rejects an invalid CSR with the issuance validation error', async () => {
        mockRepository.findOneBy.mockResolvedValue({ ...certWithNames });
        (csrUtilService.validateAndParse as jest.Mock).mockRejectedValue(
          new BadRequestException('RSA key must be at least 2048 bits'),
        );

        await expect(
          service.renew(1, userId, { csrPem: newCsrPem }),
        ).rejects.toThrow('RSA key must be at least 2048 bits');
        expect(mockRepository.update).not.toHaveBeenCalled();
        expect(mockQueue.add).not.toHaveBeenCalled();
      });

      it('validates the CSR but does not store it when ifDue skips the renewal', async () => {
        mockRepository.findOneBy.mockResolvedValue({
          ...certWithNames,
          expiresAt: new Date(Date.now() + 60 * DAY),
        });
        billingService.resolveUserTier.mockResolvedValue('pro');
        mockNewCsr(parsedFor('example.com', ['www.example.com']));

        const result = await service.renew(1, userId, {
          ifDue: true,
          csrPem: newCsrPem,
        });

        expect(result).toMatchObject({ skipped: true, reason: 'not_due' });
        expect(csrUtilService.validateAndParse).toHaveBeenCalled();
        expect(mockRepository.update).not.toHaveBeenCalled();
        expect(mockQueue.add).not.toHaveBeenCalled();
      });

      it('rejects a mismatched CSR even when ifDue would skip', async () => {
        mockRepository.findOneBy.mockResolvedValue({
          ...certWithNames,
          expiresAt: new Date(Date.now() + 60 * DAY),
        });
        mockNewCsr(parsedFor('other.example.com', []));

        await expect(
          service.renew(1, userId, { ifDue: true, csrPem: newCsrPem }),
        ).rejects.toThrow('CSR names must match the certificate');
      });

      it('stores the CSR with a renewal that waits past the pending limit', async () => {
        stillQueuedAfter({ ...certWithNames });
        const parsed = parsedFor('example.com', ['www.example.com']);
        mockNewCsr(parsed);
        mockRepository.count.mockResolvedValue(1000);

        const result = await service.renew(1, userId, { csrPem: newCsrPem });

        expect(result).toMatchObject({ status: 'renewing', queued: true });
        expect(mockRepository.update).toHaveBeenCalledWith(
          { id: 1, status: 'issued' },
          expect.objectContaining({
            rawCsr: 'new-normalized-pem',
            parsedCsr: parsed,
          }),
        );
        expect(mockQueue.addBulk).not.toHaveBeenCalled();
      });

      it('renews with a new CSR when the stored CSR is missing', async () => {
        mockRepository.findOneBy.mockResolvedValue({
          ...certWithNames,
          rawCsr: null,
        });
        mockNewCsr(parsedFor('example.com', ['www.example.com']));

        const result = await service.renew(1, userId, { csrPem: newCsrPem });

        expect(result).toMatchObject({ status: 'renewing', skipped: false });
      });
    });

    describe('ifDue for connector-managed certs', () => {
      const DAY = 86_400_000;
      const connectorCert = (
        days: number,
        over: Record<string, unknown> = {},
      ) => ({
        ...issuedCert,
        managedBy: 'connector',
        expiresAt: new Date(Date.now() + days * DAY + 60_000),
        ...over,
      });

      it('is due 30 days before expiry even on the free plan', async () => {
        mockRepository.findOneBy.mockResolvedValue(connectorCert(20));
        billingService.resolveUserTier.mockResolvedValue('free');

        const result = await service.renew(1, userId, { ifDue: true });

        expect(result).toEqual({ id: 1, ...started });
      });

      it('skips with the 30-day window when not due', async () => {
        mockRepository.findOneBy.mockResolvedValue(connectorCert(40));
        billingService.resolveUserTier.mockResolvedValue('free');

        const result = await service.renew(1, userId, { ifDue: true });

        expect(result).toMatchObject({ skipped: true, renewalWindowDays: 30 });
        expect(mockQueue.add).not.toHaveBeenCalled();
      });

      it('is not due before a routine ARI window opens', async () => {
        mockRepository.findOneBy.mockResolvedValue(
          connectorCert(40, { ariWindowStart: new Date(Date.now() + DAY) }),
        );
        billingService.resolveUserTier.mockResolvedValue('pro');

        const result = await service.renew(1, userId, { ifDue: true });

        expect(result).toMatchObject({ skipped: true });
        expect(mockQueue.add).not.toHaveBeenCalled();
      });

      it('follows renewAfter when an early-replacement window has not opened', async () => {
        mockRepository.findOneBy.mockResolvedValue(
          connectorCert(40, {
            ariWindowStart: new Date(Date.now() + DAY),
            ariReplacementRequestedAt: new Date(),
          }),
        );
        billingService.resolveUserTier.mockResolvedValue('pro');

        const result = await service.renew(1, userId, { ifDue: true });

        expect(result).toMatchObject({ skipped: true });
      });

      it('is due once a routine ARI window has opened', async () => {
        mockRepository.findOneBy.mockResolvedValue(
          connectorCert(40, { ariWindowStart: new Date(Date.now() - DAY) }),
        );
        billingService.resolveUserTier.mockResolvedValue('pro');

        const result = await service.renew(1, userId, { ifDue: true });

        expect(result).toMatchObject({ skipped: false });
      });
    });
  });

  // ─── retry ────────────────────────────────────────────────────────────
  describe('retry', () => {
    const failedCert = {
      id: 1,
      userId,
      status: 'failed',
      rawCsr: 'pem-csr-data',
    };

    it('queues retry for a failed cert', async () => {
      mockRepository.findOneBy.mockResolvedValue({ ...failedCert });

      const result = await service.retry(1, userId);

      expect(mockRepository.update).toHaveBeenCalledWith(1, {
        status: 'pending',
        inFlightSince: expect.any(Date),
        recoveryCount: 0,
      });
      expect(mockQueue.add).toHaveBeenCalledWith(
        'tlsCertIssuance',
        { certId: 1, inFlightSince: expect.any(Number) },
        { attempts: 3, backoff: { type: 'exponential', delay: 5000 } },
      );
      expect(result).toEqual({ id: 1, status: 'pending' });
    });

    it('refuses to retry names the owner no longer has', async () => {
      mockRepository.findOneBy.mockResolvedValue({ ...failedCert });
      (csrUtilService.isAuthorized as jest.Mock).mockImplementation(() => {
        throw new BadRequestException(
          'CSR contains unauthorized domains: example.com',
        );
      });

      await expect(service.retry(1, userId)).rejects.toThrow(
        'CSR contains unauthorized domains: example.com',
      );
      expect(mockRepository.update).not.toHaveBeenCalled();
      expect(mockQueue.add).not.toHaveBeenCalled();
    });

    it('refuses to retry a failed renewal for names the owner no longer has', async () => {
      mockRepository.findOneBy.mockResolvedValue({
        ...failedCert,
        status: 'issued',
        renewalFailedAt: new Date(),
        failureReason: 'DNS propagation timeout',
      });
      (csrUtilService.isAuthorized as jest.Mock).mockImplementation(() => {
        throw new BadRequestException(
          'CSR contains unauthorized domains: example.com',
        );
      });

      await expect(service.retry(1, userId)).rejects.toThrow(
        'CSR contains unauthorized domains: example.com',
      );
      expect(mockQueue.addBulk).not.toHaveBeenCalled();
    });

    it('leaves the certificate failed when the job cannot be queued', async () => {
      mockRepository.findOneBy.mockResolvedValue({ ...failedCert });
      mockRepository.update.mockResolvedValue({ affected: 1 });
      mockQueue.add.mockRejectedValue(new Error('redis down'));

      await expect(service.retry(1, userId)).rejects.toThrow('redis down');
      expect(mockRepository.update).toHaveBeenLastCalledWith(
        { id: 1, status: 'pending', inFlightSince: expect.any(Date) },
        expect.objectContaining({ status: 'failed' }),
      );
    });

    it('reports the queue error when the certificate cannot be put back', async () => {
      mockRepository.findOneBy.mockResolvedValue({ ...failedCert });
      mockRepository.update
        .mockResolvedValueOnce({ affected: 1 })
        .mockRejectedValueOnce(new Error('db down'));
      mockQueue.add.mockRejectedValue(new Error('redis down'));

      await expect(service.retry(1, userId)).rejects.toThrow('redis down');
    });

    it('throws BadRequestException when cert is not failed', async () => {
      mockRepository.findOneBy.mockResolvedValue({
        ...failedCert,
        status: 'issued',
      });

      await expect(service.retry(1, userId)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('throws BadRequestException when CSR data is missing', async () => {
      mockRepository.findOneBy.mockResolvedValue({
        ...failedCert,
        rawCsr: null,
      });

      await expect(service.retry(1, userId)).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  // ─── Internal methods ─────────────────────────────────────────────────
  describe('findOneInternal', () => {
    it('finds cert by id without userId check', async () => {
      const cert = { id: 1, status: 'issued' };
      mockRepository.findOne.mockResolvedValue(cert);

      expect(await service.findOneInternal(1)).toEqual(cert);
      expect(mockRepository.findOne).toHaveBeenCalledWith({
        where: { id: 1 },
        relations: undefined,
      });
    });

    it('accepts relations option', async () => {
      const cert = { id: 1, status: 'issued', user: { id: 'u1' } };
      mockRepository.findOne.mockResolvedValue(cert);

      expect(await service.findOneInternal(1, { relations: ['user'] })).toEqual(
        cert,
      );
      expect(mockRepository.findOne).toHaveBeenCalledWith({
        where: { id: 1 },
        relations: ['user'],
      });
    });
  });

  describe('updateInternal', () => {
    it('updates and returns cert without userId check', async () => {
      const cert = { id: 1, status: 'issuing' };
      mockRepository.findOne.mockResolvedValue(cert);

      const result = await service.updateInternal(
        1,
        { crtPem: 'cert-pem' },
        'issuing' as any,
      );

      expect(mockRepository.update).toHaveBeenCalledWith(1, {
        crtPem: 'cert-pem',
        status: 'issuing',
      });
      expect(result).toEqual(cert);
    });
  });

  describe('renewInternal', () => {
    it('queues renewal for an issued cert', async () => {
      const cert = {
        id: 1,
        status: 'issued',
        rawCsr: 'pem',
        renewalCount: 0,
      };
      mockRepository.findOne.mockResolvedValue(cert);

      await service.renewInternal(1);

      const [criteria, changes] = mockRepository.update.mock.calls[0];
      expect(criteria).toEqual({
        id: 1,
        status: 'issued',
        managedBy: IsNull(),
      });
      expect(changes).toEqual({
        status: 'renewing',
        renewalCount: expect.any(Function),
        lastRenewalAttemptAt: expect.any(Date),
        renewalQueuedAt: expect.any(Date),
        renewalFailedAt: null,
        failureReason: null,
        previousRawCsr: null,
        previousParsedCsr: null,
      });
      // Incremented in SQL, so a stale read can't lose a count
      expect(changes.renewalCount()).toBe('"renewalCount" + 1');
      expect(mockQueue.addBulk).toHaveBeenCalledWith([renewalJob(1)]);
    });

    it('queues nothing when another caller claimed the certificate first', async () => {
      mockRepository.findOne.mockResolvedValue({
        id: 1,
        status: 'issued',
        rawCsr: 'pem',
        renewalCount: 0,
      });
      mockRepository.update.mockResolvedValue({ affected: 0 });

      await service.renewInternal(1);

      expect(mockQueue.addBulk).not.toHaveBeenCalled();
      expect(mockQueue.add).not.toHaveBeenCalled();
    });

    it('renews after the monthly new-certificate limit is used up', async () => {
      mockRepository.findOne.mockResolvedValue({
        id: 1,
        status: 'issued',
        rawCsr: 'pem',
        renewalCount: 0,
      });
      // Everything but the in-flight count is at its limit
      mockRepository.count.mockImplementation(({ where }: { where: unknown }) =>
        Promise.resolve(Array.isArray(where) ? 0 : 1000),
      );

      await service.renewInternal(1);

      expect(mockQueue.addBulk).toHaveBeenCalledWith([renewalJob(1)]);
    });

    it('never renews a connector-managed cert', async () => {
      mockRepository.findOne.mockResolvedValue({
        id: 1,
        status: 'issued',
        rawCsr: 'pem',
        managedBy: 'connector',
        renewalCount: 0,
      });

      await service.renewInternal(1);

      expect(mockRepository.update).not.toHaveBeenCalled();
      expect(mockQueue.add).not.toHaveBeenCalled();
    });

    it('silently skips non-issued certs', async () => {
      mockRepository.findOne.mockResolvedValue({
        id: 1,
        status: 'pending',
        rawCsr: 'pem',
      });

      await service.renewInternal(1);

      expect(mockQueue.add).not.toHaveBeenCalled();
    });

    it('silently skips certs without CSR', async () => {
      mockRepository.findOne.mockResolvedValue({
        id: 1,
        status: 'issued',
        rawCsr: null,
      });

      await service.renewInternal(1);

      expect(mockQueue.add).not.toHaveBeenCalled();
    });

    it('silently skips when cert not found', async () => {
      mockRepository.findOne.mockResolvedValue(null);

      await service.renewInternal(1);

      expect(mockQueue.add).not.toHaveBeenCalled();
    });
  });
});
