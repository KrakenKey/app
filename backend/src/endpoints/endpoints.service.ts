import { FunnelService } from '../funnel/funnel.service';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  HttpException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Repository } from 'typeorm';
import { Endpoint } from './entities/endpoint.entity';
import { EndpointHostedRegion } from './entities/endpoint-hosted-region.entity';
import { EndpointProbeAssignment } from './entities/endpoint-probe-assignment.entity';
import { ProbeScanResult } from '../probes/entities/probe-scan-result.entity';
import { Probe } from '../probes/entities/probe.entity';
import { User } from '../users/entities/user.entity';
import { BillingService } from '../billing/billing.service';
import { underAccountLock } from '../billing/limits/account-lock';
import { PLAN_LIMITS } from '../billing/constants/plan-limits';
import { CreateEndpointDto } from './dto/create-endpoint.dto';
import { UpdateEndpointDto } from './dto/update-endpoint.dto';
import { planLabel, type SubscriptionPlan } from '@krakenkey/shared';
import { withKeyExchangePostQuantum } from '../probes/key-exchange';

/** What a caller needs to decide which endpoints a request may read. */
export type EndpointHost = Pick<Endpoint, 'id' | 'host'>;

/**
 * Every probe that has a stored result for each endpoint ($1 endpoint ids).
 * Steps from one probe id to the next on the (endpointId, probeId,
 * createdAt) index, so it costs one index lookup per probe instead of
 * reading every result kept in retention, as DISTINCT would.
 */
export const RESULT_PROBES_SQL = `
  SELECT e.id AS "endpointId", p."probeId"
  FROM unnest($1::uuid[]) AS e(id)
  CROSS JOIN LATERAL (
    WITH RECURSIVE seen AS (
      (SELECT s."probeId" FROM probe_scan_result s
       WHERE s."endpointId" = e.id
       ORDER BY s."probeId" LIMIT 1)
      UNION ALL
      SELECT (SELECT s."probeId" FROM probe_scan_result s
              WHERE s."endpointId" = e.id AND s."probeId" > seen."probeId"
              ORDER BY s."probeId" LIMIT 1)
      FROM seen WHERE seen."probeId" IS NOT NULL
    )
    SELECT "probeId" FROM seen WHERE "probeId" IS NOT NULL
  ) p`;

/**
 * Id of the latest result by `scannedAt` for each (endpoint, probe) pair.
 *
 * Results can arrive out of order, but never before they were scanned
 * (`scannedAt` is capped at the time of the report). So a scan later than
 * the last one received must have been received after that scan's time, and
 * only that range, usually a single row, is read from the (endpointId,
 * probeId, createdAt) index. The (endpointId, scannedAt) index would read
 * every newer result of the endpoint to find a probe that stopped reporting.
 */
export const LATEST_RESULT_IDS_SQL = `
  SELECT latest.id
  FROM unnest(CAST(:endpointIds AS uuid[]), CAST(:probeIds AS varchar[]))
    AS p("endpointId", "probeId")
  CROSS JOIN LATERAL (
    SELECT s."createdAt", LEAST(s."scannedAt", s."createdAt") AS since
    FROM probe_scan_result s
    WHERE s."endpointId" = p."endpointId" AND s."probeId" = p."probeId"
    ORDER BY s."createdAt" DESC
    LIMIT 1
  ) received
  CROSS JOIN LATERAL (
    SELECT s.id
    FROM probe_scan_result s
    WHERE s."endpointId" = p."endpointId" AND s."probeId" = p."probeId"
      AND s."createdAt" BETWEEN received.since AND received."createdAt"
    ORDER BY s."scannedAt" DESC
    LIMIT 1
  ) latest`;

@Injectable()
export class EndpointsService {
  private readonly logger = new Logger(EndpointsService.name);

  constructor(
    @InjectRepository(Endpoint)
    private readonly endpointRepo: Repository<Endpoint>,
    @InjectRepository(EndpointHostedRegion)
    private readonly hostedRegionRepo: Repository<EndpointHostedRegion>,
    @InjectRepository(EndpointProbeAssignment)
    private readonly probeAssignmentRepo: Repository<EndpointProbeAssignment>,
    @InjectRepository(ProbeScanResult)
    private readonly scanResultRepo: Repository<ProbeScanResult>,
    @InjectRepository(Probe)
    private readonly probeRepo: Repository<Probe>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly billingService: BillingService,
    private readonly funnel: FunnelService,
  ) {}

