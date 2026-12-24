import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  HealthIndicatorResult,
  HealthIndicatorService,
} from '@nestjs/terminus';
import type Redis from 'ioredis';
import { createRedis } from '../common/redis/redis-client';

@Injectable()
export class RedisHealthIndicator implements OnApplicationShutdown {
  /** Kept open, so that the check fails at once while Redis is down. */
  private readonly redis: Redis;

  constructor(
    config: ConfigService,
    private readonly healthIndicatorService: HealthIndicatorService,
  ) {
    this.redis = createRedis(config);
  }

  async isHealthy(key: string): Promise<HealthIndicatorResult> {
    const indicator = this.healthIndicatorService.check(key);
    try {
      await this.redis.ping();
      return indicator.up();
    } catch {
      // The reason can hold an internal address; it is in the log
      return indicator.down({ message: 'Redis is unavailable' });
    }
  }

  onApplicationShutdown() {
    this.redis.disconnect();
  }
}
