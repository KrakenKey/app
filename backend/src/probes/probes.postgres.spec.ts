import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { Endpoint } from '../endpoints/entities/endpoint.entity';
import { EndpointHostedRegion } from '../endpoints/entities/endpoint-hosted-region.entity';
import type { ScanResultDto } from './dto/submit-report.dto';
import { Probe } from './entities/probe.entity';
import { ProbeScanResult } from './entities/probe-scan-result.entity';
import { ProbesService } from './probes.service';
import { MAX_SCAN_TEXT_LENGTH, MAX_STORED_SANS } from './scan-result-text';

/**
 * Storing probe reports in a real Postgres, which decides what a column can
 * hold. Skipped unless KK_TEST_DATABASE_URL points at a throwaway database
 * (see funnel.postgres.spec.ts). The service opens its own transactions, so
 * the rows are committed and removed again through the test users.
 */
const url = process.env.KK_TEST_DATABASE_URL;
const describeWithPostgres = url ? describe : describe.skip;

describeWithPostgres('probe reports on Postgres', () => {
  let ds: DataSource;
  let service: ProbesService;
  const alerts = { emit: jest.fn().mockResolvedValue(1) };
  const REGION = `test-${randomUUID()}`;
  const PROBE = `probe-${randomUUID()}`;
  const users = [`a-${randomUUID()}`, `b-${randomUUID()}`];
  const [alice, bob] = users;
  const serviceKey = { isServiceKey: true };

  beforeAll(async () => {
    ds = new DataSource({
      type: 'postgres',
      url,
      entities: [__dirname + '/../**/*.entity.ts'],
      migrations: [__dirname + '/../migrations/*.ts'],
    });
    await ds.initialize();
    await ds.runMigrations();
    service = new ProbesService(
      ds.getRepository(Probe),
      ds.getRepository(ProbeScanResult),
      ds.getRepository(Endpoint),
      alerts as never,
      { resolveTiers: async () => new Map() } as never,
    );
  }, 60_000);

  afterAll(async () => {
    await ds?.destroy();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    for (const id of users) {
      await ds
        .getRepository(User)
        .insert({ id, username: id, email: `${id}@example.com` });
    }
    await ds.getRepository(Probe).insert({
      id: PROBE,
      name: 'hosted',
      version: '0.6.0',
      mode: 'hosted',
      region: REGION,
      os: 'linux',
      arch: 'amd64',
      status: 'active',
      lastSeenAt: new Date(),
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await ds.getRepository(Probe).delete(PROBE);
    await ds.getRepository(User).delete(users);
  });

  const addEndpoint = async (userId: string, host: string) => {
    const endpoint = await ds
      .getRepository(Endpoint)
      .save({ userId, host, port: 443 });
    await ds
      .getRepository(EndpointHostedRegion)
      .insert({ endpointId: endpoint.id, region: REGION });
    return endpoint;
  };
  const result = (
    host: string,
    certificate: Partial<ScanResultDto['certificate']> = {},
  ): ScanResultDto => ({
    endpoint: { host, port: 443, sni: host },
    connection: { success: true, latencyMs: 12, tlsVersion: 'TLS 1.3' },
    certificate: {
      subject: `CN=${host}`,
      sans: [host],
      chainComplete: true,
      trusted: true,
      ...certificate,
    },
  });
  const report = (...results: ScanResultDto[]) =>
    service.submitReport(
      {
        probeId: PROBE,
        mode: 'hosted',
        region: REGION,
        timestamp: new Date().toISOString(),
        results,
      },
      serviceKey,
    );
  const stored = (userId: string) =>
    ds.getRepository(ProbeScanResult).findBy({ userId });

  it('stores control characters replaced, next to the other results', async () => {
    await addEndpoint(alice, 'alice.example.com');
    await addEndpoint(bob, 'bob.example.com');

    await expect(
      report(
        result('alice.example.com', {
          subject: 'CN=a\0b',
          issuer: 'CN=a\u009b31m',
          sans: ['a\0b.example.com', 'ok.example.com'],
        }),
        result('bob.example.com'),
      ),
    ).resolves.toEqual({ accepted: 2, tooSoon: 0 });

    expect(await stored(alice)).toEqual([
      expect.objectContaining({
        certSubject: 'CN=a\ufffdb',
        certIssuer: 'CN=a\ufffd31m',
        certSans: ['a\ufffdb.example.com', 'ok.example.com'],
      }),
    ]);
    expect(await stored(bob)).toHaveLength(1);
  });

  it('bounds what it stores of a very large certificate', async () => {
    await addEndpoint(alice, 'alice.example.com');
    const sans = Array.from({ length: 6000 }, (_, i) => `h${i}.example.com`);
    await report(
      result('alice.example.com', { subject: 'x'.repeat(50_000), sans }),
    );

    const [row] = await stored(alice);
    expect(row.certSubject).toHaveLength(MAX_SCAN_TEXT_LENGTH);
    expect(row.certSans).toEqual(sans.slice(0, MAX_STORED_SANS));
  });

  it('stores the other results when Postgres refuses one', async () => {
    await addEndpoint(alice, 'alice.example.com');
    await addEndpoint(bob, 'bob.example.com');

    // Too large for the integer column
    await expect(
      report(
        result('alice.example.com', { keySize: 2 ** 40, trusted: false }),
        result('bob.example.com', { trusted: false }),
      ),
    ).resolves.toEqual({ accepted: 1, tooSoon: 0 });

    expect(await stored(alice)).toEqual([]);
    expect(await stored(bob)).toHaveLength(1);
    // Nobody hears about a result that isn't there
    expect(alerts.emit.mock.calls.map(([userId]) => userId)).toEqual([bob]);
  });

  it('stores the other results when an endpoint is deleted meanwhile', async () => {
    const gone = await addEndpoint(alice, 'alice.example.com');
    await addEndpoint(bob, 'bob.example.com');
    const repo = ds.getRepository(ProbeScanResult);
    const save = repo.save.bind(repo);
    const deleteFirst = jest
      .spyOn(repo, 'save')
      .mockImplementationOnce(async (rows: never) => {
        await ds.getRepository(Endpoint).delete(gone.id);
        return save(rows);
      });

    await expect(
      report(result('alice.example.com'), result('bob.example.com')),
    ).resolves.toEqual({ accepted: 1, tooSoon: 0 });
    expect(deleteFirst).toHaveBeenCalledTimes(3);
    expect(await stored(bob)).toHaveLength(1);
  });

  it('skips a result whose host or port no endpoint can have', async () => {
    await addEndpoint(bob, 'bob.example.com');
    const badPort = result('bob.example.com');
    badPort.endpoint.port = 2 ** 40;

    await expect(
      report(result('a\0b'), badPort, result('bob.example.com')),
    ).resolves.toEqual({ accepted: 1, tooSoon: 0 });
  });

  it('answers with the error when the database fails, so the probe retries', async () => {
    await addEndpoint(bob, 'bob.example.com');
    const down = new Error('Connection terminated');
    jest
      .spyOn(ds.getRepository(ProbeScanResult), 'save')
      .mockRejectedValueOnce(down);

    await expect(report(result('bob.example.com'))).rejects.toBe(down);
    expect(alerts.emit).not.toHaveBeenCalled();
    await expect(report(result('bob.example.com'))).resolves.toEqual({
      accepted: 1,
      tooSoon: 0,
    });
  });

  it('makes a stale probe active again', async () => {
    const probes = ds.getRepository(Probe);
    await probes.update(PROBE, { status: 'stale' });
    await report();
    await expect(probes.findOneBy({ id: PROBE })).resolves.toMatchObject({
      status: 'active',
    });
  });
});