  async create(userId: string, dto: CreateEndpointDto): Promise<Endpoint> {
    const port = dto.port ?? 443;

    // If endpoint already exists, merge new probe/region assignments
    const existing = await this.endpointRepo.findOne({
      where: { userId, host: dto.host, port },
      relations: { hostedRegions: true },
    });
    if (existing) {
      // Scanned at once too, unless that was asked for recently
      const { wait, plan } = await this.scanCooldown(existing);
      await underAccountLock(
        this.endpointRepo.manager,
        userId,
        async (manager, memberIds) => {
          await manager.getRepository(Endpoint).update(existing.id, {
            // Label and SNI only if provided
            label: dto.label === undefined ? existing.label : dto.label,
            sni: dto.sni === undefined ? existing.sni : dto.sni,
            lastScanRequestedAt:
              wait === 0 ? new Date() : existing.lastScanRequestedAt,
          });
          await this.addProbes(manager, memberIds, existing.id, dto.probeIds);
          await this.addRegions(
            manager,
            memberIds,
            plan,
            existing.id,
            dto.hostedRegions,
          );
        },
      );
      return this.findOne(existing.id, userId);
    }

    // Plan-based endpoint limit check (pooled across org members)
    const plan = (await this.billingService.resolveUserTier(
      userId,
    )) as SubscriptionPlan;
    const limits = PLAN_LIMITS[plan] ?? PLAN_LIMITS.free;
    const saved = await underAccountLock(
      this.endpointRepo.manager,
      userId,
      async (manager, memberIds) => {
        const endpoints = manager.getRepository(Endpoint);
        if (limits.monitoredEndpoints !== Infinity) {
          const count = await endpoints.count({
            where: { userId: In(memberIds) },
          });
          if (count >= limits.monitoredEndpoints) {
            throw new HttpException(
              {
                message: 'Endpoint limit reached',
                code: 'plan_limit_exceeded',
                limit: limits.monitoredEndpoints,
                current: count,
                plan,
              },
              403,
            );
          }
        }
        const endpoint = await endpoints.save(
          endpoints.create({
            userId,
            host: dto.host,
            port,
            sni: dto.sni,
            label: dto.label,
            lastScanRequestedAt: new Date(), // trigger immediate scan
          }),
        );
        await this.addProbes(manager, memberIds, endpoint.id, dto.probeIds);
        await this.addRegions(
          manager,
          memberIds,
          plan,
          endpoint.id,
          dto.hostedRegions,
        );
        return endpoint;
      },
    );

    void this.funnel.record('endpoint.created', userId, {
      hosted: (dto.hostedRegions?.length ?? 0) > 0,
    });

    // Re-fetch with relations
    return this.findOne(saved.id, userId);
  }

  async listUserProbes(userId: string): Promise<Probe[]> {
    const memberIds = await this.getOrgMemberIds(userId);
    const where = memberIds
      ? { userId: In(memberIds), mode: 'connected' }
      : { userId, mode: 'connected' };
    return this.probeRepo.find({
      where,
      order: { lastSeenAt: 'DESC' },
    });
  }

  async assignProbes(
    endpointId: string,
    userId: string,
    probeIds: string[],
  ): Promise<EndpointProbeAssignment[]> {
    await this.findOne(endpointId, userId); // access check

    return underAccountLock(
      this.endpointRepo.manager,
      userId,
      (manager, memberIds) =>
        this.addProbes(manager, memberIds, endpointId, probeIds),
    );
  }

  /**
   * Assigns the account's connected probes among `probeIds` and returns
   * their assignments. Ids that aren't one of them are left out.
   */
  private async addProbes(
    manager: EntityManager,
    memberIds: string[],
    endpointId: string,
    probeIds: string[] = [],
  ): Promise<EndpointProbeAssignment[]> {
    if (probeIds.length === 0) return [];
    const probes = await manager.getRepository(Probe).find({
      where: { id: In(probeIds), userId: In(memberIds), mode: 'connected' },
    });
    const repo = manager.getRepository(EndpointProbeAssignment);
    const assignments: EndpointProbeAssignment[] = [];
    for (const { id: probeId } of probes) {
      assignments.push(
        (await repo.findOne({ where: { endpointId, probeId } })) ??
          (await repo.save(repo.create({ endpointId, probeId }))),
      );
    }
    return assignments;
  }

