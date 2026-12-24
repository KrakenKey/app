import { DataSource } from 'typeorm';
import {
  clearTestDatabase,
  openTestDatabase,
  testDatabaseUrl,
} from '../common/database/postgres.testing';
import { EndpointProbeAssignment } from '../endpoints/entities/endpoint-probe-assignment.entity';
import { Endpoint } from '../endpoints/entities/endpoint.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { User } from '../users/entities/user.entity';
import { ProbeScanResult } from './entities/probe-scan-result.entity';
import { Probe } from './entities/probe.entity';
import { ProbesService } from './probes.service';

const describeWithPostgres = testDatabaseUrl ? describe : describe.skip;

describeWithPostgres('connected probes shared in an organization', () => {
  let ds: DataSource;
  let service: ProbesService;

  beforeAll(async () => {
    ds = await openTestDatabase();
    service = new ProbesService(
      ds.getRepository(Probe),
      ds.getRepository(ProbeScanResult),
      ds.getRepository(Endpoint),
      { emit: jest.fn() } as never,
      { resolveTiers: () => Promise.resolve(new Map()) } as never,
    );
  }, 60_000);
  afterAll(() => ds?.destroy());
  afterEach(() => clearTestDatabase(ds));

  const HOST = 'www.example.com';
  /** An endpoint for the same host, assigned to Ann's probe. */
  const assign = async (userId: string, host = HOST) => {
    const { id } = await ds
      .getRepository(Endpoint)
      .save({ userId, host, port: 443 } as Endpoint);
    await ds
      .getRepository(EndpointProbeAssignment)
      .insert({ endpointId: id, probeId: 'ann-probe' });
  };

  beforeEach(async () => {
    const users = ds.getRepository(User);
    for (const id of ['ann', 'bob', 'eve']) {
      await users.insert({ id, username: id, email: `${id}@example.com` });
    }
    const org = await ds
      .getRepository(Organization)
      .save({ name: 'Org', ownerId: 'ann' } as Organization);
    await users.update(['ann', 'bob'], { organizationId: org.id });
    await ds.getRepository(Probe).save({
      id: 'ann-probe',
      name: 'ann-probe',
      version: '1',
      mode: 'connected',
      os: 'linux',
      arch: 'amd64',
      userId: 'ann',
    });
    await assign('ann');
    await assign('bob');
    await assign('bob', 'bob.example.com');
    // Not in the organization, whatever the assignment says
    await assign('eve');
  });

  it("scans the assigned endpoints of the owner's organization", async () => {
    const { endpoints } = await service.getConfig('ann-probe', {
      userId: 'ann',
    });

    expect(endpoints.map((e) => `${e.userId} ${e.host}`).sort()).toEqual([
      'ann www.example.com',
      'bob bob.example.com',
      'bob www.example.com',
    ]);
  });

  it('stores a result for each of them', async () => {
    const scan = (host: string) => ({
      endpoint: { host, port: 443, sni: host },
      connection: { success: true, latencyMs: 5 },
    });

    await expect(
      service.submitReport(
        {
          probeId: 'ann-probe',
          mode: 'connected',
          timestamp: new Date().toISOString(),
          results: [scan(HOST), scan('bob.example.com')],
        } as never,
        { userId: 'ann' },
      ),
    ).resolves.toEqual({ accepted: 3, tooSoon: 0 });

    const stored = await ds.getRepository(ProbeScanResult).find();
    expect(stored.map((r) => `${r.userId} ${r.host}`).sort()).toEqual([
      'ann www.example.com',
      'bob bob.example.com',
      'bob www.example.com',
    ]);
  });

  it('keeps to its owner without an organization', async () => {
    await ds
      .getRepository(User)
      .update(['ann', 'bob'], { organizationId: null });

    const { endpoints } = await service.getConfig('ann-probe', {
      userId: 'ann',
    });

    expect(endpoints.map((e) => e.userId)).toEqual(['ann']);
  });
});
