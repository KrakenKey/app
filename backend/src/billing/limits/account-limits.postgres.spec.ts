import { randomUUID } from 'node:crypto';
import type { DataSource, EntityTarget, ObjectLiteral } from 'typeorm';
import { AuthService } from '../../auth/auth.service';
import { ServiceApiKey } from '../../auth/entities/service-api-key.entity';
import { UserApiKey } from '../../auth/entities/user-api-key.entity';
import { CertificateUsage } from '../../certs/tls/entities/certificate-usage.entity';
import { TlsCrt } from '../../certs/tls/entities/tls-crt.entity';
import { TlsService } from '../../certs/tls/tls.service';
import {
  clearTestDatabase,
  openTestDatabase,
  testDatabaseUrl,
} from '../../common/database/postgres.testing';
import { DomainsService } from '../../domains/domains.service';
import { Domain } from '../../domains/entities/domain.entity';
import { EndpointsService } from '../../endpoints/endpoints.service';
import { EndpointHostedRegion } from '../../endpoints/entities/endpoint-hosted-region.entity';
import { EndpointProbeAssignment } from '../../endpoints/entities/endpoint-probe-assignment.entity';
import { Endpoint } from '../../endpoints/entities/endpoint.entity';
import { Organization } from '../../organizations/entities/organization.entity';
import { ProbeScanResult } from '../../probes/entities/probe-scan-result.entity';
import { Probe } from '../../probes/entities/probe.entity';
import { User } from '../../users/entities/user.entity';

const describeWithPostgres = testDatabaseUrl ? describe : describe.skip;

