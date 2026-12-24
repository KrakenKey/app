import { MemoryRateLimit } from './memory-rate-limit';

describe('MemoryRateLimit', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('blocks past the limit and starts over when the block ends', () => {
    const memory = new MemoryRateLimit();
    const hit = () => memory.increment('k', 60_000, 2, 60_000);

    expect(hit()).toEqual({
      totalHits: 1,
      timeToExpire: 60,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
    jest.advanceTimersByTime(30_000);
    expect(hit()).toMatchObject({ isBlocked: false, timeToExpire: 30 });
    expect(hit()).toMatchObject({ isBlocked: true, timeToBlockExpire: 60 });
    expect(memory.isBlocked('k')).toBe(true);

    // The window has ended, the block has not
    jest.advanceTimersByTime(45_000);
    expect(hit()).toMatchObject({ isBlocked: true, timeToBlockExpire: 15 });

    jest.advanceTimersByTime(15_000);
    expect(memory.isBlocked('k')).toBe(false);
    expect(hit()).toMatchObject({ isBlocked: false, totalHits: 1 });
  });

  it('counts each key for itself, in a window from its first hit', () => {
    const memory = new MemoryRateLimit();
    memory.increment('a', 1_000, 1, 1_000);
    expect(memory.increment('b', 1_000, 1, 1_000).totalHits).toBe(1);
    jest.advanceTimersByTime(1_000);
    expect(memory.increment('a', 1_000, 1, 1_000).totalHits).toBe(1);
  });

  it('forgets the oldest window past its number of keys', () => {
    const memory = new MemoryRateLimit(2);
    const hit = (key: string) => memory.increment(key, 60_000, 9, 60_000);
    hit('a');
    hit('b');
    hit('c');
    expect((memory as any).entries.size).toBe(2);
    expect(hit('b').totalHits).toBe(2);
    expect(hit('a').totalHits).toBe(1);
  });
});
