import type { ThrottlerStorage } from '@nestjs/throttler';

/** The record a ThrottlerStorage returns; times are in seconds. */
export type RateLimitRecord = Awaited<
  ReturnType<ThrottlerStorage['increment']>
>;

/** Most keys counted at once: about 10 MB. */
export const MEMORY_RATE_LIMIT_MAX_KEYS = 50_000;

interface Entry {
  hits: number;
  expiresAt: number;
  /** 0 while not blocked. */
  blockedUntil: number;
}

/**
 * Counts attempts in this process, for when Redis can't. Works like the
 * Redis storage's script: a fixed window from the first hit, then a block of
 * `blockMs` once the limit is passed.
 *
 * Memory is bounded: past `maxKeys`, the key whose window started first is
 * forgotten.
 */
export class MemoryRateLimit {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly maxKeys = MEMORY_RATE_LIMIT_MAX_KEYS) {}

  /** All times in milliseconds, as in ThrottlerStorage.increment. */
  increment(
    key: string,
    ttl: number,
    limit: number,
    blockMs: number,
  ): RateLimitRecord {
    const now = Date.now();
    let entry = this.entries.get(key);
    if (!entry || (entry.blockedUntil || entry.expiresAt) <= now) {
      // Deleted first, so the map stays in the order the windows started
      this.entries.delete(key);
      entry = { hits: 0, expiresAt: now + ttl, blockedUntil: 0 };
      this.entries.set(key, entry);
      if (this.entries.size > this.maxKeys) {
        this.entries.delete(this.entries.keys().next().value!);
      }
    }
    entry.hits++;
    if (entry.hits > limit && !entry.blockedUntil) {
      entry.blockedUntil = now + blockMs;
    }
    return {
      totalHits: entry.hits,
      timeToExpire: seconds(entry.expiresAt - now),
      isBlocked: entry.blockedUntil > 0,
      timeToBlockExpire: seconds(entry.blockedUntil - now),
    };
  }

  isBlocked(key: string): boolean {
    return (this.entries.get(key)?.blockedUntil ?? 0) > Date.now();
  }
}

const seconds = (ms: number) => Math.max(0, Math.ceil(ms / 1000));
