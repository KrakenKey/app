import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportModule } from '@nestjs/passport';
import { getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { FindOperator } from 'typeorm';
import { AuthService } from '../src/auth/auth.service';
import { ApiKeySecurityService } from '../src/auth/services/api-key-security.service';
import { ApiKeyStrategy } from '../src/auth/strategies/api-key.strategy';
import { JwtStrategy } from '../src/auth/strategies/jwt.strategy';
import { BillingService } from '../src/billing/billing.service';
import { EndpointsController } from '../src/endpoints/endpoints.controller';
import {
  EndpointsService,
  LATEST_RESULT_IDS_SQL,
  RESULT_PROBES_SQL,
} from '../src/endpoints/endpoints.service';
import { EndpointHostedRegion } from '../src/endpoints/entities/endpoint-hosted-region.entity';
import { EndpointProbeAssignment } from '../src/endpoints/entities/endpoint-probe-assignment.entity';
import { Endpoint } from '../src/endpoints/entities/endpoint.entity';
import { FunnelService } from '../src/funnel/funnel.service';
import { MetricsService } from '../src/metrics/metrics.service';
import { ProbeScanResult } from '../src/probes/entities/probe-scan-result.entity';
import { Probe } from '../src/probes/entities/probe.entity';
import { User } from '../src/users/entities/user.entity';
import { createTestApp } from './helpers/create-test-app';

// Real passport strategies, guards, controller and EndpointsService over
// in-memory tables, so who can see which results is checked end to end.

const USERS = [
  { id: 'alice', organizationId: 'org-1' },
  { id: 'bob', organizationId: 'org-1' },
  { id: 'carol', organizationId: null },
  { id: 'dave', organizationId: null },
];
const ENDPOINTS = [
  { id: 'ep-alice', userId: 'alice', host: 'www.labxp.io' },
  { id: 'ep-bob', userId: 'bob', host: 'www.example.com' },
  { id: 'ep-carol', userId: 'carol', host: 'www.carol.test' },
];
const result = (endpointId: string, probeId: string, minutesAgo: number) => ({
  id: `${endpointId}/${probeId}/${minutesAgo}`,
  endpointId,
  probeId,
  keyExchange: 'X25519MLKEM768',
  scannedAt: new Date(Date.UTC(2026, 11, 1) - minutesAgo * 60_000),
});
const RESULTS = [
  result('ep-alice', 'p1', 5),
  result('ep-alice', 'p1', 65),
  result('ep-alice', 'p2', 90),
  result('ep-bob', 'p1', 5),
  result('ep-carol', 'p1', 5),
];
const DOMAINS = [
  { id: '11111111-1111-4111-8111-111111111111', hostname: 'labxp.io' },
];

type Row = Record<string, unknown>;
const matches = (row: Row, where: Row) =>
  Object.entries(where).every(([k, v]) =>
    v instanceof FindOperator
      ? (v.value as unknown[]).includes(row[k])
      : row[k] === v,
  );
const table = (rows: Row[]) => ({
  find: ({ where }: { where: Row }) =>
    Promise.resolve(rows.filter((r) => matches(r, where))),
  findOne: ({ where }: { where: Row }) =>
    Promise.resolve(rows.find((r) => matches(r, where)) ?? null),
});

/** Answers the two queries of the bulk route from RESULTS. */
const scanResults = {
  query: (sql: string, [ids]: [string[]]) => {
    if (sql !== RESULT_PROBES_SQL) throw new Error('unexpected query');
    const pairs = new Map(
      RESULTS.filter((r) => ids.includes(r.endpointId)).map((r) => [
        `${r.endpointId}/${r.probeId}`,
        { endpointId: r.endpointId, probeId: r.probeId },
      ]),
    );
    return Promise.resolve([...pairs.values()]);
  },
  createQueryBuilder: () => {
    let params: { endpointIds: string[]; probeIds: string[] };
    const qb = {
      where: (sql: string) => {
        if (!sql.includes(LATEST_RESULT_IDS_SQL)) {
          throw new Error('unexpected query');
        }
        return qb;
      },
      setParameters: (p: typeof params) => {
        params = p;
        return qb;
      },
      getMany: () =>
        Promise.resolve(
          params.endpointIds.map((endpointId, i) => ({
            ...RESULTS.filter(
              (r) =>
                r.endpointId === endpointId && r.probeId === params.probeIds[i],
            ).sort((a, b) => +b.scannedAt - +a.scannedAt)[0],
          })),
        ),
    };
    return qb;
  },
};

describe('GET /endpoints/results/latest (e2e)', () => {
  let app: INestApplication;
  const authService = { validateApiKey: jest.fn() };

  const asKey = (userId: string, fields: Record<string, unknown> = {}) =>
    authService.validateApiKey.mockResolvedValue({
      id: 'key-1',
      user: { id: userId, groups: [] },
      ...fields,
    });
  const get = () =>
    request(app.getHttpServer())
      .get('/endpoints/results/latest')
      .set('Authorization', 'Bearer kk_test_key');
  const ids = (body: { id: string }[]) => body.map((r) => r.id).sort();

  beforeAll(async () => {
    ({ app } = await createTestApp({
      controllers: [EndpointsController],
      imports: [PassportModule],
      guardMode: 'none',
      keyAccessDomains: DOMAINS,
      providers: [
        ApiKeyStrategy,
        JwtStrategy,
        EndpointsService,
        { provide: getRepositoryToken(User), useValue: table(USERS) },
        { provide: getRepositoryToken(Endpoint), useValue: table(ENDPOINTS) },
        { provide: getRepositoryToken(ProbeScanResult), useValue: scanResults },
        { provide: getRepositoryToken(Probe), useValue: {} },
        { provide: getRepositoryToken(EndpointHostedRegion), useValue: {} },
        { provide: getRepositoryToken(EndpointProbeAssignment), useValue: {} },
        { provide: BillingService, useValue: {} },
        { provide: FunnelService, useValue: {} },
        { provide: AuthService, useValue: authService },
        {
          provide: ApiKeySecurityService,
          useValue: {
            isLockedOut: jest.fn().mockResolvedValue(false),
            recordFailure: jest.fn(),
          },
        },
        {
          provide: ConfigService,
          useValue: { get: () => 'https://auth.example.com/application/o/kk/' },
        },
        {
          provide: MetricsService,
          useValue: { authTotal: { inc: jest.fn() } },
        },
      ],
    }));
  });

  afterAll(() => app.close());

  it('needs authentication', () =>
    request(app.getHttpServer()).get('/endpoints/results/latest').expect(401));

  it("returns only the caller's own results", async () => {
    asKey('carol');
    const { body } = await get().expect(200);
    expect(ids(body)).toEqual(['ep-carol/p1/5']);
    expect(body[0]).toMatchObject({
      endpointId: 'ep-carol',
      probeId: 'p1',
      keyExchangePostQuantum: true,
    });
  });

  it('is empty for a user without endpoints', async () => {
    asKey('dave');
    const { body } = await get().expect(200);
    expect(body).toEqual([]);
  });

  it('pools an organization: the latest result per endpoint and probe', async () => {
    for (const member of ['alice', 'bob']) {
      asKey(member);
      const { body } = await get().expect(200);
      expect(ids(body)).toEqual([
        'ep-alice/p1/5',
        'ep-alice/p2/90',
        'ep-bob/p1/5',
      ]);
    }
  });

  it('leaves out hosts an API key limited to a domain cannot reach', async () => {
    asKey('alice', { allowedDomainIds: [DOMAINS[0].id] });
    const { body } = await get().expect(200);
    expect(ids(body)).toEqual(['ep-alice/p1/5', 'ep-alice/p2/90']);
  });

  it('needs the endpoints:read scope', async () => {
    asKey('carol', { scopes: ['certs:read'] });
    const { body } = await get().expect(403);
    expect(body.message).toContain('endpoints:read');
    asKey('carol', { scopes: ['endpoints:read'] });
    await get().expect(200);
  });
});
