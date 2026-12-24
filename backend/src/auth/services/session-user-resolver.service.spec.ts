import { ConfigService } from '@nestjs/config';
import { SignInUnavailableError } from './session-keys.service';
import { SessionUserResolverService } from './session-user-resolver.service';
import {
  createTestSessionUserResolver,
  TEST_SESSION_ISSUER,
} from './session-user-resolver.testing';

describe('SessionUserResolverService', () => {
  it('returns the sub of a token signed by the issuer key', async () => {
    const { resolver, sign } = createTestSessionUserResolver();
    await expect(resolver.resolve(sign('user-1'))).resolves.toBe('user-1');
  });

  it('rejects an unsigned token', async () => {
    const { resolver } = createTestSessionUserResolver();
    const header = Buffer.from(
      JSON.stringify({ alg: 'none', typ: 'JWT' }),
    ).toString('base64url');
    const body = Buffer.from(JSON.stringify({ sub: 'user-1' })).toString(
      'base64url',
    );
    await expect(resolver.resolve(`${header}.${body}.`)).resolves.toBeNull();
  });

  it('rejects a token signed by another key', async () => {
    const { resolver } = createTestSessionUserResolver();
    const other = createTestSessionUserResolver();
    await expect(resolver.resolve(other.sign('user-1'))).resolves.toBeNull();
  });

  it('rejects an expired token', async () => {
    const { resolver, sign } = createTestSessionUserResolver();
    await expect(
      resolver.resolve(sign('user-1', { expiresIn: -10 })),
    ).resolves.toBeNull();
  });

  it('rejects a token from another issuer', async () => {
    const { resolver, sign } = createTestSessionUserResolver();
    await expect(
      resolver.resolve(sign('user-1', { issuer: 'https://evil.test/' })),
    ).resolves.toBeNull();
  });

  it('rejects garbage', async () => {
    const { resolver } = createTestSessionUserResolver();
    await expect(resolver.resolve('not-a-jwt')).resolves.toBeNull();
    await expect(resolver.resolve('a.b.c')).resolves.toBeNull();
  });

  it('returns null when the signing key cannot be fetched', async () => {
    const resolver = new SessionUserResolverService(
      new ConfigService({ KK_AUTHENTIK_ISSUER_URL: TEST_SESSION_ISSUER }),
      { get: () => Promise.reject(new SignInUnavailableError()) } as never,
    );
    const { sign } = createTestSessionUserResolver();
    await expect(resolver.resolve(sign('user-1'))).resolves.toBeNull();
  });

  it('reuses a verified result but not past the token expiry', async () => {
    jest.useFakeTimers({ now: Date.now() });
    try {
      const { resolver, sign } = createTestSessionUserResolver();
      const token = sign('user-1', { expiresIn: 2 });
      await expect(resolver.resolve(token)).resolves.toBe('user-1');
      const verify = jest.spyOn(resolver as any, 'verify');
      await expect(resolver.resolve(token)).resolves.toBe('user-1');
      expect(verify).not.toHaveBeenCalled();

      jest.advanceTimersByTime(3_000);
      await expect(resolver.resolve(token)).resolves.toBeNull();
      expect(verify).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
