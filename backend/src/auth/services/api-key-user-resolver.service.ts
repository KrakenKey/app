import { HttpException, Injectable, Logger } from '@nestjs/common';
import { createHmac, randomBytes } from 'crypto';
import { AuthService } from '../auth.service';
import { ApiKeySecurityService } from './api-key-security.service';
import { ipAllowed } from '../api-key-restrictions';
import type { ApiKeyUserResolver } from '../../throttler/interfaces/api-key-user-resolver.interface';

/**
 * How long a key-to-user lookup is reused. A key revoked inside this window
 * can still be counted against its owner's (higher) rate limit bucket until
 * the entry expires. That only affects which bucket the request lands in:
 * the auth guard checks the database on every request and rejects the key
 * immediately. Kept short so plan changes and revocations show up quickly.
 */
export const API_KEY_USER_CACHE_TTL_MS = 60_000;

/** Upper bound on cached keys that exist. */
export const API_KEY_USER_CACHE_MAX_ENTRIES = 10_000;

/**
 * Upper bound on cached keys that don't resolve to an active key. Kept apart,
 * so any number of random tokens can't push out the keys in use.
 */
export const API_KEY_USER_CACHE_MAX_FAILED = 1_000;

interface CacheEntry {
  /** The key's stored (scrypt) hash. It never changes, so it never expires. */
  hash: string;
  /** null = the key did not resolve to an active key (negative entry). */
  owner: {
    userId: string;
    allowedIps: string[] | null;
    connectorId: string | null;
  } | null;
  /** Using this key counts toward the client's failed-key lockout. */
  failed: boolean;
  /** When to look the owner up again, by the same hash. */
  cachedUntil: number;
}

/**
 * Resolves user API keys to their owner for the rate limiter, with a small
 * in-process LRU cache so throttling doesn't add a scrypt hash and a database
 * query to every API key request.
 *
 * The hash of a key outlives the owner lookup, so a key in use is hashed once
 * and doesn't wait behind unknown keys (see KeyHasher). The auth guard gets
 * the hash through ApiKeySecurityService.setKeyHash, and still reads the key
 * from the database on every request.
 *
 * The cache is keyed by an HMAC-SHA256 of the key under a random secret
 * generated at startup, never the key itself, and lives only in this
 * process's memory. Cache keys are useless outside the process.
 */
@Injectable()
export class ApiKeyUserResolverService implements ApiKeyUserResolver {
  private readonly logger = new Logger(ApiKeyUserResolverService.name);
  private readonly cache = new Map<string, CacheEntry>();
  private readonly failedCache = new Map<string, CacheEntry>();
  /** Lookups in progress, so requests with the same new key share one. */
  private readonly pending = new Map<string, Promise<CacheEntry | undefined>>();
  private readonly cacheSecret = randomBytes(32);

  constructor(
    private readonly authService: AuthService,
    private readonly apiKeySecurity: ApiKeySecurityService,
  ) {}

  async resolve(
    rawKey: string,
    ip: string,
    request?: object,
  ): Promise<string | null> {
    return (await this.resolveOwner(rawKey, ip, request))?.userId ?? null;
  }

  async resolveConnector(
    rawKey: string,
    ip: string,
    request?: object,
  ): Promise<string | null> {
    return (await this.resolveOwner(rawKey, ip, request))?.connectorId ?? null;
  }

  private async resolveOwner(
    rawKey: string,
    ip: string,
    request?: object,
  ): Promise<CacheEntry['owner']> {
    const cacheKey = createHmac('sha256', this.cacheSecret)
      .update(rawKey)
      .digest('hex');

    const cached = this.get(cacheKey);
    let entry = cached && cached.cachedUntil > Date.now() ? cached : undefined;
    if (!entry?.owner) {
      // Same order as ApiKeyStrategy: a locked-out client gets no hashing
      // work and counts no further failures, and the result isn't cached so
      // the lockout keeps applying.
      if (await this.apiKeySecurity.isLockedOut(ip)) return null;
    }
    if (!entry) {
      entry = await this.lookupOnce(cacheKey, rawKey, ip, cached?.hash);
      if (!entry) return null;
    }
    if (request) this.apiKeySecurity.setKeyHash(request, entry.hash);

    const { owner } = entry;
    if (!owner) {
      // Counted here because the request may never reach ApiKeyStrategy: the
      // rate limiter can refuse it first.
      if (entry.failed) await this.apiKeySecurity.recordFailure(ip, request);
      return null;
    }
    if (owner.allowedIps && !ipAllowed(ip, owner.allowedIps)) return null;
    return owner;
  }

  /** Looks a key up and caches the result, once for concurrent requests. */
  private lookupOnce(
    cacheKey: string,
    rawKey: string,
    ip: string,
    knownHash?: string,
  ): Promise<CacheEntry | undefined> {
    let lookup = this.pending.get(cacheKey);
    if (!lookup) {
      lookup = this.lookup(rawKey, ip, knownHash)
        .then((entry) => {
          if (entry) this.set(cacheKey, entry);
          return entry;
        })
        .finally(() => this.pending.delete(cacheKey));
      this.pending.set(cacheKey, lookup);
    }
    return lookup;
  }

  /** Returns undefined (and caches nothing) if the lookup itself fails. */
  private async lookup(
    rawKey: string,
    ip: string,
    knownHash?: string,
  ): Promise<CacheEntry | undefined> {
    try {
      const hash = knownHash ?? (await this.authService.hashApiKey(rawKey, ip));
      const result = await this.authService.findApiKeyOwner(hash);
      const found = result === 'ended' ? null : result;
      let cachedUntil = Date.now() + API_KEY_USER_CACHE_TTL_MS;
      // Never reuse an entry past the key's own expiry (short-lived keys
      // from the GitHub OIDC exchange can expire within the TTL).
      if (found?.expiresAt) {
        cachedUntil = Math.min(cachedUntil, found.expiresAt.getTime());
      }
      return {
        hash,
        owner: found
          ? {
              userId: found.userId,
              allowedIps: found.allowedIps,
              connectorId: found.connectorId ?? null,
            }
          : null,
        failed: result === null,
        cachedUntil,
      };
    } catch (err) {
      // Locked out while waiting, or too many keys waiting to be hashed.
      // ApiKeyStrategy answers the client if the limiter lets it through.
      if (err instanceof HttpException) return undefined;
      this.logger.warn(
        `API key owner lookup failed, rate limiting by IP: ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
  }

  /** The cached entry, whose owner may be due for a new lookup. */
  private get(cacheKey: string): CacheEntry | undefined {
    const entry = this.cache.get(cacheKey) ?? this.failedCache.get(cacheKey);
    // Re-insert to mark as most recently used.
    if (entry) this.set(cacheKey, entry);
    return entry;
  }

  private set(cacheKey: string, entry: CacheEntry): void {
    this.cache.delete(cacheKey);
    this.failedCache.delete(cacheKey);
    const [cache, max] = entry.owner
      ? [this.cache, API_KEY_USER_CACHE_MAX_ENTRIES]
      : [this.failedCache, API_KEY_USER_CACHE_MAX_FAILED];
    cache.set(cacheKey, entry);
    while (cache.size > max) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
}
