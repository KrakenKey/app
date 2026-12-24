import { mockManager } from '../billing/limits/account-lock.testing';
import { FunnelService } from '../funnel/funnel.service';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { NotFoundException, BadRequestException } from '@nestjs/common';
import { DomainsService } from './domains.service';
import { Domain } from './entities/domain.entity';
import { User } from '../users/entities/user.entity';
import { MetricsService } from '../metrics/metrics.service';
import { BillingService } from '../billing/billing.service';

// Mock dns/promises
const mockResolveTxt = jest.fn();
jest.mock('dns/promises', () => ({
  resolveTxt: (...args: any[]) => mockResolveTxt(...args),
}));

const mockResolveTxtAuthoritative = jest.fn();
jest.mock('../common/net/authoritative-dns', () => ({
  resolveTxtAuthoritative: (hostname: string) =>
    mockResolveTxtAuthoritative(hostname) as unknown,
}));

// Mock crypto.randomBytes to return deterministic value
jest.mock('crypto', () => {
  const actual = jest.requireActual('crypto');
  return {
    ...actual,
    randomBytes: jest
      .fn()
      .mockReturnValue(Buffer.from('a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4', 'hex')),
  };
});

function dnsError(code: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(`queryTxt ${code} example.com`);
  err.code = code;
  return err;
}

