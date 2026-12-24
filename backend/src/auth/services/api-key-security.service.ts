import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { normalizeIp } from '@nestjs/throttler';
import type Redis from 'ioredis';
import { createRedis } from '../../common/redis/redis-client';
import { MemoryRateLimit } from '../../throttler/memory-rate-limit';

/** Most client addresses counted in memory at once. */
const LOCAL_LOCKOUT_MAX_CLIENTS = 10_000;

/** The answer to any API key from a client that is locked out. */
export function apiKeyLockoutError(): HttpException {
  return new HttpException(
    'Too many failed API key attempts. Try again later.',
    HttpStatus.TOO_MANY_REQUESTS,
  );
}

/**
 * Brute-force protection for API key authentication.
 *
 * Failed API key validations cannot be attributed to a specific key (an
 * unknown key hashes to nothing in the database), so failures are counted
 * per client IP. When an IP crosses the failure threshold inside the
 * counting window it is locked out of API key auth for the lockout period.
 *
 * The lockout check runs *before* the expensive scrypt hash, so a locked-out
 * client also stops consuming hashing CPU.
 *
 * While Redis is unavailable, failures and lockouts are counted in this
 * process instead, with the same limits. A lockout that starts there lasts its
 * full time, also once Redis is back.
 */
@Injectable()
export class ApiKeySecurityService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ApiKeySecurityService.name);
  private readonly redis: Redis;
  private readonly failureThreshold: number;
  private readonly windowSeconds: number;
  private readonly lockoutSeconds: number;
  /** Failures and lockouts per IP while Redis is unavailable. */
  private readonly local = new MemoryRateLimit(LOCAL_LOCKOUT_MAX_CLIENTS);
  /** Requests whose failed key is already counted. */
  private readonly countedRequests = new WeakSet<object>();
  /** The hash of the API key each request carries, once the limiter has it. */
  private readonly requestKeyHashes = new WeakMap<object, string>();

  constructor(config: ConfigService) {
    this.failureThreshold = parseInt(
      config.get('KK_APIKEY_LOCKOUT_THRESHOLD', '10'),
    );
    this.windowSeconds = parseInt(
      config.get('KK_APIKEY_LOCKOUT_WINDOW_SEC', '900'),
    );
    this.lockoutSeconds = parseInt(
      config.get('KK_APIKEY_LOCKOUT_DURATION_SEC', '900'),
    );

    this.redis = createRedis(config, {
      keyPrefix: 'apikey-sec:',
      lazyConnect: true,
    });
  }

  /** Connect up front: with lazyConnect and no offline queue, the first
   * command would otherwise fail before the connection is ready. */
  async onModuleInit() {
    try {
      await this.redis.connect();
    } catch (err) {
      this.logger.warn(
        `Redis connect failed for API key lockout (counting in memory): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  onModuleDestroy() {
    this.redis.disconnect();
  }

  /**
   * True when this IP is currently locked out of API key authentication.
   * IPv6 clients are locked out by /64 network, grouped like the rate
   * limiter does, since one client can use any address in its own.
   */
  async isLockedOut(ip: string): Promise<boolean> {
    if (!ip) return false;
    if (this.local.isBlocked(normalizeIp(ip))) return true;
    try {
      return (await this.redis.exists(`lock:${normalizeIp(ip)}`)) === 1;
    } catch {
      return false; // not locked out here either, see above
    }
  }

  /**
   * Records a failed API key validation for this IP and activates a lockout
   * once the threshold is crossed. The rate limiter and the auth guard both
   * check the key of a request; pass the request so it counts once.
   */
  async recordFailure(clientIp: string, request?: object): Promise<void> {
    if (request) {
      if (this.countedRequests.has(request)) return;
      this.countedRequests.add(request);
    }
    if (!clientIp) return;
    const ip = normalizeIp(clientIp);
    try {
      const failKey = `fail:${ip}`;
      const count = await this.redis.incr(failKey);
      if (count === 1) {
        await this.redis.expire(failKey, this.windowSeconds);
      }
      if (count >= this.failureThreshold) {
        const activated = await this.redis.set(
          `lock:${ip}`,
          '1',
          'EX',
          this.lockoutSeconds,
          'NX',
        );
        if (activated === 'OK') this.logLockout(ip, count);
      }
    } catch {
      const wasLockedOut = this.local.isBlocked(ip);
      const { totalHits, isBlocked } = this.local.increment(
        ip,
        this.windowSeconds * 1000,
        this.failureThreshold - 1,
        this.lockoutSeconds * 1000,
      );
      if (isBlocked && !wasLockedOut) this.logLockout(ip, totalHits);
    }
  }

  private logLockout(ip: string, count: number): void {
    this.logger.warn(
      `API key lockout activated for ${ip}: ${count} failed validations within ${this.windowSeconds}s (locked for ${this.lockoutSeconds}s)`,
    );
  }

  /** True when recordFailure() already counted this request. */
  failureCounted(request: object): boolean {
    return this.countedRequests.has(request);
  }

  /** Hands the hash of a request's API key from the rate limiter to the guard. */
  setKeyHash(request: object, hash: string): void {
    this.requestKeyHashes.set(request, hash);
  }

  /** The hash of this request's API key, if the rate limiter looked it up. */
  keyHash(request: object): string | undefined {
    return this.requestKeyHashes.get(request);
  }

  /**
   * Rate-limits "expired key used" owner notifications to one per key per day.
   * Returns true when the caller should send the notification.
   */
  async shouldNotifyExpiredKeyUse(keyId: string): Promise<boolean> {
    try {
      const claimed = await this.redis.set(
        `expired-notice:${keyId}`,
        '1',
        'EX',
        86_400,
        'NX',
      );
      return claimed === 'OK';
    } catch {
      return false; // fail closed for notifications: no Redis, no dedup, no spam
    }
  }
}
