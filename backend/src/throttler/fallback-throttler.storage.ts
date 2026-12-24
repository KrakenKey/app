import { Logger, OnApplicationShutdown } from '@nestjs/common';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import type { ThrottlerStorage } from '@nestjs/throttler';
import type Redis from 'ioredis';
import { isOutageError } from '../common/outage';
import { MemoryRateLimit, type RateLimitRecord } from './memory-rate-limit';

/**
 * Counts requests in Redis, shared by all API processes, and in this
 * process's memory while Redis doesn't answer. The limits stay the same, but
 * during an outage each process counts for itself, from zero.
 */
export class FallbackThrottlerStorage
  implements ThrottlerStorage, OnApplicationShutdown
{
  private readonly logger = new Logger(FallbackThrottlerStorage.name);
  private readonly shared: ThrottlerStorage;
  private readonly memory = new MemoryRateLimit();
  /** Whether Redis is up but refuses to count, and that has been logged. */
  private refused = false;

  constructor(private readonly redis: Redis) {
    this.shared = new ThrottlerStorageRedisService(redis);
  }

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<RateLimitRecord> {
    try {
      const record = await this.shared.increment(
        key,
        ttl,
        limit,
        blockDuration,
        throttlerName,
      );
      if (this.refused) {
        this.refused = false;
        this.logger.log('Counting requests in Redis again');
      }
      return record;
    } catch (err) {
      // logOutages() reports a lost connection
      if (!this.refused && !isOutageError(err)) {
        this.refused = true;
        this.logger.warn(
          `Counting requests in memory, Redis refused to: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return this.memory.increment(
        `${key}:${throttlerName}`,
        ttl,
        limit,
        blockDuration,
      );
    }
  }

  onApplicationShutdown() {
    this.redis.disconnect();
  }
}
