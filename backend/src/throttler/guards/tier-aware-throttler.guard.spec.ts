import { Reflector } from '@nestjs/core';
import { TierAwareThrottlerGuard } from './tier-aware-throttler.guard';
import { RateLimitCategory } from '../interfaces/rate-limit-category.enum';
import {
  RATE_LIMIT_TIERS,
  DEFAULT_TIER,
  RENEWAL_LIMITS_PER_HOUR,
} from '../config/rate-limit-tiers.config';
import {
  ApiKeyUserResolverService,
  API_KEY_USER_CACHE_TTL_MS,
} from '../../auth/services/api-key-user-resolver.service';
import { createTestSessionUserResolver } from '../../auth/services/session-user-resolver.testing';

// Session JWTs signed by a test key the resolver trusts, and an unsigned
// token carrying the same kind of claims, as an attacker would send.
const session = createTestSessionUserResolver();
const signed = (sub: string) => session.sign(sub);
const forgedJwt = (sub: string) =>
  `eyJhbGciOiJSUzI1NiIsImtpZCI6InRlc3Qtc2Vzc2lvbi1rZXkifQ.${Buffer.from(
    JSON.stringify({ sub }),
  ).toString('base64url')}.sig`;

describe('TierAwareThrottlerGuard', () => {
  let guard: TierAwareThrottlerGuard;
  let mockTierResolver: { resolve: jest.Mock };
  let mockReflector: Reflector;
  let mockStorageService: any;
  let parentHandleRequest: jest.SpyInstance;
  // Stands in for the hashed-key database lookup in AuthService
  let findApiKeyOwner: jest.Mock;
  let isLockedOut: jest.Mock;
  let recordFailure: jest.Mock;

  beforeEach(() => {
    mockTierResolver = { resolve: jest.fn() };
    mockReflector = new Reflector();
    mockStorageService = {};
    findApiKeyOwner = jest.fn().mockResolvedValue(null);
    isLockedOut = jest.fn().mockResolvedValue(false);
    recordFailure = jest.fn().mockResolvedValue(undefined);
    const apiKeyUserResolver = new ApiKeyUserResolverService(
      {
        hashApiKey: (key: string) => Promise.resolve(key),
        findApiKeyOwner,
      } as any,
      { isLockedOut, recordFailure, setKeyHash: jest.fn() } as any,
    );

    guard = new TierAwareThrottlerGuard(
      { throttlers: [{ ttl: 60000, limit: 10 }] } as any,
      mockStorageService,
      mockReflector,
      mockTierResolver,
      apiKeyUserResolver,
      session.resolver,
    );

    // Spy on parent handleRequest to avoid actual throttle logic
    parentHandleRequest = jest
      .spyOn(
        Object.getPrototypeOf(TierAwareThrottlerGuard.prototype),
        'handleRequest',
      )
      .mockResolvedValue(true);
  });

  afterEach(() => {
    parentHandleRequest.mockRestore();
  });

  describe('getTracker', () => {
    it('should return user tracker for a verified JWT', async () => {
      const req = {
        headers: { authorization: `Bearer ${signed('user-123')}` },
      };

      const tracker = await (guard as any).getTracker(req);

      expect(tracker).toBe('user:user-123');
    });

    it('keys an unsigned JWT on IP, not on its claimed sub', async () => {
      const req = {
        headers: { authorization: `Bearer ${forgedJwt('victim-1')}` },
        ip: '7.7.7.7',
      };

      const tracker = await (guard as any).getTracker(req);

      expect(tracker).toBe('7.7.7.7');
    });

    it('keys a JWT signed by another key on IP', async () => {
      const other = createTestSessionUserResolver();
      const req = {
        headers: { authorization: `Bearer ${other.sign('victim-2')}` },
        ip: '7.7.7.8',
      };

      expect(await (guard as any).getTracker(req)).toBe('7.7.7.8');
    });

    it('keys an expired JWT on IP', async () => {
      const req = {
        headers: {
          authorization: `Bearer ${session.sign('victim-3', { expiresIn: -10 })}`,
        },
        ip: '7.7.7.9',
      };

      expect(await (guard as any).getTracker(req)).toBe('7.7.7.9');
    });

    it('keys a JWT from another issuer on IP', async () => {
      const req = {
        headers: {
          authorization: `Bearer ${session.sign('victim-4', { issuer: 'https://evil.test/' })}`,
        },
        ip: '7.7.7.10',
      };

      expect(await (guard as any).getTracker(req)).toBe('7.7.7.10');
    });

    it('should return user tracker when req.user is populated', async () => {
      const req = {
        user: { userId: 'user-456' },
        headers: {},
      };

      const tracker = await (guard as any).getTracker(req);

      expect(tracker).toBe('user:user-456');
    });

    it('tracks IPv6 clients by their /64 network', async () => {
      const track = (ip: string) =>
        (guard as any).getTracker({ headers: {}, ip }) as Promise<string>;

      expect(await track('2001:db8:1:2::1')).toBe(
        await track('2001:db8:1:2:ffff::9'),
      );
      expect(await track('2001:db8:1:2::1')).not.toBe(
        await track('2001:db8:1:3::1'),
      );
      expect(await track('::ffff:1.2.3.4')).toBe('1.2.3.4');
    });

    it('should fall back to IP when no auth header', async () => {
      const req = { headers: {}, ip: '1.2.3.4' };

      const tracker = await (guard as any).getTracker(req);

      expect(tracker).toBe('1.2.3.4');
    });

    it('should fall back to IP for unknown API key tokens', async () => {
      const req = {
        headers: { authorization: 'Bearer kk_abc123' },
        ip: '5.6.7.8',
      };

      const tracker = await (guard as any).getTracker(req);

      expect(tracker).toBe('5.6.7.8');
    });

    it('ignores the spoofable ips array and keys on req.ip', async () => {
      // req.ips[0] is the leftmost X-Forwarded-For entry, which a client
      // can forge; req.ip resolves through the trusted proxy chain.
      const req = { headers: {}, ips: ['10.0.0.1', '10.0.0.2'], ip: '1.2.3.4' };

      const tracker = await (guard as any).getTracker(req);

      expect(tracker).toBe('1.2.3.4');
    });

    it('should fall back to IP on malformed JWT', async () => {
      const req = {
        headers: { authorization: 'Bearer not.valid-base64.token' },
        ip: '9.9.9.9',
      };

      const tracker = await (guard as any).getTracker(req);

      expect(tracker).toBe('9.9.9.9');
    });
  });

  describe('public routes', () => {
    const req = {
      method: 'POST',
      headers: { authorization: `Bearer ${signed('signed-123')}` },
      ip: '1.2.3.4',
    };
    const context = {
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => ({}),
      }),
      getHandler: () => () => {},
      getClass: () => class {},
    } as any;

    beforeEach(() => {
      jest
        .spyOn(mockReflector, 'getAllAndOverride')
        .mockReturnValue(RateLimitCategory.PUBLIC);
    });

    it('keys on IP even when a bearer token is sent', async () => {
      const tracker = await (guard as any).getTracker(req, context);

      expect(tracker).toBe('1.2.3.4');
    });

    it('does not resolve a tier from the token', async () => {
      await (guard as any).handleRequest({ context });

      expect(mockTierResolver.resolve).not.toHaveBeenCalled();
      const expectedLimits =
        RATE_LIMIT_TIERS[DEFAULT_TIER][RateLimitCategory.PUBLIC];
      expect(parentHandleRequest).toHaveBeenCalledWith(
        expect.objectContaining({ limit: expectedLimits.limit }),
      );
    });

    it('still keys authenticated routes by user', async () => {
      jest
        .spyOn(mockReflector, 'getAllAndOverride')
        .mockReturnValue(RateLimitCategory.AUTHENTICATED_WRITE);

      const tracker = await (guard as any).getTracker(req, context);

      expect(tracker).toBe('user:signed-123');
    });
  });

  describe('handleRequest', () => {
    function createContext(method = 'GET') {
      return {
        switchToHttp: () => ({
          getRequest: () => ({
            method,
            headers: {},
            ip: '1.2.3.4',
          }),
          getResponse: () => ({}),
        }),
        getHandler: () => () => {},
        getClass: () => class {},
      } as any;
    }

    it('should use free tier limits when no user is identified', async () => {
      jest
        .spyOn(mockReflector, 'getAllAndOverride')
        .mockReturnValue(RateLimitCategory.PUBLIC);

      await (guard as any).handleRequest({ context: createContext() });

      const expectedLimits =
        RATE_LIMIT_TIERS[DEFAULT_TIER][RateLimitCategory.PUBLIC];
      expect(parentHandleRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          limit: expectedLimits.limit,
          ttl: expectedLimits.ttl,
        }),
      );
    });

    it('should resolve tier for authenticated user', async () => {
      const token = signed('user-pro');
      const context = {
        switchToHttp: () => ({
          getRequest: () => ({
            method: 'POST',
            headers: { authorization: `Bearer ${token}` },
            ip: '1.2.3.4',
          }),
          getResponse: () => ({}),
        }),
        getHandler: () => () => {},
        getClass: () => class {},
      } as any;

      jest
        .spyOn(mockReflector, 'getAllAndOverride')
        .mockReturnValue(RateLimitCategory.AUTHENTICATED_WRITE);
      mockTierResolver.resolve.mockResolvedValue('business');

      await (guard as any).handleRequest({ context });

      const expectedLimits =
        RATE_LIMIT_TIERS['business'][RateLimitCategory.AUTHENTICATED_WRITE];
      expect(parentHandleRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          limit: expectedLimits.limit,
          ttl: expectedLimits.ttl,
        }),
      );
    });

    it.each([
      ['free', 10, 5],
      ['pro', 120, 30],
      ['business', 300, 60],
      ['enterprise', 600, 100],
    ])(
      'gives %s renewals %i an hour, apart from the expensive %i',
      async (tier, renewals, expensive) => {
        const token = signed('u1');
        const context = {
          switchToHttp: () => ({
            getRequest: () => ({
              method: 'POST',
              headers: { authorization: `Bearer ${token}` },
              ip: '1.2.3.4',
            }),
            getResponse: () => ({}),
          }),
          getHandler: () => () => {},
          getClass: () => class {},
        } as any;
        mockTierResolver.resolve.mockResolvedValue(tier);
        const category = jest.spyOn(mockReflector, 'getAllAndOverride');

        category.mockReturnValue(RateLimitCategory.RENEWAL);
        await (guard as any).handleRequest({ context });
        category.mockReturnValue(RateLimitCategory.EXPENSIVE);
        await (guard as any).handleRequest({ context });

        expect(RENEWAL_LIMITS_PER_HOUR[tier]).toBe(renewals);
        expect(parentHandleRequest).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({ limit: renewals, ttl: 3_600_000 }),
        );
        expect(parentHandleRequest).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({ limit: expensive, ttl: 3_600_000 }),
        );
      },
    );

    it('should default to free tier if tier resolution fails', async () => {
      const token = signed('user-err');
      const context = {
        switchToHttp: () => ({
          getRequest: () => ({
            method: 'GET',
            headers: { authorization: `Bearer ${token}` },
            ip: '1.2.3.4',
          }),
          getResponse: () => ({}),
        }),
        getHandler: () => () => {},
        getClass: () => class {},
      } as any;

      jest
        .spyOn(mockReflector, 'getAllAndOverride')
        .mockReturnValue(RateLimitCategory.AUTHENTICATED_READ);
      mockTierResolver.resolve.mockRejectedValue(new Error('DB down'));

      await (guard as any).handleRequest({ context });

      const expectedLimits =
        RATE_LIMIT_TIERS[DEFAULT_TIER][RateLimitCategory.AUTHENTICATED_READ];
      expect(parentHandleRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          limit: expectedLimits.limit,
        }),
      );
    });
  });

  describe('API key requests', () => {
    const STARTER_KEY = 'kk_starter0123456789';
    const FREE_KEY = 'kk_free0123456789';

    function apiKeyContext(
      token: string,
      category = RateLimitCategory.AUTHENTICATED_READ,
      ip = '5.6.7.8',
    ) {
      const req = {
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
        ip,
      };
      jest.spyOn(mockReflector, 'getAllAndOverride').mockReturnValue(category);
      const context = {
        switchToHttp: () => ({
          getRequest: () => req,
          getResponse: () => ({}),
        }),
        getHandler: () => () => {},
        getClass: () => class {},
      } as any;
      return { req, context };
    }

    beforeEach(() => {
      findApiKeyOwner.mockImplementation((key: string) => {
        if (key === STARTER_KEY) {
          return Promise.resolve({
            userId: 'user-starter',
            expiresAt: null,
            allowedIps: null,
          });
        }
        if (key === FREE_KEY) {
          return Promise.resolve({
            userId: 'user-free',
            expiresAt: null,
            allowedIps: null,
          });
        }
        return Promise.resolve(null);
      });
      mockTierResolver.resolve.mockImplementation((userId: string) =>
        Promise.resolve(userId === 'user-starter' ? 'pro' : 'free'),
      );
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('applies the starter limit and tracks by user for a starter key', async () => {
      const { req, context } = apiKeyContext(STARTER_KEY);

      await (guard as any).handleRequest({ context });

      expect(mockTierResolver.resolve).toHaveBeenCalledWith('user-starter');
      expect(parentHandleRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          limit:
            RATE_LIMIT_TIERS['pro'][RateLimitCategory.AUTHENTICATED_READ].limit,
        }),
      );
      expect(await (guard as any).getTracker(req, context)).toBe(
        'user:user-starter',
      );
    });

    it('applies the free limit for a free user key', async () => {
      const { req, context } = apiKeyContext(FREE_KEY);

      await (guard as any).handleRequest({ context });

      expect(parentHandleRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          limit:
            RATE_LIMIT_TIERS['free'][RateLimitCategory.AUTHENTICATED_READ]
              .limit,
        }),
      );
      expect(await (guard as any).getTracker(req, context)).toBe(
        'user:user-free',
      );
    });

    it('falls back to IP and the default tier for an unknown key', async () => {
      const { req, context } = apiKeyContext('kk_unknown');

      await (guard as any).handleRequest({ context });

      expect(mockTierResolver.resolve).not.toHaveBeenCalled();
      expect(parentHandleRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          limit:
            RATE_LIMIT_TIERS[DEFAULT_TIER][RateLimitCategory.AUTHENTICATED_READ]
              .limit,
        }),
      );
      expect(await (guard as any).getTracker(req, context)).toBe('5.6.7.8');
    });

    it('falls back to IP when the lookup fails', async () => {
      findApiKeyOwner.mockRejectedValue(new Error('DB down'));
      const { req, context } = apiKeyContext(STARTER_KEY);

      expect(await (guard as any).getTracker(req, context)).toBe('5.6.7.8');
    });

    it('falls back to IP for a key used outside its IP allowlist', async () => {
      findApiKeyOwner.mockResolvedValue({
        userId: 'user-starter',
        expiresAt: null,
        allowedIps: ['10.0.0.0/8'],
      });
      const allowed = apiKeyContext(STARTER_KEY, undefined, '10.1.2.3');
      expect(
        await (guard as any).getTracker(allowed.req, allowed.context),
      ).toBe('user:user-starter');

      const denied = apiKeyContext(STARTER_KEY, undefined, '5.6.7.8');
      expect(await (guard as any).getTracker(denied.req, denied.context)).toBe(
        '5.6.7.8',
      );
    });

    it('does no lookup while the client IP is locked out', async () => {
      isLockedOut.mockResolvedValue(true);
      const { req, context } = apiKeyContext(STARTER_KEY);

      expect(await (guard as any).getTracker(req, context)).toBe('5.6.7.8');
      expect(findApiKeyOwner).not.toHaveBeenCalled();
    });

    it('keeps service keys on IP tracking without a lookup', async () => {
      const { req, context } = apiKeyContext('kk_svc_abc123');

      await (guard as any).handleRequest({ context });

      expect(findApiKeyOwner).not.toHaveBeenCalled();
      expect(mockTierResolver.resolve).not.toHaveBeenCalled();
      expect(await (guard as any).getTracker(req, context)).toBe('5.6.7.8');
    });

    it('never resolves a key on public routes', async () => {
      const { req, context } = apiKeyContext(
        STARTER_KEY,
        RateLimitCategory.PUBLIC,
      );

      await (guard as any).handleRequest({ context });

      expect(findApiKeyOwner).not.toHaveBeenCalled();
      expect(parentHandleRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          limit: RATE_LIMIT_TIERS[DEFAULT_TIER][RateLimitCategory.PUBLIC].limit,
        }),
      );
      expect(await (guard as any).getTracker(req, context)).toBe('5.6.7.8');
    });

    it('counts connector reports per connector, at the same limit on every tier', async () => {
      findApiKeyOwner.mockImplementation((key: string) =>
        Promise.resolve(
          key === 'kk_connector_key'
            ? {
                userId: 'user-starter',
                expiresAt: null,
                allowedIps: null,
                connectorId: 'conn-1',
              }
            : key === STARTER_KEY
              ? {
                  userId: 'user-starter',
                  expiresAt: null,
                  allowedIps: null,
                  connectorId: null,
                }
              : null,
        ),
      );
      const conn = apiKeyContext(
        'kk_connector_key',
        RateLimitCategory.CONNECTOR_REPORT,
      );
      await (guard as any).handleRequest({ context: conn.context });
      const rule =
        RATE_LIMIT_TIERS[DEFAULT_TIER][RateLimitCategory.CONNECTOR_REPORT];
      expect(parentHandleRequest).toHaveBeenCalledWith(
        expect.objectContaining({ limit: rule.limit, ttl: rule.ttl }),
      );
      expect(mockTierResolver.resolve).not.toHaveBeenCalled();
      expect(await (guard as any).getTracker(conn.req, conn.context)).toBe(
        'connector:conn-1',
      );
      for (const tier of Object.values(RATE_LIMIT_TIERS)) {
        expect(tier[RateLimitCategory.CONNECTOR_REPORT]).toEqual(rule);
      }

      // Not a connector's key: falls back to the IP (the route refuses it)
      const other = apiKeyContext(
        STARTER_KEY,
        RateLimitCategory.CONNECTOR_REPORT,
      );
      expect(await (guard as any).getTracker(other.req, other.context)).toBe(
        '5.6.7.8',
      );
    });

    it('tracks connector key exchange by IP with room for many connectors', async () => {
      const { req, context } = apiKeyContext(
        STARTER_KEY,
        RateLimitCategory.CONNECTOR_TOKEN,
      );
      await (guard as any).handleRequest({ context });
      expect(findApiKeyOwner).not.toHaveBeenCalled();
      const rule =
        RATE_LIMIT_TIERS[DEFAULT_TIER][RateLimitCategory.CONNECTOR_TOKEN];
      expect(rule.limit).toBe(60);
      expect(parentHandleRequest).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 60 }),
      );
      expect(await (guard as any).getTracker(req, context)).toBe('5.6.7.8');
    });

    it('keeps strict public routes on IP tracking at the lower limit', async () => {
      const { req, context } = apiKeyContext(
        STARTER_KEY,
        RateLimitCategory.PUBLIC_STRICT,
      );

      await (guard as any).handleRequest({ context });

      expect(findApiKeyOwner).not.toHaveBeenCalled();
      const strict =
        RATE_LIMIT_TIERS[DEFAULT_TIER][RateLimitCategory.PUBLIC_STRICT];
      expect(strict.limit).toBeLessThan(
        RATE_LIMIT_TIERS[DEFAULT_TIER][RateLimitCategory.PUBLIC].limit,
      );
      expect(parentHandleRequest).toHaveBeenCalledWith(
        expect.objectContaining({ limit: strict.limit, ttl: strict.ttl }),
      );
      expect(await (guard as any).getTracker(req, context)).toBe('5.6.7.8');
    });

    it('looks a key up once per request', async () => {
      const { req, context } = apiKeyContext(STARTER_KEY);

      await (guard as any).handleRequest({ context });
      await (guard as any).getTracker(req, context);

      expect(findApiKeyOwner).toHaveBeenCalledTimes(1);
    });

    it('reuses the lookup across requests within the TTL', async () => {
      jest.useFakeTimers({ now: Date.now() });

      const first = apiKeyContext(STARTER_KEY);
      await (guard as any).handleRequest({ context: first.context });
      const second = apiKeyContext(STARTER_KEY);
      await (guard as any).handleRequest({ context: second.context });
      expect(findApiKeyOwner).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(API_KEY_USER_CACHE_TTL_MS + 1);
      const third = apiKeyContext(STARTER_KEY);
      await (guard as any).handleRequest({ context: third.context });
      expect(findApiKeyOwner).toHaveBeenCalledTimes(2);
    });

    it('drops a cached key once the key itself expires', async () => {
      jest.useFakeTimers({ now: Date.now() });
      findApiKeyOwner.mockResolvedValue({
        userId: 'user-starter',
        expiresAt: new Date(Date.now() + 5_000),
        allowedIps: null,
      });

      const first = apiKeyContext(STARTER_KEY);
      await (guard as any).getTracker(first.req, first.context);

      jest.advanceTimersByTime(5_001);
      findApiKeyOwner.mockResolvedValue(null);
      const second = apiKeyContext(STARTER_KEY);
      expect(await (guard as any).getTracker(second.req, second.context)).toBe(
        '5.6.7.8',
      );
      expect(findApiKeyOwner).toHaveBeenCalledTimes(2);
    });
  });

  describe('resolveCategory', () => {
    it('should return decorator category when set', () => {
      jest
        .spyOn(mockReflector, 'getAllAndOverride')
        .mockReturnValue(RateLimitCategory.EXPENSIVE);

      const context = {
        getHandler: () => () => {},
        getClass: () => class {},
        switchToHttp: () => ({ getRequest: () => ({}) }),
      } as any;

      const result = (guard as any).resolveCategory(context);

      expect(result).toBe(RateLimitCategory.EXPENSIVE);
    });

    it('should infer READ for GET requests when no decorator', () => {
      jest.spyOn(mockReflector, 'getAllAndOverride').mockReturnValue(undefined);

      const context = {
        getHandler: () => () => {},
        getClass: () => class {},
        switchToHttp: () => ({ getRequest: () => ({ method: 'GET' }) }),
      } as any;

      const result = (guard as any).resolveCategory(context);

      expect(result).toBe(RateLimitCategory.AUTHENTICATED_READ);
    });

    it('should infer WRITE for POST requests when no decorator', () => {
      jest.spyOn(mockReflector, 'getAllAndOverride').mockReturnValue(undefined);

      const context = {
        getHandler: () => () => {},
        getClass: () => class {},
        switchToHttp: () => ({ getRequest: () => ({ method: 'POST' }) }),
      } as any;

      const result = (guard as any).resolveCategory(context);

      expect(result).toBe(RateLimitCategory.AUTHENTICATED_WRITE);
    });
  });
});