  async unassignProbe(
    endpointId: string,
    userId: string,
    probeId: string,
  ): Promise<void> {
    await this.findOne(endpointId, userId); // access check
    const result = await this.probeAssignmentRepo.delete({
      endpointId,
      probeId,
    });
    if (result.affected === 0) {
      throw new NotFoundException(
        `Probe '${probeId}' is not assigned to endpoint #${endpointId}`,
      );
    }
  }

  /**
   * Marks the endpoint for an on-demand scan: probes see `scanNow` and the
   * next result is accepted even inside the scan interval. At most one
   * request per the owner's plan interval, so on-demand scans can't go
   * past it: the connected minimum (60 minutes on the free plan, 15 on
   * Pro, 1 on Business), or the hosted interval when that is longer and
   * the endpoint is scanned from a hosted region (60, 30, 5).
   */
  async requestScan(id: string, userId: string): Promise<Endpoint> {
    const endpoint = await this.findOne(id, userId);
    const { wait, minutes, plan } = await this.scanCooldown(endpoint);
    if (wait > 0) {
      const waitMinutes = Math.ceil(wait / 60_000);
      throw new HttpException(
        {
          message: `A scan was already requested for this endpoint. The ${planLabel(plan)} plan allows one on-demand scan every ${minutes} minute${minutes === 1 ? '' : 's'}; try again in ${waitMinutes} minute${waitMinutes === 1 ? '' : 's'}.`,
        },
        429,
      );
    }
    endpoint.lastScanRequestedAt = new Date();
    return this.endpointRepo.save(endpoint);
  }

  /**
   * How often an on-demand scan of the endpoint may be requested on its
   * owner's plan (`minutes`), and how long until the next one (`wait`, ms).
   */
  private async scanCooldown(
    endpoint: Endpoint,
  ): Promise<{ wait: number; minutes: number; plan: SubscriptionPlan }> {
    const plan = await this.billingService.resolveUserTier(endpoint.userId);
    const limits = PLAN_LIMITS[plan];
    const minutes = endpoint.hostedRegions?.length
      ? Math.max(limits.minScanInterval, limits.hostedScanInterval)
      : limits.minScanInterval;
    const last = endpoint.lastScanRequestedAt?.getTime() ?? 0;
    return {
      wait: Math.max(0, last + minutes * 60_000 - Date.now()),
      minutes,
      plan,
    };
  }

  async findAll(userId: string): Promise<Endpoint[]> {
    const memberIds = await this.getOrgMemberIds(userId);
    if (memberIds) {
      return this.endpointRepo.find({
        where: { userId: In(memberIds) },
        relations: [
          'hostedRegions',
          'probeAssignments',
          'probeAssignments.probe',
        ],
        order: { createdAt: 'DESC' },
      });
    }
    return this.endpointRepo.find({
      where: { userId },
      relations: [
        'hostedRegions',
        'probeAssignments',
        'probeAssignments.probe',
      ],
      order: { createdAt: 'DESC' },
    });
  }

  async findOne(id: string, userId: string): Promise<Endpoint> {
    let endpoint = await this.endpointRepo.findOne({
      where: { id, userId },
      relations: [
        'hostedRegions',
        'probeAssignments',
        'probeAssignments.probe',
      ],
    });

    if (!endpoint) {
      const memberIds = await this.getOrgMemberIds(userId);
      if (memberIds) {
        endpoint = await this.endpointRepo.findOne({
          where: { id, userId: In(memberIds) },
          relations: [
            'hostedRegions',
            'probeAssignments',
            'probeAssignments.probe',
          ],
        });
      }
    }

    if (!endpoint) {
      throw new NotFoundException(`Endpoint #${id} not found`);
    }
    return endpoint;
  }

