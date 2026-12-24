import { mockManager } from '../billing/limits/account-lock.testing';
import { FunnelService } from '../funnel/funnel.service';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { NotFoundException, HttpException } from '@nestjs/common';
import { In } from 'typeorm';
import { EndpointsService, RESULT_PROBES_SQL } from './endpoints.service';
import { Endpoint } from './entities/endpoint.entity';
import { EndpointHostedRegion } from './entities/endpoint-hosted-region.entity';
import { EndpointProbeAssignment } from './entities/endpoint-probe-assignment.entity';
import { ProbeScanResult } from '../probes/entities/probe-scan-result.entity';
import { Probe } from '../probes/entities/probe.entity';
import { User } from '../users/entities/user.entity';
import { BillingService } from '../billing/billing.service';

describe('EndpointsService', () => {
  let service: EndpointsService;
  let funnel: FunnelService;
  let endpointRepo: Record<string, jest.Mock>;
  let hostedRegionRepo: Record<string, jest.Mock>;
  let scanResultRepo: Record<string, jest.Mock>;
  let userRepo: Record<string, jest.Mock>;
  let billingService: Record<string, jest.Mock>;

  const userId = 'user-123';
  const mockEndpoint: Endpoint = {
    id: 'ep-uuid-1',
    userId,
    host: 'example.com',
    port: 443,
    sni: undefined,
    label: undefined,
    isActive: true,
    hostedRegions: [],
    probeAssignments: [],
    owner: {} as any,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(async () => {
    endpointRepo = {
      findOne: jest.fn(),
      find: jest.fn(),
      create: jest.fn((dto) => ({ ...mockEndpoint, ...dto })),
      save: jest.fn((entity) => Promise.resolve(entity)),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      count: jest.fn().mockResolvedValue(0),
      createQueryBuilder: jest.fn().mockReturnValue({
        innerJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getCount: jest.fn().mockResolvedValue(0),
      }),
    };

    hostedRegionRepo = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(),
      create: jest.fn((dto) => ({
        id: 'ehr-uuid-1',
        ...dto,
        createdAt: new Date(),
      })),
      save: jest.fn((entity) => Promise.resolve(entity)),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      createQueryBuilder: jest.fn().mockReturnValue({
        select: jest.fn().mockReturnThis(),
        innerJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([]),
      }),
    };

    Object.assign(endpointRepo, {
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      manager: mockManager(
        [Endpoint, endpointRepo],
        [EndpointHostedRegion, hostedRegionRepo],
      ),
    });

    scanResultRepo = {
      findAndCount: jest.fn().mockResolvedValue([[], 0]),
      query: jest.fn().mockResolvedValue([]),
      createQueryBuilder: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        setParameters: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([]),
      }),
    };

    userRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
    };

    billingService = {
      resolveUserTier: jest.fn().mockResolvedValue('free'),
      getResourceCountUserIds: jest
        .fn()
        .mockImplementation((uid: string) => Promise.resolve([uid])),
    };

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
        EndpointsService,
        {
          provide: getRepositoryToken(Endpoint),
          useValue: endpointRepo,
        },
        {
          provide: getRepositoryToken(EndpointHostedRegion),
          useValue: hostedRegionRepo,
        },
        {
          provide: getRepositoryToken(EndpointProbeAssignment),
          useValue: {
            findOne: jest.fn(),
            create: jest.fn((dto: any) => ({
              id: 'epa-uuid-1',
              ...dto,
              createdAt: new Date(),
            })),
            save: jest.fn((entity: any) => Promise.resolve(entity)),
            delete: jest.fn().mockResolvedValue({ affected: 1 }),
          },
        },
        {
          provide: getRepositoryToken(ProbeScanResult),
          useValue: scanResultRepo,
        },
        {
          provide: getRepositoryToken(Probe),
          useValue: {
            find: jest.fn().mockResolvedValue([]),
            findOne: jest.fn(),
          },
        },
        {
          provide: getRepositoryToken(User),
          useValue: userRepo,
        },
        {
          provide: BillingService,
          useValue: billingService,
        },
      ],
    }).compile();

    service = module.get<EndpointsService>(EndpointsService);
    funnel = module.get(FunnelService);
  });

  describe('create', () => {
    it('should create a new endpoint', async () => {
      // First call: duplicate check (null = not found)
      // Second call: findOne re-fetch after save (returns saved endpoint)
      endpointRepo.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(mockEndpoint);
      endpointRepo.count.mockResolvedValue(0);

      const result = await service.create(userId, {
        host: 'example.com',
      });

      expect(result.host).toBe('example.com');
      expect(endpointRepo.create).toHaveBeenCalled();
      expect(endpointRepo.save).toHaveBeenCalled();
      expect(funnel.record).toHaveBeenCalledWith('endpoint.created', userId, {
        hosted: false,
      });
    });

    it('should return existing endpoint on duplicate', async () => {
      endpointRepo.findOne.mockResolvedValue(mockEndpoint);

      const result = await service.create(userId, {
        host: 'example.com',
      });

      expect(result).toEqual(mockEndpoint);
      expect(endpointRepo.create).not.toHaveBeenCalled();
    });

    it('should reject when plan limit is reached', async () => {
      endpointRepo.findOne.mockResolvedValue(null);
      endpointRepo.count.mockResolvedValue(3); // free tier limit

      await expect(
        service.create(userId, { host: 'new.example.com' }),
      ).rejects.toThrow(HttpException);
    });

    it('should allow creation when under limit', async () => {
      endpointRepo.findOne
        .mockResolvedValueOnce(null) // duplicate check
        .mockResolvedValueOnce({ ...mockEndpoint, host: 'new.example.com' }); // re-fetch
      endpointRepo.count.mockResolvedValue(2); // under free limit of 3

      const result = await service.create(userId, {
        host: 'new.example.com',
      });

      expect(result.host).toBe('new.example.com');
    });
  });

  describe('findAll', () => {
    it('should return all endpoints for user', async () => {
      endpointRepo.find.mockResolvedValue([mockEndpoint]);

      const result = await service.findAll(userId);

      expect(result).toEqual([mockEndpoint]);
      expect(endpointRepo.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId },
          relations: [
            'hostedRegions',
            'probeAssignments',
            'probeAssignments.probe',
          ],
        }),
      );
    });
  });

  describe('findOne', () => {
    it('should return endpoint by id', async () => {
      endpointRepo.findOne.mockResolvedValue(mockEndpoint);

      const result = await service.findOne('ep-uuid-1', userId);

      expect(result).toEqual(mockEndpoint);
    });

    it('should throw NotFoundException when not found', async () => {
      endpointRepo.findOne.mockResolvedValue(null);

      await expect(service.findOne('nonexistent', userId)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('assignProbes', () => {
    it("rejects assigning probes to an endpoint the caller can't access", async () => {
      endpointRepo.findOne.mockResolvedValue(null);
      const probeRepo = service['probeRepo'] as unknown as {
        find: jest.Mock;
      };

      await expect(
        service.assignProbes('someone-elses-ep', userId, ['probe-1']),
      ).rejects.toThrow(NotFoundException);
      expect(probeRepo.find).not.toHaveBeenCalled();
    });
  });

  describe('update', () => {
    it('should update an endpoint', async () => {
      endpointRepo.findOne.mockResolvedValue(mockEndpoint);

      await expect(
        service.update('ep-uuid-1', userId, { label: 'New Label' }),
      ).resolves.toEqual(mockEndpoint);

      // Only what was sent
      expect(endpointRepo.update).toHaveBeenCalledWith('ep-uuid-1', {
        label: 'New Label',
      });
    });
  });

  describe('requestScan', () => {
    const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

    it('marks the endpoint for a scan', async () => {
      endpointRepo.findOne.mockResolvedValue({
        ...mockEndpoint,
        lastScanRequestedAt: null,
      });
      endpointRepo.save.mockImplementation((e) => Promise.resolve(e));
      const before = Date.now();
      const res = await service.requestScan('ep-uuid-1', userId);
      expect(res.lastScanRequestedAt!.getTime()).toBeGreaterThanOrEqual(before);
    });

    it.each([
      ['free', 59, 60],
      ['pro', 14, 15],
      ['business', 0.5, 1],
    ])(
      'allows one request per the %s minimum interval',
      async (plan, early, onTime) => {
        billingService.resolveUserTier.mockResolvedValue(plan);
        endpointRepo.save.mockImplementation((e) => Promise.resolve(e));
        endpointRepo.findOne.mockResolvedValue({
          ...mockEndpoint,
          lastScanRequestedAt: minutesAgo(early),
        });
        await expect(
          service.requestScan('ep-uuid-1', userId),
        ).rejects.toMatchObject({ status: 429 });
        expect(endpointRepo.save).not.toHaveBeenCalled();

        endpointRepo.findOne.mockResolvedValue({
          ...mockEndpoint,
          lastScanRequestedAt: minutesAgo(onTime),
        });
        await expect(
          service.requestScan('ep-uuid-1', userId),
        ).resolves.toBeDefined();
      },
    );

    it('uses the hosted interval for an endpoint scanned from a hosted region', async () => {
      billingService.resolveUserTier.mockResolvedValue('pro');
      endpointRepo.save.mockImplementation((e) => Promise.resolve(e));
      const hosted = (minutes: number) => ({
        ...mockEndpoint,
        hostedRegions: [{ region: 'us-east-1' }],
        lastScanRequestedAt: minutesAgo(minutes),
      });
      // Pro: 15 minutes connected, 30 hosted
      endpointRepo.findOne.mockResolvedValue(hosted(20));
      await expect(
        service.requestScan('ep-uuid-1', userId),
      ).rejects.toMatchObject({ status: 429 });
      endpointRepo.findOne.mockResolvedValue(hosted(30));
      await expect(
        service.requestScan('ep-uuid-1', userId),
      ).resolves.toBeDefined();
    });

    it('uses the endpoint owner plan and says when to try again', async () => {
      endpointRepo.findOne.mockResolvedValue({
        ...mockEndpoint,
        userId: 'owner-1',
        lastScanRequestedAt: minutesAgo(50),
      });
      const err = await service
        .requestScan('ep-uuid-1', userId)
        .catch((e: HttpException) => e);
      expect(billingService.resolveUserTier).toHaveBeenCalledWith('owner-1');
      expect((err as HttpException).getResponse()).toMatchObject({
        message:
          'A scan was already requested for this endpoint. The Starter plan allows one on-demand scan every 60 minutes; try again in 10 minutes.',
      });
    });
  });

  describe('delete', () => {
    it('should delete an endpoint', async () => {
      endpointRepo.findOne.mockResolvedValue(mockEndpoint);

      await expect(service.delete('ep-uuid-1', userId)).resolves.not.toThrow();
      expect(endpointRepo.delete).toHaveBeenCalledWith('ep-uuid-1');
    });
  });

  describe('addHostedRegion', () => {
    it('allows one hosted endpoint on the free plan', async () => {
      endpointRepo.findOne.mockResolvedValue(mockEndpoint);

      await expect(
        service.addHostedRegion('ep-uuid-1', userId, 'us-east-1'),
      ).resolves.toMatchObject({ region: 'us-east-1' });
    });

    it('should allow for business plan users', async () => {
      endpointRepo.findOne.mockResolvedValue(mockEndpoint);
      billingService.resolveUserTier.mockResolvedValue('business');

      const result = await service.addHostedRegion(
        'ep-uuid-1',
        userId,
        'us-east-1',
      );

      expect(result.region).toBe('us-east-1');
    });

    it('should return existing region on duplicate', async () => {
      endpointRepo.findOne.mockResolvedValue(mockEndpoint);
      billingService.resolveUserTier.mockResolvedValue('business');
      const existingRegion = {
        id: 'ehr-1',
        endpointId: 'ep-uuid-1',
        region: 'us-east-1',
        createdAt: new Date(),
      };
      hostedRegionRepo.find.mockResolvedValue([existingRegion]);

      const result = await service.addHostedRegion(
        'ep-uuid-1',
        userId,
        'us-east-1',
      );

      expect(result).toEqual(existingRegion);
      expect(hostedRegionRepo.create).not.toHaveBeenCalled();
    });
  });

  describe('addHostedRegion plan limits', () => {
    // In-memory account state: endpoint id -> assigned regions.
    let state: Map<string, string[]>;

    const addEndpoint = (id: string, regions: string[] = []) =>
      state.set(id, [...regions]);

    beforeEach(() => {
      state = new Map();
      billingService.resolveUserTier.mockResolvedValue('free');

      endpointRepo.findOne.mockImplementation(
        ({ where }: { where: { id: string } }) =>
          Promise.resolve(
            state.has(where.id)
              ? {
                  ...mockEndpoint,
                  id: where.id,
                  hostedRegions: state
                    .get(where.id)!
                    .map((region) => ({ endpointId: where.id, region })),
                }
              : null,
          ),
      );
      // Endpoints with at least one hosted region
      endpointRepo.createQueryBuilder.mockImplementation(() => ({
        innerJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getCount: jest.fn(() =>
          Promise.resolve([...state.values()].filter((r) => r.length).length),
        ),
      }));
      // Distinct regions in use
      hostedRegionRepo.createQueryBuilder.mockImplementation(() => ({
        select: jest.fn().mockReturnThis(),
        innerJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getRawMany: jest.fn(() =>
          Promise.resolve(
            [...new Set([...state.values()].flat())].map((region) => ({
              region,
            })),
          ),
        ),
      }));
      hostedRegionRepo.find.mockImplementation(
        ({ where }: { where: { endpointId: string } }) =>
          Promise.resolve(
            state.get(where.endpointId)!.map((region) => ({
              endpointId: where.endpointId,
              region,
            })),
          ),
      );
      hostedRegionRepo.save.mockImplementation(
        (entity: { endpointId: string; region: string }) => {
          state.get(entity.endpointId)!.push(entity.region);
          return Promise.resolve(entity);
        },
      );
    });

    const limitError = async (p: Promise<unknown>) => {
      const err = await p.then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(HttpException);
      return (err as HttpException).getResponse() as Record<string, unknown>;
    };

    describe('free (1 region, 1 hosted endpoint)', () => {
      it('allows one hosted endpoint', async () => {
        addEndpoint('ep-1');
        await expect(
          service.addHostedRegion('ep-1', userId, 'us-east-1'),
        ).resolves.toMatchObject({ region: 'us-east-1' });
      });

      it('refuses a second distinct region with the distinct count', async () => {
        addEndpoint('ep-1', ['us-east-1']);

        const body = await limitError(
          service.addHostedRegion('ep-1', userId, 'eu-west-1'),
        );
        expect(body).toMatchObject({
          message: 'Hosted region limit reached',
          code: 'plan_limit_exceeded',
          limit: 1,
          current: 1,
          plan: 'free',
        });
        expect(hostedRegionRepo.save).not.toHaveBeenCalled();
      });

      it('refuses a second hosted endpoint even in an in-use region', async () => {
        addEndpoint('ep-1', ['us-east-1']);
        addEndpoint('ep-2');

        const body = await limitError(
          service.addHostedRegion('ep-2', userId, 'us-east-1'),
        );
        expect(body).toMatchObject({
          message: 'Hosted endpoint limit reached',
          code: 'plan_limit_exceeded',
          limit: 1,
          current: 1,
          plan: 'free',
        });
      });
    });

    describe('pro (every region, 25 hosted endpoints)', () => {
      beforeEach(() => {
        billingService.resolveUserTier.mockResolvedValue('pro');
      });

      it('allows any number of distinct regions', async () => {
        addEndpoint('ep-1', ['us-east-1', 'eu-west-1', 'ap-southeast-1']);

        await expect(
          service.addHostedRegion('ep-1', userId, 'us-west-2'),
        ).resolves.toMatchObject({ region: 'us-west-2' });
        // No distinct-region count is needed when regions are unlimited
        expect(hostedRegionRepo.createQueryBuilder).not.toHaveBeenCalled();
      });

      it('allows 25 endpoints in the same region', async () => {
        for (let i = 1; i <= 25; i++) {
          addEndpoint(`ep-${i}`);
          await expect(
            service.addHostedRegion(`ep-${i}`, userId, 'us-east-1'),
          ).resolves.toMatchObject({ region: 'us-east-1' });
        }
        expect(hostedRegionRepo.save).toHaveBeenCalledTimes(25);
      });

      it('refuses a 26th hosted endpoint', async () => {
        for (let i = 1; i <= 25; i++) addEndpoint(`ep-${i}`, ['us-east-1']);
        addEndpoint('ep-26');

        const body = await limitError(
          service.addHostedRegion('ep-26', userId, 'us-east-1'),
        );
        expect(body).toMatchObject({
          message: 'Hosted endpoint limit reached',
          code: 'plan_limit_exceeded',
          limit: 25,
          current: 25,
          plan: 'pro',
        });
      });

      it('does not count a second region on an existing hosted endpoint as a new hosted endpoint', async () => {
        for (let i = 1; i <= 25; i++) addEndpoint(`ep-${i}`, ['us-east-1']);

        await expect(
          service.addHostedRegion('ep-25', userId, 'eu-west-1'),
        ).resolves.toMatchObject({ region: 'eu-west-1' });
      });
    });
  });

  describe('removeHostedRegion', () => {
    it('should remove a hosted region', async () => {
      endpointRepo.findOne.mockResolvedValue(mockEndpoint);

      await expect(
        service.removeHostedRegion('ep-uuid-1', userId, 'us-east-1'),
      ).resolves.not.toThrow();
    });

    it('should throw when region not found', async () => {
      endpointRepo.findOne.mockResolvedValue(mockEndpoint);
      hostedRegionRepo.delete.mockResolvedValue({ affected: 0 });

      await expect(
        service.removeHostedRegion('ep-uuid-1', userId, 'nonexistent'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('getResults', () => {
    it('should return paginated scan results', async () => {
      endpointRepo.findOne.mockResolvedValue(mockEndpoint);
      scanResultRepo.findAndCount.mockResolvedValue([[], 0]);

      const result = await service.getResults('ep-uuid-1', userId, 1, 20);

      expect(result).toEqual({ data: [], total: 0 });
    });

    it('works out keyExchangePostQuantum from keyExchange', async () => {
      endpointRepo.findOne.mockResolvedValue(mockEndpoint);
      scanResultRepo.findAndCount.mockResolvedValue([
        [
          { id: 'r1', keyExchange: 'X25519MLKEM768' },
          { id: 'r2', keyExchange: 'X25519' },
          { id: 'r3', keyExchange: null },
          { id: 'r4' },
        ],
        4,
      ]);

      const result = await service.getResults('ep-uuid-1', userId, 1, 20);

      expect(result.data.map((r) => [r.id, r.keyExchangePostQuantum])).toEqual([
        ['r1', true],
        ['r2', false],
        ['r3', null],
        ['r4', null],
      ]);
    });
  });

  describe('getLatestResults', () => {
    it('works out keyExchangePostQuantum from keyExchange', async () => {
      endpointRepo.findOne.mockResolvedValue(mockEndpoint);
      const qb = {
        select: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        setParameters: jest.fn().mockReturnThis(),
        getQuery: jest.fn().mockReturnValue('SELECT 1'),
        getMany: jest.fn().mockResolvedValue([
          { id: 'r1', keyExchange: 'SecP384r1MLKEM1024' },
          { id: 'r2', keyExchange: 'P-256' },
        ]),
      };
      scanResultRepo.createQueryBuilder.mockReturnValue(qb);

      const result = await service.getLatestResults('ep-uuid-1', userId);

      expect(result.map((r) => r.keyExchangePostQuantum)).toEqual([
        true,
        false,
      ]);
    });
  });

  describe('getAllLatestResults', () => {
    const visible = [
      { id: 'ep-1', host: 'a.example.com' },
      { id: 'ep-2', host: 'b.example.com' },
    ];
    const pairs = [
      { endpointId: 'ep-1', probeId: 'p1' },
      { endpointId: 'ep-1', probeId: 'p2' },
      { endpointId: 'ep-2', probeId: 'p1' },
    ];
    let qb: Record<string, jest.Mock>;

    beforeEach(() => {
      endpointRepo.find.mockResolvedValue(visible);
      scanResultRepo.query.mockResolvedValue(pairs);
      qb = {
        where: jest.fn().mockReturnThis(),
        setParameters: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([
          { id: 'r1', endpointId: 'ep-1', keyExchange: 'X25519MLKEM768' },
          { id: 'r2', endpointId: 'ep-2', keyExchange: 'P-256' },
        ]),
      };
      scanResultRepo.createQueryBuilder.mockReturnValue(qb);
    });

    it('reads only the endpoints of the user', async () => {
      await service.getAllLatestResults(userId);

      expect(endpointRepo.find).toHaveBeenCalledWith({
        where: { userId },
        select: { id: true, host: true },
      });
      expect(scanResultRepo.query).toHaveBeenCalledWith(RESULT_PROBES_SQL, [
        ['ep-1', 'ep-2'],
      ]);
      expect(qb.setParameters).toHaveBeenCalledWith({
        endpointIds: ['ep-1', 'ep-1', 'ep-2'],
        probeIds: ['p1', 'p2', 'p1'],
      });
    });

    it("pools the organization's endpoints", async () => {
      userRepo.findOne.mockResolvedValue({ id: userId, organizationId: 'o1' });
      userRepo.find.mockResolvedValue([{ id: userId }, { id: 'user-2' }]);

      await service.getAllLatestResults(userId);

      expect(endpointRepo.find).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: In([userId, 'user-2']) } }),
      );
    });

    it('works out keyExchangePostQuantum from keyExchange', async () => {
      const results = await service.getAllLatestResults(userId);
      expect(results.map((r) => r.keyExchangePostQuantum)).toEqual([
        true,
        false,
      ]);
    });

    it('reads no results for endpoints the caller drops', async () => {
      await service.getAllLatestResults(userId, (endpoints) =>
        Promise.resolve(endpoints.filter((e) => e.id === 'ep-2')),
      );
      expect(scanResultRepo.query).toHaveBeenCalledWith(RESULT_PROBES_SQL, [
        ['ep-2'],
      ]);
    });

    it('stops early without endpoints or results', async () => {
      endpointRepo.find.mockResolvedValueOnce([]);
      expect(await service.getAllLatestResults(userId)).toEqual([]);
      expect(scanResultRepo.query).not.toHaveBeenCalled();

      scanResultRepo.query.mockResolvedValueOnce([]);
      expect(await service.getAllLatestResults(userId)).toEqual([]);
      expect(qb.getMany).not.toHaveBeenCalled();
    });

    it('runs the same number of queries for any number of endpoints', async () => {
      const many = Array.from({ length: 300 }, (_, i) => ({
        id: `ep-${i}`,
        host: `h${i}.example.com`,
      }));
      endpointRepo.find.mockResolvedValue(many);
      scanResultRepo.query.mockResolvedValue(
        many.map((e) => ({ endpointId: e.id, probeId: 'p1' })),
      );

      await service.getAllLatestResults(userId);

      expect(endpointRepo.find).toHaveBeenCalledTimes(1);
      expect(endpointRepo.findOne).not.toHaveBeenCalled();
      expect(scanResultRepo.query).toHaveBeenCalledTimes(1);
      expect(qb.getMany).toHaveBeenCalledTimes(1);
    });
  });

  describe('exportResults', () => {
    const rows = [
      {
        probeId: 'probe-1',
        connectionSuccess: true,
        scannedAt: new Date('2026-12-01T00:00:00Z'),
        keyExchange: 'X25519MLKEM768',
        certKeyType: 'ECDSA',
        certKeySize: 256,
        certKeyCurve: 'P-256',
      },
      {
        probeId: 'probe-2',
        connectionSuccess: true,
        scannedAt: new Date('2026-11-30T00:00:00Z'),
      },
    ];

    beforeEach(() => {
      endpointRepo.findOne.mockResolvedValue(mockEndpoint);
      scanResultRepo.find = jest
        .fn()
        .mockResolvedValue(rows.map((r) => ({ ...r })));
    });

    it('appends keyExchange, keyExchangePostQuantum and certKeyCurve to CSV', async () => {
      const { data } = await service.exportResults('ep-uuid-1', userId, 'csv');
      const [header, first, second] = data
        .split('\n')
        .map((line) => line.split(','));
      const col = (name: string) => header.indexOf(name);

      // New columns go last, so existing columns keep their positions
      expect(header.slice(-3)).toEqual([
        'keyExchange',
        'keyExchangePostQuantum',
        'certKeyCurve',
      ]);
      expect(col('certSans')).toBe(header.length - 4);
      expect(first[col('keyExchange')]).toBe('X25519MLKEM768');
      expect(first[col('keyExchangePostQuantum')]).toBe('true');
      expect(first[col('certKeyCurve')]).toBe('P-256');
      // Results from probes that don't report them leave the cells empty
      expect(second[col('keyExchange')]).toBe('');
      expect(second[col('keyExchangePostQuantum')]).toBe('');
      expect(second[col('certKeyCurve')]).toBe('');
      expect(second).toHaveLength(header.length);
    });

    it('adds keyExchangePostQuantum to JSON', async () => {
      const { data } = await service.exportResults('ep-uuid-1', userId, 'json');
      const parsed = JSON.parse(data) as Record<string, unknown>[];

      expect(parsed[0]).toMatchObject({
        keyExchange: 'X25519MLKEM768',
        keyExchangePostQuantum: true,
        certKeyCurve: 'P-256',
      });
      expect(parsed[1].keyExchangePostQuantum).toBeNull();
    });
  });
});
