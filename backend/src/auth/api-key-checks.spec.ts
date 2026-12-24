import { Controller, Get, INestApplication, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { randomBytes, scrypt, scryptSync } from 'crypto';
import request from 'supertest';
import { getTrustedProxies } from '../config/trusted-proxies';
import { MetricsService } from '../metrics/metrics.service';
import { RATE_LIMIT_TIERS } from '../throttler/config/rate-limit-tiers.config';
import { RateLimitCategoryDecorator } from '../throttler/decorators/rate-limit-category.decorator';
import { TierAwareThrottlerGuard } from '../throttler/guards/tier-aware-throttler.guard';
import { API_KEY_USER_RESOLVER } from '../throttler/interfaces/api-key-user-resolver.interface';
import { RateLimitCategory } from '../throttler/interfaces/rate-limit-category.enum';
import { SESSION_USER_RESOLVER } from '../throttler/interfaces/session-user-resolver.interface';
import { TIER_RESOLVER } from '../throttler/interfaces/tier-resolver.interface';
import { AuthService } from './auth.service';
import { RequireScope } from './decorators/require-scope.decorator';
import { JwtOrApiKeyGuard } from './guards/jwt-or-api-key.guard';
import { ApiKeySecurityService } from './services/api-key-security.service';
import { KEY_HASH_MAX_WAITING } from './key-hasher';
import {
  API_KEY_USER_CACHE_TTL_MS,
  ApiKeyUserResolverService,
} from './services/api-key-user-resolver.service';
import {
  TEST_SESSION_ISSUER,
  createTestSessionUserResolver,
} from './services/session-user-resolver.testing';
import { ApiKeyStrategy } from './strategies/api-key.strategy';
import { JwtStrategy } from './strategies/jwt.strategy';

// Counts the key hashes; everything else in crypto is the real thing
jest.mock('crypto', () => {
  const actual = jest.requireActual<typeof import('crypto')>('crypto');
  return {
    ...actual,
    scrypt: jest.fn(actual.scrypt),
    scryptSync: jest.fn(actual.scryptSync),
  };
});

const mockSession: { pem: string } = { pem: '' };
jest.mock('jwks-rsa', () => ({
  ...jest.requireActual<object>('jwks-rsa'),
  passportJwtSecret:
    () => (_req: unknown, _token: unknown, done: (...a: unknown[]) => void) =>
      done(null, mockSession.pem),
}));

const SECRET = 'test-hmac-secret';
const THRESHOLD = 10;
const READS = RATE_LIMIT_TIERS.free[RateLimitCategory.AUTHENTICATED_READ].limit;
const VALID_KEY = 'kk_valid';
const EXPIRED_CONNECTOR_KEY = 'kk_connector_expired';

/** The Redis commands the lockout uses, in memory. */
class FakeRedis {
  down = false;
  readonly store = new Map<string, number>();
  private check() {
    if (this.down) throw new Error('ECONNREFUSED');
  }
  async connect() {}
  disconnect() {}
  async exists(key: string) {
    this.check();
    return this.store.has(key) ? 1 : 0;
  }
  async incr(key: string) {
    this.check();
    const value = (this.store.get(key) ?? 0) + 1;
    this.store.set(key, value);
    return value;
  }
  async expire() {
    this.check();
    return 1;
  }
  async set(key: string) {
    this.check();
    if (this.store.has(key)) return null;
    this.store.set(key, 1);
    return 'OK';
  }
}

@Controller()
class TestController {
  @Get('things')
  @UseGuards(JwtOrApiKeyGuard)
  @RequireScope('certs:read')
  @RateLimitCategoryDecorator(RateLimitCategory.AUTHENTICATED_READ)
  things() {
    return { ok: true };
  }
}

/**
 * The rate limiter, the lockout and API key authentication together, as a
 * request goes through them. Only the database, Redis and the identity
 * provider's keys are replaced.
 */
describe('API key checks on a request', () => {
  let app: INestApplication;
  let redis: FakeRedis;
  const session = createTestSessionUserResolver();
  mockSession.pem = session.publicPem;

  const hashOf = (key: string) =>
    jest
      .requireActual<typeof import('crypto')>('crypto')
      .scryptSync(key, SECRET, 64)
      .toString('hex');
  const stored = new Map<string, object>([
    [
      hashOf(VALID_KEY),
      { id: 'k1', userId: 'u1', user: { id: 'u1', groups: [] } },
    ],
    [
      hashOf(EXPIRED_CONNECTOR_KEY),
      {
        id: 'k2',
        userId: 'u1',
        user: { id: 'u1', groups: [] },
        source: 'connector',
        expiresAt: new Date(0),
      },
    ],
  ]);
  const keyRepo = {
    findOne: async ({ where }: { where: { hash: string } }) =>
      stored.get(where.hash) ?? null,
    update: async () => ({ affected: 1 }),
  };

  const hashes = () =>
    (scrypt as unknown as jest.Mock).mock.calls.length +
    (scryptSync as unknown as jest.Mock).mock.calls.length;
  const get = (ip: string, authorization?: string) => {
    const req = request(app.getHttpServer())
      .get('/things')
      .set('X-Forwarded-For', ip);
    return authorization ? req.set('Authorization', authorization) : req;
  };
  const unknownKey = () => `Bearer kk_${randomBytes(24).toString('hex')}`;

  beforeEach(async () => {
    const config = new ConfigService({
      KK_HMAC_SECRET: SECRET,
      KK_AUTHENTIK_ISSUER_URL: TEST_SESSION_ISSUER,
    });
    const security = new ApiKeySecurityService(config);
    redis = new FakeRedis();
    (security as any).redis.disconnect();
    (security as any).redis = redis;
    const auth = new (AuthService as any)(
      config,
      keyRepo,
      {},
      {},
      {},
      {},
      {},
      {},
      security,
      {},
    ) as AuthService;

    const module = await Test.createTestingModule({
      imports: [
        PassportModule,
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: 60 }]),
      ],
      controllers: [TestController],
      providers: [
        { provide: ConfigService, useValue: config },
        { provide: ApiKeySecurityService, useValue: security },
        { provide: AuthService, useFactory: () => auth },
        {
          provide: MetricsService,
          useValue: { authTotal: { inc: jest.fn() } },
        },
        { provide: TIER_RESOLVER, useValue: { resolve: async () => 'free' } },
        { provide: API_KEY_USER_RESOLVER, useClass: ApiKeyUserResolverService },
        { provide: SESSION_USER_RESOLVER, useValue: session.resolver },
        ApiKeyStrategy,
        JwtStrategy,
        { provide: APP_GUARD, useClass: TierAwareThrottlerGuard },
      ],
    }).compile();
    module.useLogger(false);
    app = module.createNestApplication();
    app.getHttpAdapter().getInstance().set('trust proxy', getTrustedProxies());
    await app.listen(0, '127.0.0.1');
    (scrypt as unknown as jest.Mock).mockClear();
    (scryptSync as unknown as jest.Mock).mockClear();
  });

  afterEach(() => app.close());

  it('hashes an unknown key once and locks the client out after ten', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < THRESHOLD + 3; i++) {
      statuses.push((await get('198.51.100.1', unknownKey())).status);
    }
    expect(statuses).toEqual([
      ...Array<number>(THRESHOLD).fill(401),
      429,
      429,
      429,
    ]);
    expect(hashes()).toBe(THRESHOLD);
  });

  it('counts the same unknown key every time it is used', async () => {
    const key = unknownKey();
    const statuses: number[] = [];
    for (let i = 0; i < THRESHOLD + 1; i++) {
      statuses.push((await get('198.51.100.1', key)).status);
    }
    expect(statuses).toEqual([...Array<number>(THRESHOLD).fill(401), 429]);
    expect(hashes()).toBe(1);
  });

  it('counts failed keys on requests the rate limiter refuses', async () => {
    const ip = '198.51.100.2';
    for (let i = 0; i <= READS; i++) await get(ip);
    expect((await get(ip)).status).toBe(429);

    for (let i = 0; i < THRESHOLD * 2; i++) {
      expect((await get(ip, unknownKey())).status).toBe(429);
    }
    expect(hashes()).toBe(THRESHOLD);
    expect(redis.store.has(`lock:${ip}`)).toBe(true);
  });

  it('stops hashing for a client that sends many keys at once', async () => {
    const responses = await Promise.all(
      Array.from({ length: 60 }, () => get('198.51.100.3', unknownKey())),
    );
    expect(responses.every((r) => [401, 429].includes(r.status))).toBe(true);
    // One more may already have started when the tenth is counted
    expect(hashes()).toBeLessThanOrEqual(THRESHOLD + 1);
  });

  it('locks out an IPv6 client by its /64 network', async () => {
    for (let i = 1; i <= THRESHOLD; i++) {
      const res = await get(`2001:db8:1:1::${i.toString(16)}`, unknownKey());
      expect(res.status).toBe(401);
    }
    expect((await get('2001:db8:1:1::ffff', unknownKey())).status).toBe(429);
    expect((await get('2001:db8:1:2::1', unknownKey())).status).toBe(401);
  });

  it('accepts a valid key, hashed once, without counting it', async () => {
    for (let i = 0; i < THRESHOLD + 2; i++) {
      expect((await get('198.51.100.4', `Bearer ${VALID_KEY}`)).status).toBe(
        200,
      );
    }
    expect(hashes()).toBe(1);
    expect(redis.store.size).toBe(0);
  });

  it('answers a key in use while the queue for unknown keys is full', async () => {
    const valid = `Bearer ${VALID_KEY}`;
    expect((await get('198.51.100.7', valid)).status).toBe(200);

    // Hold the hash that runs, and fill the queue behind it
    const hold: (() => void)[] = [];
    const real = jest.requireActual<typeof import('crypto')>('crypto').scrypt;
    (scrypt as unknown as jest.Mock).mockImplementationOnce(
      (raw: string, salt: string, length: number, done: () => void) =>
        hold.push(() => real(raw, salt, length, done)),
    );
    const others = Array.from({ length: KEY_HASH_MAX_WAITING + 5 }, (_, i) =>
      get(`203.0.113.${i + 1}`, unknownKey()).then((r) => r.status),
    );
    await new Promise<void>((full) => {
      for (const other of others) {
        void other.then((status) => status === 503 && full());
      }
    });

    // Also when the limiter has to look the owner up again
    const later = Date.now() + API_KEY_USER_CACHE_TTL_MS + 1;
    const now = jest.spyOn(Date, 'now').mockReturnValue(later);
    try {
      expect((await get('198.51.100.7', valid)).status).toBe(200);
    } finally {
      now.mockRestore();
      hold[0]();
    }
    expect(new Set(await Promise.all(others))).toEqual(new Set([401, 503]));
  }, 30_000);

  it("doesn't count a connector's expired key", async () => {
    for (let i = 0; i < THRESHOLD + 2; i++) {
      const res = await get('198.51.100.5', `Bearer ${EXPIRED_CONNECTOR_KEY}`);
      expect(res.status).toBe(401);
    }
    expect(redis.store.size).toBe(0);
  });

  it('counts a caller the same way however the header is written', async () => {
    const jwt = session.sign('u1');
    const forms: [string, number][] = [
      [`Bearer ${VALID_KEY}`, 200],
      [`Bearer ${jwt}`, 200],
      [`bearer ${jwt}`, 200],
      [`Bearer ${VALID_KEY} x`, 401],
      [`Bearer ${jwt} x`, 401],
    ];
    let left = READS;
    for (const [i, [header, status]] of forms.entries()) {
      // A new address each time: only the account's own count goes down
      const res = await get(`198.51.100.${50 + i}`, header);
      expect([header, res.status]).toEqual([header, status]);
      if (status === 200) left--;
      expect(res.headers['x-ratelimit-remaining']).toBe(
        String(status === 200 ? left : READS - 1),
      );
    }
  });

  it('keeps working, with the same lockout, while Redis is down', async () => {
    redis.down = true;
    expect((await get('198.51.100.6', `Bearer ${VALID_KEY}`)).status).toBe(200);
    for (let i = 0; i < THRESHOLD; i++) {
      expect((await get('198.51.100.6', unknownKey())).status).toBe(401);
    }
    expect((await get('198.51.100.6', unknownKey())).status).toBe(429);
    // Other addresses are not affected
    expect((await get('198.51.100.7', `Bearer ${VALID_KEY}`)).status).toBe(200);
  });
});