  /**
   * Updates the endpoint. `probeIds` and `hostedRegions` become the whole
   * list: what is missing from them is removed, what is new is added, and
   * the rest stays as it is. Applied together or, on an error, not at all.
   */
  async update(
    id: string,
    userId: string,
    dto: UpdateEndpointDto,
  ): Promise<Endpoint> {
    await this.findOne(id, userId); // access check
    const plan = dto.hostedRegions?.length
      ? await this.billingService.resolveUserTier(userId)
      : 'free';

    await underAccountLock(
      this.endpointRepo.manager,
      userId,
      async (manager, memberIds) => {
        const { sni, label, isActive } = dto;
        const changes = Object.fromEntries(
          Object.entries({ sni, label, isActive }).filter(
            ([, value]) => value !== undefined,
          ),
        );
        if (Object.keys(changes).length > 0) {
          await manager.getRepository(Endpoint).update(id, changes);
        }
        if (dto.probeIds) {
          await this.replaceProbes(manager, memberIds, id, dto.probeIds);
        }
        if (dto.hostedRegions) {
          await this.replaceRegions(
            manager,
            memberIds,
            plan,
            id,
            dto.hostedRegions,
          );
        }
      },
    );

    return this.findOne(id, userId);
  }

  private async replaceProbes(
    manager: EntityManager,
    memberIds: string[],
    endpointId: string,
    probeIds: string[],
  ): Promise<void> {
    const repo = manager.getRepository(EndpointProbeAssignment);
    const current = (await repo.find({ where: { endpointId } })).map(
      (a) => a.probeId,
    );
    const added = [...new Set(probeIds)].filter((p) => !current.includes(p));
    const assigned = await this.addProbes(
      manager,
      memberIds,
      endpointId,
      added,
    );
    const unknown = added.filter((p) => !assigned.some((a) => a.probeId === p));
    if (unknown.length > 0) {
      throw new BadRequestException(`Unknown probe id: ${unknown.join(', ')}`);
    }
    const removed = current.filter((p) => !probeIds.includes(p));
    if (removed.length > 0) {
      await repo.delete({ endpointId, probeId: In(removed) });
    }
  }

  private async replaceRegions(
    manager: EntityManager,
    memberIds: string[],
    plan: SubscriptionPlan,
    endpointId: string,
    regions: string[],
  ): Promise<void> {
    const repo = manager.getRepository(EndpointHostedRegion);
    const current = (await repo.find({ where: { endpointId } })).map(
      (r) => r.region,
    );
    // Removed first, so that one region can be swapped for another
    const removed = current.filter((r) => !regions.includes(r));
    if (removed.length > 0) {
      await repo.delete({ endpointId, region: In(removed) });
    }
    await this.addRegions(
      manager,
      memberIds,
      plan,
      endpointId,
      regions.filter((r) => !current.includes(r)),
      current.length > 0,
    );
  }

  async delete(id: string, userId: string): Promise<void> {
    const endpoint = await this.findOne(id, userId);
    const result = await this.endpointRepo.delete(endpoint.id);
    if (result.affected === 0) {
      throw new NotFoundException(`Endpoint #${id} not found`);
    }
  }

  async addHostedRegion(
    endpointId: string,
    userId: string,
    region: string,
  ): Promise<EndpointHostedRegion> {
    await this.findOne(endpointId, userId); // access check
    const plan = await this.billingService.resolveUserTier(userId);
    const [added] = await underAccountLock(
      this.endpointRepo.manager,
      userId,
      (manager, memberIds) =>
        this.addRegions(manager, memberIds, plan, endpointId, [region]),
    );
    return added;
  }

  /**
   * Adds the hosted regions the endpoint doesn't have yet, within the
   * plan's limits, and returns the rows for all of `regions`. `wasHosted`:
   * the endpoint already counts as a hosted one.
   */
  private async addRegions(
    manager: EntityManager,
    memberIds: string[],
    plan: SubscriptionPlan,
    endpointId: string,
    regions: string[] = [],
    wasHosted = false,
  ): Promise<EndpointHostedRegion[]> {
    if (regions.length === 0) return [];
    const repo = manager.getRepository(EndpointHostedRegion);
    const current = await repo.find({ where: { endpointId } });
    const rows: EndpointHostedRegion[] = [];
    for (const region of regions) {
      let row = current.find((r) => r.region === region);
      if (!row) {
        await this.checkRegionLimits(
          manager,
          memberIds,
          plan,
          region,
          wasHosted || current.length > 0,
        );
        row = await repo.save(repo.create({ endpointId, region }));
        current.push(row);
      }
      rows.push(row);
    }
    return rows;
  }