/** Everyone is on Starter: 3 domains, 3 endpoints, 2 keys, 5 certs a month. */
describeWithPostgres('plan limits on Postgres', () => {
  let ds: DataSource;
  let domains: DomainsService;
  let endpoints: EndpointsService;
  let auth: AuthService;
  let certs: TlsService;

  const repo = <T extends ObjectLiteral>(entity: EntityTarget<T>) =>
    ds.getRepository(entity);

  beforeAll(async () => {
    ds = await openTestDatabase();
    const billing = {
      resolveUserTier: () => Promise.resolve('free'),
      getResourceCountUserIds: async (id: string) => {
        const user = await repo(User).findOneByOrFail({ id });
        if (!user.organizationId) return [id];
        const { organizationId } = user;
        return (await repo(User).findBy({ organizationId })).map((u) => u.id);
      },
    } as never;
    const funnel = {
      record: () => Promise.resolve(),
      markFirst: () => Promise.resolve(false),
    } as never;
    domains = new DomainsService(
      repo(Domain),
      repo(User),
      {} as never,
      billing,
      funnel,
    );
    endpoints = new EndpointsService(
      repo(Endpoint),
      repo(EndpointHostedRegion),
      repo(EndpointProbeAssignment),
      repo(ProbeScanResult),
      repo(Probe),
      repo(User),
      billing,
      funnel,
    );
    auth = new AuthService(
      { get: () => 'test-secret' } as never,
      repo(UserApiKey),
      repo(ServiceApiKey),
      repo(User),
      repo(Domain),
      repo(TlsCrt),
      billing,
      {} as never,
      {} as never,
      funnel,
    );
    certs = new TlsService(
      repo(TlsCrt),
      repo(User),
      { add: () => Promise.resolve() } as never,
      {
        validateAndParse: (pem: string) =>
          Promise.resolve({
            raw: pem,
            parsed: {
              subject: [
                { name: 'commonName', shortName: 'CN', value: 'a.example' },
              ],
              extensions: [],
            },
            domains: ['a.example'],
          }),
        isAuthorized: () => undefined,
      } as never,
      {} as never,
      {
        findAllVerified: () => Promise.resolve([{ hostname: 'a.example' }]),
      } as never,
      {} as never,
      {} as never,
      billing,
      {} as never,
      {} as never,
    );
  }, 60_000);
  afterAll(() => ds?.destroy());

  // Ann and Bob share an organization, so they share its limits
  beforeEach(async () => {
    for (const id of ['ann', 'bob']) {
      await repo(User).insert({ id, username: id, email: `${id}@example.com` });
    }
    const org = await repo(Organization).save({
      name: 'Org',
      ownerId: 'ann',
    } as Organization);
    await repo(User).update(['ann', 'bob'], { organizationId: org.id });
  });
  afterEach(() => clearTestDatabase(ds));

  /** Eight requests at once, half of them from each member. */
  const allAtOnce = async (create: (userId: string, i: number) => unknown) => {
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => create(i % 2 ? 'ann' : 'bob', i)),
    );
    const refused = results.flatMap((r) =>
      r.status === 'rejected'
        ? [(r.reason as { response?: { code?: string } }).response?.code]
        : [],
    );
    expect(new Set(refused)).toEqual(new Set(['plan_limit_exceeded']));
    return results.length - refused.length;
  };

  it('holds for domains added at the same time', async () => {
    const added = await allAtOnce((userId, i) =>
      domains.create(userId, { hostname: `${i}.example` }),
    );
    expect(added).toBe(3);
    expect(await repo(Domain).count()).toBe(3);
  });

  it('adds the same domain once', async () => {
    const same = await Promise.all(
      [1, 2, 3].map(() => domains.create('ann', { hostname: 'a.example' })),
    );
    expect(new Set(same.map((d) => d.id)).size).toBe(1);
  });

  it('holds for endpoints added at the same time', async () => {
    const added = await allAtOnce((userId, i) =>
      endpoints.create(userId, { host: `${i}.example` }),
    );
    expect(added).toBe(3);
    expect(await repo(Endpoint).count()).toBe(3);
  });

  it('holds for API keys created at the same time', async () => {
    const added = await allAtOnce((userId, i) =>
      auth.createApiKey(userId, `key ${i}`),
    );
    expect(added).toBe(2);
    expect(await repo(UserApiKey).count()).toBe(2);
  });

  it('holds for certificates requested at the same time', async () => {
    const added = await allAtOnce((userId, i) =>
      certs.create(userId, { csrPem: `csr ${i}` }),
    );
    // Starter: two requests in progress
    expect(added).toBe(2);
    expect(await repo(TlsCrt).count()).toBe(2);
  });

  describe('a connector requesting failed certificates again', () => {
    const addFailed = async (i: number) =>
      (
        await repo(TlsCrt).save({
          userId: i % 2 ? 'ann' : 'bob',
          status: 'failed',
          managedBy: 'connector',
          requestedNames: ['a.example'],
        } as TlsCrt)
      ).id;
    const restart = (id: number) =>
      certs.renew(id, 'ann', { csrPem: `csr ${id}` });

    it('holds the limit of requests in progress', async () => {
      const ids: number[] = [];
      for (let i = 0; i < 3; i++) ids.push(await addFailed(i));

      const results = await Promise.allSettled([
        ...ids.map(restart),
        certs.create('bob', { csrPem: 'new' }),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
      expect(await repo(TlsCrt).countBy({ status: 'pending' })).toBe(2);
    });

    it('counts the month as a retry does, deleted certificates included', async () => {
      const month = `${new Date().toISOString().slice(0, 7)}-01`;
      const id = await addFailed(1);
      await repo(CertificateUsage).insert({
        userId: 'bob',
        month,
        deleted: 4,
      });
      const refused = {
        response: { message: 'Monthly certificate limit reached', current: 5 },
      };
      await expect(restart(id)).rejects.toMatchObject(refused);
      await repo(TlsCrt).update(id, { rawCsr: 'csr' });
      await expect(certs.retry(id, 'ann')).rejects.toMatchObject(refused);

      await repo(CertificateUsage).update({ userId: 'bob' }, { deleted: 3 });
      await expect(restart(id)).resolves.toMatchObject({ status: 'pending' });
    });
  });

  describe('the monthly certificate limit', () => {
    const issue = async (userId: string) => {
      const { id } = await certs.create(userId, { csrPem: randomUUID() });
      await repo(TlsCrt).update(id, {
        status: 'issued',
        crtPem: 'PEM',
        inFlightSince: null,
      });
      return id;
    };
    const revokeAndDelete = async (id: number, userId: string) => {
      await repo(TlsCrt).update(id, { status: 'revoked' });
      await certs.remove(id, userId);
    };

    it('still counts issued certificates that were deleted', async () => {
      for (const userId of ['ann', 'bob', 'ann', 'bob']) {
        await revokeAndDelete(await issue(userId), userId);
      }
      await issue('ann');

      await expect(
        certs.create('bob', { csrPem: 'one more' }),
      ).rejects.toMatchObject({
        response: {
          message: 'Monthly certificate limit reached',
          current: 5,
          limit: 5,
        },
      });
    });

    it('is free again next month', async () => {
      for (let i = 0; i < 5; i++) {
        const id = await issue('ann');
        await repo(TlsCrt).update(id, {
          createdAt: new Date(Date.now() - 32 * 86_400_000),
        });
        await revokeAndDelete(id, 'ann');
      }
      await expect(
        certs.create('ann', { csrPem: 'this month' }),
      ).resolves.toMatchObject({ status: 'pending' });
    });

    it('does not count a deleted request that never got a certificate', async () => {
      for (let i = 0; i < 6; i++) {
        const { id } = await certs.create('ann', { csrPem: `csr ${i}` });
        await repo(TlsCrt).update(id, { status: 'failed' });
        await certs.remove(id, 'ann');
      }
      expect(await repo(TlsCrt).count()).toBe(0);
    });
  });

  it('adding an endpoint again scans it only when a scan is due', async () => {
    const added = await endpoints.create('ann', { host: 'a.example' });
    const requested = async () =>
      (await repo(Endpoint).findOneByOrFail({ id: added.id }))
        .lastScanRequestedAt!;
    const first = await requested();

    const again = await endpoints.create('ann', {
      host: 'a.example',
      label: 'web',
    });
    expect(again).toMatchObject({ id: added.id, label: 'web' });
    expect(await requested()).toEqual(first);

    const hourAgo = new Date(Date.now() - 61 * 60_000);
    await repo(Endpoint).update(added.id, { lastScanRequestedAt: hourAgo });
    await endpoints.create('ann', { host: 'a.example' });
    expect((await requested()).getTime()).toBeGreaterThan(hourAgo.getTime());
  });

  describe('probes and regions of an endpoint', () => {
    const addProbe = (id: string, userId: string) =>
      repo(Probe).insert({
        id,
        name: id,
        version: '1',
        mode: 'connected',
        os: 'linux',
        arch: 'amd64',
        userId,
      });
    const addEndpoint = async (host: string, regions: string[]) => {
      const { id } = await repo(Endpoint).save({ userId: 'ann', host });
      for (const region of regions) {
        await repo(EndpointHostedRegion).insert({ endpointId: id, region });
      }
      return id;
    };
    const stateOf = async (id: string) => {
      const { label, hostedRegions, probeAssignments } =
        await endpoints.findOne(id, 'ann');
      return {
        label,
        regions: hostedRegions.map((r) => r.region).sort(),
        probes: probeAssignments.map((a) => a.probeId).sort(),
      };
    };

    beforeEach(async () => {
      await addProbe('ann-probe', 'ann');
      await addProbe('bob-probe', 'bob');
    });

    it('keeps regions that are sent again, also past the plan limit', async () => {
      await addEndpoint('a.example', ['us-east-1']);
      const id = await addEndpoint('b.example', ['us-east-1', 'eu-west-1']);
      const before = await repo(EndpointHostedRegion).findBy({
        endpointId: id,
      });

      await endpoints.update(id, 'ann', {
        label: 'web',
        hostedRegions: ['us-east-1', 'eu-west-1'],
      });

      expect(await stateOf(id)).toMatchObject({
        label: 'web',
        regions: ['eu-west-1', 'us-east-1'],
      });
      expect(
        await repo(EndpointHostedRegion).findBy({ endpointId: id }),
      ).toEqual(expect.arrayContaining(before));
    });

    it('changes nothing when a new region is refused', async () => {
      await addEndpoint('a.example', ['us-east-1']);
      const id = await addEndpoint('b.example', ['us-east-1']);

      await expect(
        endpoints.update(id, 'ann', {
          label: 'web',
          probeIds: ['ann-probe'],
          hostedRegions: ['us-east-1', 'eu-west-1'],
        }),
      ).rejects.toMatchObject({ status: 403 });

      expect(await stateOf(id)).toEqual({
        label: null,
        regions: ['us-east-1'],
        probes: [],
      });
    });

    it('swaps the only region', async () => {
      const id = await addEndpoint('a.example', ['us-east-1']);
      await endpoints.update(id, 'ann', { hostedRegions: ['eu-west-1'] });
      expect((await stateOf(id)).regions).toEqual(['eu-west-1']);
      await endpoints.update(id, 'ann', { hostedRegions: [] });
      expect((await stateOf(id)).regions).toEqual([]);
    });

    it('replaces probes, and refuses ids it does not know', async () => {
      const id = await addEndpoint('a.example', []);
      await endpoints.update(id, 'ann', { probeIds: ['ann-probe'] });
      await endpoints.update(id, 'ann', { probeIds: ['bob-probe'] });
      expect((await stateOf(id)).probes).toEqual(['bob-probe']);

      await expect(
        endpoints.update(id, 'ann', { probeIds: ['no-such-probe'] }),
      ).rejects.toMatchObject({
        status: 400,
        message: 'Unknown probe id: no-such-probe',
      });
      expect((await stateOf(id)).probes).toEqual(['bob-probe']);
    });

    it('holds the hosted limit for regions added at the same time', async () => {
      const ids = [
        await addEndpoint('a.example', []),
        await addEndpoint('b.example', []),
        await addEndpoint('c.example', []),
      ];
      await Promise.allSettled(
        ids.map((id) => endpoints.addHostedRegion(id, 'ann', 'us-east-1')),
      );
      expect(await repo(EndpointHostedRegion).count()).toBe(1);
    });

    it('does not leave an endpoint behind when its region is refused', async () => {
      await addEndpoint('a.example', ['us-east-1']);
      await expect(
        endpoints.create('ann', {
          host: 'b.example',
          hostedRegions: ['us-east-1'],
        }),
      ).rejects.toMatchObject({ status: 403 });
      expect(await repo(Endpoint).countBy({ host: 'b.example' })).toBe(0);
    });
  });
});
