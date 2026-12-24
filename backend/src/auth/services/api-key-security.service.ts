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
import Redis from 'ioredis';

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
 * All Redis errors fail open: brute-force protection degrades to the global
 * IP throttler rather than blocking legitimate authentication.
 */
@Injectable()
export class ApiKeySecurityService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ApiKeySecurityService.name);
  private readonly redis: Redis;
  private readonly failureThreshold: number;
  private readonly windowSeconds: number;
  private readonly lockoutSeconds: number;
  private redisWarned = false;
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

    this.redis = new Redis({
      host: config.get<string>('KK_BULLMQ_HOST', 'localhost'),
      port: parseInt(config.get('KK_BULLMQ_PORT', '6379')),
      password: config.get<string>('KK_BULLMQ_PASSWORD', '') || undefined,
      keyPrefix: 'apikey-sec:',
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    // Without a listener ioredis turns connection errors into uncaught
    // exceptions. Log the first one; individual commands fail open below.
    this.redis.on('error', (err) => {
      if (!this.redisWarned) {
        this.redisWarned = true;
        this.logger.warn(
          `Redis unavailable for API key lockout (failing open): ${err.message}`,
        );
      }
    });
  }

  /** Connect up front: with lazyConnect and no offline queue, the first
   * command would otherwise fail (open) before the connection is ready. */
  async onModuleInit() {
    try {
      await this.redis.connect();
    } catch (err) {
      this.logger.warn(
        `Redis connect failed for API key lockout (failing open): ${err instanceof Error ? err.message : String(err)}`,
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
    try {
      return (await this.redis.exists(`lock:${normalizeIp(ip)}`)) === 1;
    } catch {
      return false; // fail open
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
        if (activated === 'OK') {
          this.logger.warn(
            `API key lockout activated for ${ip}: ${count} failed validations within ${this.windowSeconds}s (locked for ${this.lockoutSeconds}s)`,
          );
        }
      }
    } catch {
      // fail open — the error listener above already logged connectivity loss
    }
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