  /** Throws 403 when the plan doesn't allow one more region. */
  private async checkRegionLimits(
    manager: EntityManager,
    memberIds: string[],
    plan: SubscriptionPlan,
    region: string,
    isHosted: boolean,
  ): Promise<void> {
    const limits = PLAN_LIMITS[plan] ?? PLAN_LIMITS.free;

    if (limits.hostedProbeRegions === 0) {
      throw new HttpException(
        {
          message: 'Hosted monitoring is not available on your plan',
          code: 'plan_limit_exceeded',
          plan,
        },
        403,
      );
    }

    // Check hosted endpoint limit (endpoints with at least one hosted region).
    // getCount() on the endpoint alias counts distinct endpoints, so an
    // endpoint with several regions counts once.
    // Only enforced when this endpoint doesn't have hosted regions yet.
    if (!isHosted && limits.hostedMonitoredEndpoints !== Infinity) {
      const hostedEndpointCount = await manager
        .getRepository(Endpoint)
        .createQueryBuilder('e')
        .innerJoin('endpoint_hosted_region', 'ehr', 'ehr."endpointId" = e.id')
        .where('e."userId" IN (:...memberIds)', { memberIds })
        .getCount();
      if (hostedEndpointCount >= limits.hostedMonitoredEndpoints) {
        throw new HttpException(
          {
            message: 'Hosted endpoint limit reached',
            code: 'plan_limit_exceeded',
            limit: limits.hostedMonitoredEndpoints,
            current: hostedEndpointCount,
            plan,
          },
          403,
        );
      }
    }

    // Check distinct hosted regions in use across the account's endpoints.
    // A region already used by another endpoint doesn't count again.
    if (limits.hostedProbeRegions !== Infinity) {
      const rows = await manager
        .getRepository(EndpointHostedRegion)
        .createQueryBuilder('ehr')
        .select('DISTINCT ehr.region', 'region')
        .innerJoin('endpoint', 'e', 'e.id = ehr."endpointId"')
        .where('e."userId" IN (:...memberIds)', { memberIds })
        .getRawMany<{ region: string }>();
      const regionsInUse = new Set(rows.map((r) => r.region));
      if (
        !regionsInUse.has(region) &&
        regionsInUse.size >= limits.hostedProbeRegions
      ) {
        throw new HttpException(
          {
            message: 'Hosted region limit reached',
            code: 'plan_limit_exceeded',
            limit: limits.hostedProbeRegions,
            current: regionsInUse.size,
            plan,
          },
          403,
        );
      }
    }
  }

  async removeHostedRegion(
    endpointId: string,
    userId: string,
    region: string,
  ): Promise<void> {
    const endpoint = await this.findOne(endpointId, userId);
    const result = await this.hostedRegionRepo.delete({
      endpointId: endpoint.id,
      region,
    });
    if (result.affected === 0) {
      throw new NotFoundException(
        `Region '${region}' not found for endpoint #${endpointId}`,
      );
    }
  }

