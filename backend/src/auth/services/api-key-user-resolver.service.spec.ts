import { HttpException } from '@nestjs/common';
import {
  API_KEY_USER_CACHE_MAX_FAILED,
  API_KEY_USER_CACHE_TTL_MS,
  ApiKeyUserResolverService,
} from './api-key-user-resolver.service';

const IP = '198.51.100.1';
const OWNER = { userId: 'u1', expiresAt: null, allowedIps: null };

describe('ApiKeyUserResolverService', () => {
  const auth = { hashApiKey: jest.fn(), findApiKeyOwner: jest.fn() };
  const security = {
    isLockedOut: jest.fn(),
    recordFailure: jest.fn(),
    setKeyHash: jest.fn(),
  };
  let resolver: ApiKeyUserResolverService;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.resetAllMocks();
    auth.hashApiKey.mockImplementation((key: string) =>
      Promise.resolve(`hash:${key}`),
    );
    auth.findApiKeyOwner.mockImplementation((hash: string) =>
      Promise.resolve(hash === 'hash:kk_used' ? OWNER : null),
    );
    security.isLockedOut.mockResolvedValue(false);
    resolver = new ApiKeyUserResolverService(auth as any, security as any);
  });

  afterEach(() => jest.useRealTimers());

  it('looks the owner up again after a minute, by the same hash', async () => {
    await resolver.resolve('kk_used', IP);
    await resolver.resolve('kk_used', IP);
    expect(auth.findApiKeyOwner).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(API_KEY_USER_CACHE_TTL_MS);
    expect(await resolver.resolve('kk_used', IP)).toBe('u1');
    expect(auth.findApiKeyOwner).toHaveBeenCalledTimes(2);
    expect(auth.hashApiKey).toHaveBeenCalledTimes(1);
  });

  it('sees a revocation on the next lookup', async () => {
    await resolver.resolve('kk_used', IP);
    auth.findApiKeyOwner.mockResolvedValue(null);
    jest.advanceTimersByTime(API_KEY_USER_CACHE_TTL_MS);
    expect(await resolver.resolve('kk_used', IP)).toBeNull();
    expect(security.recordFailure).toHaveBeenCalledTimes(1);
  });

  it('keeps the hash of a key in use however many unknown keys follow', async () => {
    await resolver.resolve('kk_used', IP);
    for (let i = 0; i < API_KEY_USER_CACHE_MAX_FAILED * 11; i++) {
      await resolver.resolve(`kk_unknown_${i}`, IP);
    }
    auth.hashApiKey.mockClear();
    jest.advanceTimersByTime(API_KEY_USER_CACHE_TTL_MS);
    expect(await resolver.resolve('kk_used', IP)).toBe('u1');
    expect(auth.hashApiKey).not.toHaveBeenCalled();
  });

  it('shares one lookup between concurrent requests with the same key', async () => {
    const requests = [{}, {}, {}];
    const owners = await Promise.all(
      requests.map((req) => resolver.resolve('kk_used', IP, req)),
    );
    expect(owners).toEqual(['u1', 'u1', 'u1']);
    expect(auth.hashApiKey).toHaveBeenCalledTimes(1);
    for (const req of requests) {
      expect(security.setKeyHash).toHaveBeenCalledWith(req, 'hash:kk_used');
    }
  });

  it('hands over the hash of a failed key and counts the request', async () => {
    const req = {};
    expect(await resolver.resolve('kk_unknown', IP, req)).toBeNull();
    expect(security.setKeyHash).toHaveBeenCalledWith(req, 'hash:kk_unknown');
    expect(security.recordFailure).toHaveBeenCalledWith(IP, req);
  });

  it('caches nothing when the key could not be checked', async () => {
    auth.hashApiKey.mockRejectedValueOnce(new HttpException('busy', 503));
    const req = {};
    expect(await resolver.resolve('kk_used', IP, req)).toBeNull();
    expect(security.setKeyHash).not.toHaveBeenCalled();
    expect(security.recordFailure).not.toHaveBeenCalled();
    expect(await resolver.resolve('kk_used', IP, req)).toBe('u1');
  });
});