describe('DomainsService', () => {
  let service: DomainsService;
  let funnel: FunnelService;
  let mockRepository: Record<string, jest.Mock>;

  const userId = 'user-123';
  const mockDomain: Domain = {
    id: 'domain-uuid-1',
    hostname: 'example.com',
    verificationCode: 'krakenkey-site-verification=abc123',
    isVerified: false,
    verifiedAt: null,
    userId,
    owner: {} as any,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(async () => {
    mockRepository = {
      findOne: jest.fn(),
      find: jest.fn(),
      create: jest.fn(),
      save: jest.fn(),
      delete: jest.fn(),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      count: jest.fn().mockResolvedValue(0),
    };
    Object.assign(mockRepository, {
      manager: mockManager([Domain, mockRepository]),
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        {
          provide: FunnelService,
          useValue: {
            record: jest.fn().mockResolvedValue(undefined),
            markFirst: jest.fn().mockResolvedValue(false),
            isInternalEmail: jest.fn(() => false),
          },
        },
        DomainsService,
        {
          provide: getRepositoryToken(Domain),
          useValue: mockRepository,
        },
        {
          provide: getRepositoryToken(User),
          useValue: {
            findOne: jest.fn().mockResolvedValue(null),
            findOneBy: jest.fn().mockResolvedValue(null),
            find: jest.fn().mockResolvedValue([]),
            save: jest.fn(),
          },
        },
        {
          provide: MetricsService,
          useValue: { domainsVerifiedTotal: { inc: jest.fn() } },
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

    service = module.get<DomainsService>(DomainsService);
    funnel = module.get(FunnelService);
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  // ─── create ─────────────────────────────────────────────────────────────
  describe('create', () => {
    it('returns existing domain when user already has it', async () => {
      mockRepository.findOne.mockResolvedValue(mockDomain);

      const result = await service.create(userId, { hostname: 'example.com' });

      expect(result).toEqual(mockDomain);
      expect(mockRepository.create).not.toHaveBeenCalled();
    });

    it('creates new domain with verification code when not existing', async () => {
      mockRepository.findOne.mockResolvedValue(null);
      const newDomain = { ...mockDomain };
      mockRepository.create.mockReturnValue(newDomain);
      mockRepository.save.mockResolvedValue(newDomain);

      const result = await service.create(userId, { hostname: 'example.com' });

      expect(mockRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          hostname: 'example.com',
          userId,
          isVerified: false,
        }),
      );
      expect(mockRepository.save).toHaveBeenCalled();
      expect(result).toEqual(newDomain);
    });

    it('records domain.added with whether it is the first', async () => {
      mockRepository.findOne.mockResolvedValue(null);
      mockRepository.create.mockReturnValue({ ...mockDomain });
      mockRepository.save.mockResolvedValue({ ...mockDomain });
      (funnel.markFirst as jest.Mock).mockResolvedValueOnce(true);

      await service.create(userId, { hostname: 'example.com' });

      expect(funnel.markFirst).toHaveBeenCalledWith(
        userId,
        'firstDomainAddedAt',
      );
      expect(funnel.record).toHaveBeenCalledWith('domain.added', userId, {
        first: true,
      });
    });

    it('generates verification code with krakenkey-site-verification= prefix', async () => {
      mockRepository.findOne.mockResolvedValue(null);
      mockRepository.create.mockReturnValue(mockDomain);
      mockRepository.save.mockResolvedValue(mockDomain);

      await service.create(userId, { hostname: 'example.com' });

      const createArg = mockRepository.create.mock.calls[0][0];
      expect(createArg.verificationCode).toMatch(
        /^krakenkey-site-verification=/,
      );
    });
  });

  // ─── findAll ────────────────────────────────────────────────────────────
  describe('findAll', () => {
    it('returns all domains for user', async () => {
      mockRepository.find.mockResolvedValue([mockDomain]);

      const result = await service.findAll(userId);

      expect(result).toEqual([mockDomain]);
      expect(mockRepository.find).toHaveBeenCalledWith({
        where: { userId },
      });
    });

    it('returns empty array when none', async () => {
      mockRepository.find.mockResolvedValue([]);
      expect(await service.findAll(userId)).toEqual([]);
    });
  });

  // ─── findAllVerified ──────────────────────────────────────────────────
  describe('findAllVerified', () => {
    it('returns only verified domains', async () => {
      const verified = { ...mockDomain, isVerified: true };
      mockRepository.find.mockResolvedValue([verified]);

      const result = await service.findAllVerified(userId);

      expect(result).toEqual([verified]);
      expect(mockRepository.find).toHaveBeenCalledWith({
        where: { userId, isVerified: true },
      });
    });
  });

  // ─── findOne ──────────────────────────────────────────────────────────
  describe('findOne', () => {
    it('returns domain when found', async () => {
      mockRepository.findOne.mockResolvedValue(mockDomain);

      const result = await service.findOne('domain-uuid-1', userId);

      expect(result).toEqual(mockDomain);
    });

    it('throws NotFoundException when not found', async () => {
      mockRepository.findOne.mockResolvedValue(null);

      await expect(service.findOne('nonexistent', userId)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  // ─── verify ───────────────────────────────────────────────────────────
  describe('verify', () => {
    it('skips DNS lookup and returns immediately when already verified', async () => {
      const verified = { ...mockDomain, isVerified: true };
      mockRepository.findOne.mockResolvedValue(verified);

      const result = await service.verify(userId, 'domain-uuid-1');

      expect(result).toEqual(verified);
      expect(mockResolveTxt).not.toHaveBeenCalled();
    });

    it('marks domain as verified when TXT record found', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockDomain });
      mockResolveTxt.mockResolvedValue([[mockDomain.verificationCode]]);

      const result = await service.verify(userId, 'domain-uuid-1');

      expect(result.isVerified).toBe(true);
      // Only while the code that was looked up is still the current one
      expect(mockRepository.update).toHaveBeenCalledWith(
        {
          id: mockDomain.id,
          verificationCode: mockDomain.verificationCode,
        },
        { isVerified: true, verifiedAt: expect.any(Date) },
      );
    });

    it("records domain.verified for the domain's owner, not the caller", async () => {
      mockRepository.findOne.mockResolvedValue({
        ...mockDomain,
        userId: 'owner-1',
      });
      mockResolveTxt.mockResolvedValue([[mockDomain.verificationCode]]);
      mockRepository.save.mockImplementation((d) => Promise.resolve(d));
      (funnel.markFirst as jest.Mock).mockResolvedValueOnce(true);

      await service.verify(userId, 'domain-uuid-1');

      expect(funnel.markFirst).toHaveBeenCalledWith(
        'owner-1',
        'firstDomainVerifiedAt',
      );
      expect(funnel.record).toHaveBeenCalledWith('domain.verified', 'owner-1', {
        first: true,
      });
    });

    it('handles chunked TXT records (joined)', async () => {
      const code = mockDomain.verificationCode;
      // DNS splits long TXT records into 255-char chunks
      const chunk1 = code.substring(0, 20);
      const chunk2 = code.substring(20);
      mockRepository.findOne.mockResolvedValue({ ...mockDomain });
      mockResolveTxt.mockResolvedValue([[chunk1, chunk2]]);
      mockRepository.save.mockResolvedValue({
        ...mockDomain,
        isVerified: true,
      });

      const result = await service.verify(userId, 'domain-uuid-1');

      expect(result.isVerified).toBe(true);
    });

    it('throws BadRequestException when verification record not found', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockDomain });
      mockResolveTxt.mockResolvedValue([['unrelated-record']]);

      await expect(service.verify(userId, 'domain-uuid-1')).rejects.toThrow(
        BadRequestException,
      );
      expect(funnel.record).toHaveBeenCalledWith(
        'domain.verify_failed',
        userId,
        { reason: 'txt_missing' },
      );
    });

    it('throws BadRequestException when DNS lookup fails', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockDomain });
      mockResolveTxt.mockRejectedValue(new Error('ENOTFOUND'));

      await expect(service.verify(userId, 'domain-uuid-1')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('says the record is not found when the name has no TXT records (ENODATA)', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockDomain });
      mockResolveTxt.mockRejectedValue(dnsError('ENODATA'));

      await expect(service.verify(userId, 'domain-uuid-1')).rejects.toThrow(
        'Verification TXT record not found',
      );
      expect(mockRepository.save).not.toHaveBeenCalled();
    });

    it('says the name does not exist on NXDOMAIN (ENOTFOUND)', async () => {
      mockRepository.findOne.mockResolvedValue({ ...mockDomain });
      mockResolveTxt.mockRejectedValue(dnsError('ENOTFOUND'));

      await expect(service.verify(userId, 'domain-uuid-1')).rejects.toThrow(
        'example.com does not exist in DNS (ENOTFOUND)',
      );
      expect(funnel.record).toHaveBeenCalledWith(
        'domain.verify_failed',
        userId,
        { reason: 'not_found' },
      );
    });

    it.each(['ESERVFAIL', 'ETIMEOUT', 'ECONNREFUSED'])(
      'asks to try again when the lookup gets no answer (%s)',
      async (code) => {
        mockRepository.findOne.mockResolvedValue({ ...mockDomain });
        mockResolveTxt.mockRejectedValue(dnsError(code));

        const err: unknown = await service
          .verify(userId, 'domain-uuid-1')
          .catch((e: unknown) => e);

        expect(err).toBeInstanceOf(BadRequestException);
        const message = (err as BadRequestException).message;
        expect(message).toContain(
          `could not look up TXT records for example.com (${code})`,
        );
        expect(message).toContain('try again');
        expect(message).not.toContain('not found');
        expect(mockRepository.save).not.toHaveBeenCalled();
      },
    );
  });

  // ─── checkVerificationRecord ──────────────────────────────────────────
  describe('checkVerificationRecord', () => {
    beforeEach(() => {
      mockResolveTxtAuthoritative.mockReset().mockResolvedValue(null);
    });

    it.each([
      ['an old "no such record"', () => Promise.reject(dnsError('ENODATA'))],
      ['an old "no such name"', () => Promise.reject(dnsError('ENOTFOUND'))],
      ['older records', () => Promise.resolve([['v=spf1 -all']])],
    ])(
      'is verified when the resolver still has %s but the nameservers have the code',
      async (_, answer) => {
        mockResolveTxt.mockImplementation(answer);
        mockResolveTxtAuthoritative.mockResolvedValue([
          [mockDomain.verificationCode],
        ]);

        expect(await service.checkVerificationRecord(mockDomain)).toEqual({
          status: 'verified',
        });
        expect(mockResolveTxtAuthoritative).toHaveBeenCalledWith(
          mockDomain.hostname,
        );
      },
    );

    it('is missing when the nameservers have no code either', async () => {
      mockResolveTxt.mockRejectedValue(dnsError('ENODATA'));
      mockResolveTxtAuthoritative.mockResolvedValue([['unrelated']]);

      expect(await service.checkVerificationRecord(mockDomain)).toEqual({
        status: 'missing',
        errorCode: 'ENODATA',
      });
    });

    it('does not ask the nameservers when the resolver has the code', async () => {
      mockResolveTxt.mockResolvedValue([[mockDomain.verificationCode]]);
      await service.checkVerificationRecord(mockDomain);
      expect(mockResolveTxtAuthoritative).not.toHaveBeenCalled();
    });

    it('is verified when a TXT record carries the code', async () => {
      mockResolveTxt.mockResolvedValue([
        ['v=spf1 -all'],
        [mockDomain.verificationCode],
      ]);

      expect(await service.checkVerificationRecord(mockDomain)).toEqual({
        status: 'verified',
      });
    });

    it('is verified when the code is split across TXT chunks', async () => {
      const code = mockDomain.verificationCode;
      mockResolveTxt.mockResolvedValue([[code.slice(0, 10), code.slice(10)]]);

      expect(await service.checkVerificationRecord(mockDomain)).toEqual({
        status: 'verified',
      });
    });

    it('is missing when TXT records exist but none carry the code', async () => {
      mockResolveTxt.mockResolvedValue([
        ['unrelated'],
        ['krakenkey-site-verification=other'],
      ]);

      expect(await service.checkVerificationRecord(mockDomain)).toEqual({
        status: 'missing',
      });
    });

    it.each(['ENODATA', 'ENOTFOUND'])(
      'is missing on a definitive DNS answer (%s)',
      async (code) => {
        mockResolveTxt.mockRejectedValue(dnsError(code));

        expect(await service.checkVerificationRecord(mockDomain)).toEqual({
          status: 'missing',
          errorCode: code,
        });
      },
    );

    it.each([
      'ESERVFAIL',
      'ETIMEOUT',
      'ECONNREFUSED',
      'EREFUSED',
      'ECONNRESET',
      'EBADRESP',
      'ECANCELLED',
    ])('is inconclusive when the lookup gets no answer (%s)', async (code) => {
      mockResolveTxt.mockRejectedValue(dnsError(code));

      expect(await service.checkVerificationRecord(mockDomain)).toEqual({
        status: 'inconclusive',
        errorCode: code,
      });
    });

    it('is inconclusive on an error without a code', async () => {
      mockResolveTxt.mockRejectedValue(new Error('SERVFAIL'));

      expect(await service.checkVerificationRecord(mockDomain)).toEqual({
        status: 'inconclusive',
        errorCode: 'UNKNOWN',
      });
    });
  });

  // ─── delete ───────────────────────────────────────────────────────────
  describe('delete', () => {
    it('succeeds when domain exists', async () => {
      mockRepository.findOne.mockResolvedValue(mockDomain);
      mockRepository.delete.mockResolvedValue({ affected: 1 });

      await expect(
        service.delete(userId, 'domain-uuid-1'),
      ).resolves.toBeUndefined();
    });

    it('throws NotFoundException when not found', async () => {
      mockRepository.delete.mockResolvedValue({ affected: 0 });

      await expect(service.delete(userId, 'nonexistent')).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});
