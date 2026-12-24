jest.mock('ioredis');

import { ConfigService } from '@nestjs/config';
import { HealthIndicatorService } from '@nestjs/terminus';
import Redis from 'ioredis';
import { RedisHealthIndicator } from './redis.health';

const MockRedis = Redis as jest.MockedClass<typeof Redis>;

describe('RedisHealthIndicator', () => {
  let indicator: RedisHealthIndicator;
  const ping = jest.fn();
  const disconnect = jest.fn();

  beforeEach(() => {
    MockRedis.mockClear();
    ping.mockReset().mockResolvedValue('PONG');
    MockRedis.mockImplementation(
      () => ({ ping, disconnect, on: jest.fn() }) as unknown as Redis,
    );
    indicator = new RedisHealthIndicator(
      new ConfigService({}),
      new HealthIndicatorService(),
    );
  });

  it('returns up when Redis responds to ping', async () => {
    const result = await indicator.isHealthy('redis');
    expect(result['redis'].status).toBe('up');
  });

  it('returns down, without the internal address, when ping fails', async () => {
    ping.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.5:6379'));

    expect(await indicator.isHealthy('redis')).toEqual({
      redis: { status: 'down', message: 'Redis is unavailable' },
    });
  });

  it('keeps one connection that fails at once while Redis is down', async () => {
    await indicator.isHealthy('redis');
    await indicator.isHealthy('redis');

    expect(MockRedis).toHaveBeenCalledTimes(1);
    expect(MockRedis).toHaveBeenCalledWith(
      expect.objectContaining({
        enableOfflineQueue: false,
        maxRetriesPerRequest: 0,
      }),
    );
  });

  it('closes the connection on shutdown', () => {
    indicator.onApplicationShutdown();
    expect(disconnect).toHaveBeenCalled();
  });
});
