import { Test, TestingModule } from '@nestjs/testing';
import { ExecutionContext, INestApplication } from '@nestjs/common';
import request from 'supertest';
import { ThrottlerModule } from '@nestjs/throttler';
import { APP_GUARD } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { TierAwareThrottlerGuard } from '../src/throttler/guards/tier-aware-throttler.guard';
import { TIER_RESOLVER } from '../src/throttler/interfaces/tier-resolver.interface';
import { API_KEY_USER_RESOLVER } from '../src/throttler/interfaces/api-key-user-resolver.interface';
import { SESSION_USER_RESOLVER } from '../src/throttler/interfaces/session-user-resolver.interface';
import { createTestSessionUserResolver } from '../src/auth/services/session-user-resolver.testing';
import { TlsController } from '../src/certs/tls/tls.controller';
import { TlsService } from '../src/certs/tls/tls.service';
import { JwtOrApiKeyGuard } from '../src/auth/guards/jwt-or-api-key.guard';
import { ApiKeyAccessService } from '../src/auth/access/api-key-access.service';

describe('Rate Limiting (e2e)', () => {
  let app: INestApplication;
  // Session JWTs signed by a key the throttler's resolver trusts.
  const session = createTestSessionUserResolver();

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [
        // In-memory storage (no Redis needed for tests).
        // The default throttler config here is overridden by TierAwareThrottlerGuard
        // which resolves per-category limits from RATE_LIMIT_TIERS.
        ThrottlerModule.forRoot({
          throttlers: [{ name: 'default', ttl: 60_000, limit: 30 }],
        }),
      ],
      controllers: [TlsController],
      providers: [
        {
          provide: ApiKeyAccessService,
          useValue: new ApiKeyAccessService({ find: async () => [] } as never),
        },
        {
          provide: APP_GUARD,
          useClass: TierAwareThrottlerGuard,
        },
        {
          provide: TIER_RESOLVER,
          useValue: { resolve: async () => 'free' },
        },
        {
          provide: API_KEY_USER_RESOLVER,
          useValue: { resolve: async () => null },
        },
        {
          provide: SESSION_USER_RESOLVER,
          useValue: session.resolver,
        },
        {
          // RoleGuard's org role lookup; a solo user passes @Roles()
          provide: DataSource,
          useValue: {
            getRepository: () => ({
              findOne: () =>
                Promise.resolve({ id: 'test-user-123', role: null }),
            }),
          },
        },
        {
          provide: TlsService,
          useValue: {
            create: jest.fn().mockResolvedValue({ id: 1, status: 'pending' }),
            findAll: jest.fn().mockResolvedValue([]),
            findOne: jest.fn().mockResolvedValue({}),
            update: jest.fn().mockResolvedValue({}),
            remove: jest.fn().mockResolvedValue({}),
            revoke: jest.fn().mockResolvedValue({}),
            renew: jest
              .fn()
              .mockResolvedValue({ id: 1, status: 'renewing', skipped: false }),
            retry: jest.fn().mockResolvedValue({}),
            toResponses: jest.fn((certs: unknown[]) => Promise.resolve(certs)),
            toResponse: jest.fn((cert: unknown) => Promise.resolve(cert)),
          },
        },
      ],
    })
      .overrideGuard(JwtOrApiKeyGuard)
      .useValue({
        canActivate: (context: ExecutionContext) => {
          const req = context.switchToHttp().getRequest();
          req.user = { userId: 'test-user-123' };
          return true;
        },
      })
      .compile();

    app = moduleFixture.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('POST /certs/tls should return 429 after exceeding EXPENSIVE rate limit', async () => {
    const server = app.getHttpServer();
    const body = {
      csrPem:
        '-----BEGIN CERTIFICATE REQUEST-----\ntest\n-----END CERTIFICATE REQUEST-----',
    };

    // Signed JWT so the throttler tracks by user ID (sub claim).
    const sessionJwt = session.sign('test-user-123');

    // Free tier EXPENSIVE limit: 5 requests per hour.
    // First 5 requests should succeed (HTTP 201).
    for (let i = 0; i < 5; i++) {
      const res = await request(server)
        .post('/certs/tls')
        .set('Authorization', `Bearer ${sessionJwt}`)
        .send(body);
      expect(res.status).toBe(201);
    }

    // 6th request should be throttled (HTTP 429).
    const res = await request(server)
      .post('/certs/tls')
      .set('Authorization', `Bearer ${sessionJwt}`)
      .send(body);
    expect(res.status).toBe(429);
  });

  it("a forged JWT naming another user does not spend that user's allowance", async () => {
    const server = app.getHttpServer();
    const body = {
      csrPem:
        '-----BEGIN CERTIFICATE REQUEST-----\ntest\n-----END CERTIFICATE REQUEST-----',
    };
    // Unsigned token claiming the victim's sub. The auth guard is stubbed
    // here, so these requests succeed; the point is which bucket they hit.
    const forged = `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(
      JSON.stringify({ sub: 'victim-user-999' }),
    ).toString('base64url')}.fake`;
    for (let i = 0; i < 6; i++) {
      await request(server)
        .post('/certs/tls')
        .set('Authorization', `Bearer ${forged}`)
        .send(body);
    }

    // The victim's own allowance (5 per hour) is untouched.
    const victimJwt = session.sign('victim-user-999');
    for (let i = 0; i < 5; i++) {
      const res = await request(server)
        .post('/certs/tls')
        .set('Authorization', `Bearer ${victimJwt}`)
        .send(body);
      expect(res.status).toBe(201);
    }
  });

  it('POST /certs/tls/:id/renew has its own, larger renewal allowance', async () => {
    const server = app.getHttpServer();
    const sessionJwt = session.sign('renewing-user-456');
    const renew = () =>
      request(server)
        .post('/certs/tls/1/renew')
        .set('Authorization', `Bearer ${sessionJwt}`);

    // Free tier renewal limit: 10 per hour, twice the expensive allowance
    for (let i = 0; i < 10; i++) {
      expect((await renew()).status).toBe(201);
    }
    const res = await renew();
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();

    // Issuance keeps the expensive allowance, untouched by renewals
    const issue = await request(server)
      .post('/certs/tls')
      .set('Authorization', `Bearer ${sessionJwt}`)
      .send({
        csrPem:
          '-----BEGIN CERTIFICATE REQUEST-----\ntest\n-----END CERTIFICATE REQUEST-----',
      });
    expect(issue.status).toBe(201);
  });

  it('POST /certs/tls/:id/renew answers 202 for a renewal that waits for a slot', async () => {
    const tls = app.get<{ renew: jest.Mock }>(TlsService);
    tls.renew.mockResolvedValueOnce({
      id: 1,
      status: 'renewing',
      skipped: false,
      queued: true,
    });

    const res = await request(app.getHttpServer())
      .post('/certs/tls/1/renew')
      .set('Authorization', `Bearer ${session.sign('queued-user-789')}`);

    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ status: 'renewing', queued: true });
  });
});
