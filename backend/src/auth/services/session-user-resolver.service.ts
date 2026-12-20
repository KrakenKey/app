import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, randomBytes } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { JwksClient } from 'jwks-rsa';
import type { SessionUserResolver } from '../../throttler/interfaces/session-user-resolver.interface';

/** Longest a verified token is reused before its signature is checked again. */
export const SESSION_USER_CACHE_TTL_MS = 5 * 60_000;

/** Upper bound on cached tokens, so a flood of valid tokens can't grow memory. */
export const SESSION_USER_CACHE_MAX_ENTRIES = 10_000;

/** Injection token to replace the Authentik JWKS client (tests). */
export const SESSION_JWKS_CLIENT = 'SESSION_JWKS_CLIENT';

interface CacheEntry {
  userId: string;
  cachedUntil: number;
}

/**
 * Verifies a session JWT the same way JwtStrategy does (RS256 against
 * Authentik's published keys, exact issuer, not expired) and returns its
 * `sub`, for the rate limiter only. Authentication itself still happens in
 * JwtOrApiKeyGuard.
 *
 * Only tokens that verify are cached, keyed by an HMAC of the token under a
 * per-process secret, and never past the token's own `exp`. Tokens that fail
 * aren't cached; the caller falls back to IP tracking for them.
 */
@Injectable()
export class SessionUserResolverService implements SessionUserResolver {
  private readonly logger = new Logger(SessionUserResolverService.name);
  private readonly cache = new Map<string, CacheEntry>();
  private readonly cacheSecret = randomBytes(32);
  private readonly jwks: Pick<JwksClient, 'getSigningKey'>;

  constructor(
    private readonly config: ConfigService,
    @Optional()
    @Inject(SESSION_JWKS_CLIENT)
    jwks?: Pick<JwksClient, 'getSigningKey'>,
  ) {
    const issuer = (
      this.config.get<string>('KK_AUTHENTIK_ISSUER_URL') || ''
    ).replace(/\/$/, '');
    this.jwks =
      jwks ??
      new JwksClient({
        jwksUri: `${issuer}/jwks/`,
        cache: true,
        rateLimit: true,
        jwksRequestsPerMinute: 5,
        timeout: 10_000,
      });
  }

  async resolve(token: string): Promise<string | null> {
    const cacheKey = createHmac('sha256', this.cacheSecret)
      .update(token)
      .digest('hex');
    const now = Date.now();
    const hit = this.get(cacheKey, now);
    if (hit) return hit.userId;

    const verified = await this.verify(token);
    if (!verified) return null;
    const cachedUntil = Math.min(
      now + SESSION_USER_CACHE_TTL_MS,
      verified.exp * 1000,
    );
    if (cachedUntil > now) {
      this.set(cacheKey, { userId: verified.sub, cachedUntil });
    }
    return verified.sub;
  }

  private async verify(
    token: string,
  ): Promise<{ sub: string; exp: number } | null> {
    try {
      const decoded = jwt.decode(token, { complete: true });
      if (!decoded || typeof decoded === 'string') return null;
      if (decoded.header.alg !== 'RS256' || !decoded.header.kid) return null;
      const key = await this.jwks.getSigningKey(decoded.header.kid);
      const claims = jwt.verify(token, key.getPublicKey(), {
        algorithms: ['RS256'],
        issuer: this.config.get<string>('KK_AUTHENTIK_ISSUER_URL'),
      }) as jwt.JwtPayload;
      if (typeof claims.sub !== 'string' || !claims.sub) return null;
      // A token without exp never expires for JwtStrategy either; bound the
      // cache entry by the TTL alone then.
      const exp =
        typeof claims.exp === 'number' ? claims.exp : Number.MAX_SAFE_INTEGER;
      return { sub: claims.sub, exp };
    } catch (err) {
      this.logger.debug(
        `Session token not verified for rate limiting: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  private get(cacheKey: string, now: number): CacheEntry | undefined {
    const entry = this.cache.get(cacheKey);
    if (!entry) return undefined;
    this.cache.delete(cacheKey);
    if (entry.cachedUntil <= now) return undefined;
    this.cache.set(cacheKey, entry);
    return entry;
  }

  private set(cacheKey: string, entry: CacheEntry): void {
    this.cache.delete(cacheKey);
    this.cache.set(cacheKey, entry);
    while (this.cache.size > SESSION_USER_CACHE_MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }
}