  async getResults(
    endpointId: string,
    userId: string,
    page = 1,
    limit = 20,
  ): Promise<{ data: ProbeScanResult[]; total: number }> {
    await this.findOne(endpointId, userId);
    const [data, total] = await this.scanResultRepo.findAndCount({
      where: { endpointId },
      order: { scannedAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return { data: data.map(withKeyExchangePostQuantum), total };
  }

  async getLatestResults(
    endpointId: string,
    userId: string,
  ): Promise<ProbeScanResult[]> {
    await this.findOne(endpointId, userId);

    // Subquery: get the id of the latest result per probeId using DISTINCT ON
    const latestIds = this.scanResultRepo
      .createQueryBuilder('sub')
      .select('DISTINCT ON (sub."probeId") sub.id')
      .where('sub."endpointId" = :endpointId')
      .orderBy('sub."probeId"')
      .addOrderBy('sub."scannedAt"', 'DESC');

    const results = await this.scanResultRepo
      .createQueryBuilder('r')
      .where('r.id IN (' + latestIds.getQuery() + ')')
      .setParameters({ endpointId })
      .getMany();
    return results.map(withKeyExchangePostQuantum);
  }

  /**
   * The latest result per probe for every endpoint the user can see (their
   * own, or their organization's), as one flat list. `restrict` narrows the
   * endpoints further, for API keys limited to specific domains. The number
   * of queries doesn't depend on the number of endpoints.
   */
  async getAllLatestResults(
    userId: string,
    restrict: (endpoints: EndpointHost[]) => Promise<EndpointHost[]> = (
      endpoints,
    ) => Promise.resolve(endpoints),
  ): Promise<ProbeScanResult[]> {
    const memberIds = await this.getOrgMemberIds(userId);
    const visible: EndpointHost[] = await this.endpointRepo.find({
      where: { userId: memberIds ? In(memberIds) : userId },
      select: { id: true, host: true },
    });
    const endpoints = await restrict(visible);
    if (endpoints.length === 0) return [];

    const pairs: { endpointId: string; probeId: string }[] =
      await this.scanResultRepo.query(RESULT_PROBES_SQL, [
        endpoints.map((e) => e.id),
      ]);
    if (pairs.length === 0) return [];

    const results = await this.scanResultRepo
      .createQueryBuilder('r')
      .where(`r.id IN (${LATEST_RESULT_IDS_SQL})`)
      .setParameters({
        endpointIds: pairs.map((p) => p.endpointId),
        probeIds: pairs.map((p) => p.probeId),
      })
      .getMany();
    return results.map(withKeyExchangePostQuantum);
  }

  async exportResults(
    endpointId: string,
    userId: string,
    format: 'json' | 'csv' = 'json',
  ): Promise<{ data: string; contentType: string; filename: string }> {
    const endpoint = await this.findOne(endpointId, userId);
    const results = (
      await this.scanResultRepo.find({
        where: { endpointId },
        order: { scannedAt: 'DESC' },
      })
    ).map(withKeyExchangePostQuantum);

    const filename = `${endpoint.host}_${endpoint.port}_scan_results`;

    if (format === 'csv') {
      const headers = [
        'scannedAt',
        'probeId',
        'probeMode',
        'probeRegion',
        'connectionSuccess',
        'connectionError',
        'latencyMs',
        'tlsVersion',
        'cipherSuite',
        'ocspStapled',
        'certSubject',
        'certIssuer',
        'certNotBefore',
        'certNotAfter',
        'certDaysUntilExpiry',
        'certKeyType',
        'certKeySize',
        'certSignatureAlgorithm',
        'certFingerprint',
        'certChainDepth',
        'certChainComplete',
        'certTrusted',
        'certSans',
        // Added in a later release: kept at the end so existing columns
        // stay where CSV consumers expect them.
        'keyExchange',
        'keyExchangePostQuantum',
        'certKeyCurve',
      ];
      const csvRows = [headers.join(',')];
      for (const r of results) {
        const row = [
          r.scannedAt?.toISOString() ?? '',
          r.probeId,
          r.probeMode ?? '',
          r.probeRegion ?? '',
          String(r.connectionSuccess),
          this.csvEscape(r.connectionError),
          r.latencyMs?.toString() ?? '',
          r.tlsVersion ?? '',
          r.cipherSuite ?? '',
          r.ocspStapled?.toString() ?? '',
          this.csvEscape(r.certSubject),
          this.csvEscape(r.certIssuer),
          r.certNotBefore?.toISOString() ?? '',
          r.certNotAfter?.toISOString() ?? '',
          r.certDaysUntilExpiry?.toString() ?? '',
          r.certKeyType ?? '',
          r.certKeySize?.toString() ?? '',
          r.certSignatureAlgorithm ?? '',
          r.certFingerprint ?? '',
          r.certChainDepth?.toString() ?? '',
          r.certChainComplete?.toString() ?? '',
          r.certTrusted?.toString() ?? '',
          this.csvEscape(r.certSans?.join('; ')),
          r.keyExchange ?? '',
          r.keyExchangePostQuantum?.toString() ?? '',
          r.certKeyCurve ?? '',
        ];
        csvRows.push(row.join(','));
      }
      return {
        data: csvRows.join('\n'),
        contentType: 'text/csv',
        filename: `${filename}.csv`,
      };
    }

    return {
      data: JSON.stringify(results, null, 2),
      contentType: 'application/json',
      filename: `${filename}.json`,
    };
  }

  private csvEscape(value: string | undefined | null): string {
    if (value == null) return '';
    if (value.includes(',') || value.includes('"') || value.includes('\n')) {
      return `"${value.replace(/"/g, '""')}"`;
    }
    return value;
  }

  private async getOrgMemberIds(userId: string): Promise<string[] | null> {
    const user = await this.userRepo.findOne({
      where: { id: userId },
      select: { id: true, organizationId: true },
    });
    if (!user?.organizationId) return null;
    const members = await this.userRepo.find({
      where: { organizationId: user.organizationId },
      select: { id: true },
    });
    return members.map((m) => m.id);
  }
}
