import { Logger } from '@nestjs/common';
import Redis from 'ioredis';
import { FallbackThrottlerStorage } from './fallback-throttler.storage';

describe('FallbackThrottlerStorage', () => {
  let storage: FallbackThrottlerStorage;
  let shared: jest.SpyInstance;
  const record = {
    totalHits: 41,
    timeToExpire: 60,
    isBlocked: false,
    timeToBlockExpire: 0,
  };
  const hit = (limit = 2) =>
    storage.increment('user-1', 60_000, limit, 60_000, 'default');

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    storage = new FallbackThrottlerStorage(new Redis({ lazyConnect: true }));
    shared = jest
      .spyOn((storage as any).shared, 'increment')
      .mockResolvedValue(record);
  });
  afterEach(() => jest.restoreAllMocks());

  it('counts in Redis while it answers', async () => {
    await expect(hit()).resolves.toBe(record);
    expect(Logger.prototype.warn).not.toHaveBeenCalled();
  });

  it('applies the same limit in memory while Redis is down', async () => {
    shared.mockRejectedValue(new Error('Connection is closed.'));
    expect((await hit()).isBlocked).toBe(false);
    expect((await hit()).isBlocked).toBe(false);
    expect((await hit()).isBlocked).toBe(true);
    // The connection logs the outage
    expect(Logger.prototype.warn).not.toHaveBeenCalled();
  });

  it('goes back to Redis when it returns', async () => {
    shared.mockRejectedValueOnce(new Error('Connection is closed.'));
    await expect(hit()).resolves.toMatchObject({ totalHits: 1 });
    await expect(hit()).resolves.toBe(record);
  });

  it('logs once that Redis refuses to count, and once that it does again', async () => {
    const readOnly = new Error("READONLY You can't write against a replica.");
    shared.mockRejectedValueOnce(readOnly).mockRejectedValueOnce(readOnly);
    await hit();
    await hit();
    expect(Logger.prototype.warn).toHaveBeenCalledTimes(1);
    await hit();
    await hit();
    expect(Logger.prototype.log).toHaveBeenCalledTimes(1);
  });
});
