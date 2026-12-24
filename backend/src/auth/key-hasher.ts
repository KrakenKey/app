import { ServiceUnavailableException } from '@nestjs/common';
import { createHmac, randomBytes, scrypt } from 'crypto';

/** Hashes that may wait for their turn. More are refused with 503. */
export const KEY_HASH_MAX_WAITING = 100;

/** Keys known to exist whose hash is kept, so using them costs no scrypt. */
export const KEY_HASH_KNOWN_ENTRIES = 10_000;

/**
 * Hashes of any other key, kept briefly. Large enough that the rate limiter
 * and the auth guard share one hash for the same request.
 */
export const KEY_HASH_RECENT_ENTRIES = 500;

interface HashOptions {
  /**
   * Called when the hash had to wait, right before it runs. Throwing gives
   * the turn to the next one.
   */
  beforeHash?: () => Promise<void>;
  /**
   * For keys the API itself is creating: goes before presented keys and is
   * never refused for a full queue.
   */
  own?: boolean;
}

/**
 * Hashes API keys with scrypt, off the event loop and one at a time, so that
 * checking keys can take up at most one CPU core however many arrive.
 *
 * Hashes of keys that exist are cached, so callers with a key in use don't
 * wait behind unknown ones. The caches are keyed by an HMAC of the key under
 * a random secret made at startup, never by the key, and hold the same hash
 * as the database. Whether a key is valid is still read from the database.
 */
export class KeyHasher {
  private readonly cacheSecret = randomBytes(32);
  private readonly known = new Map<string, string>();
  private readonly recent = new Map<string, string>();
  private readonly ownQueue: (() => void)[] = [];
  private readonly queue: (() => void)[] = [];
  private busy = false;

  constructor(private readonly salt: () => string) {}

  async hash(raw: string, options: HashOptions = {}): Promise<string> {
    const salt = this.salt();
    const id = this.cacheId(raw);
    const cached = this.cached(id);
    if (cached) return cached;

    const waited = await this.takeTurn(options.own ?? false);
    try {
      if (waited) {
        // The same key may have been hashed in the meantime
        const done = this.cached(id);
        if (done) return done;
        await options.beforeHash?.();
      }
      const hash = await scryptHex(raw, salt);
      put(this.recent, id, hash, KEY_HASH_RECENT_ENTRIES);
      return hash;
    } finally {
      this.endTurn();
    }
  }

  /** Keeps the hash of a key that was just found in, or added to, the database. */
  remember(raw: string, hash: string): void {
    put(this.known, this.cacheId(raw), hash, KEY_HASH_KNOWN_ENTRIES);
  }

  private cacheId(raw: string): string {
    return createHmac('sha256', this.cacheSecret).update(raw).digest('hex');
  }

  private cached(id: string): string | undefined {
    const hash = this.known.get(id);
    if (hash) {
      put(this.known, id, hash, KEY_HASH_KNOWN_ENTRIES); // most recently used
      return hash;
    }
    return this.recent.get(id);
  }

  /** Resolves when it's this caller's turn: true if it had to wait for it. */
  private async takeTurn(own: boolean): Promise<boolean> {
    if (!this.busy) {
      this.busy = true;
      return false;
    }
    if (!own && this.queue.length >= KEY_HASH_MAX_WAITING) {
      throw new ServiceUnavailableException(
        'Too many API keys are being checked. Try again in a few seconds.',
      );
    }
    await new Promise<void>((resolve) =>
      (own ? this.ownQueue : this.queue).push(resolve),
    );
    return true;
  }

  private endTurn(): void {
    const next = this.ownQueue.shift() ?? this.queue.shift();
    if (next) next();
    else this.busy = false;
  }
}

function scryptHex(raw: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) =>
    scrypt(raw, salt, 64, (err, key) =>
      err ? reject(err) : resolve(key.toString('hex')),
    ),
  );
}

/** Adds an entry as the newest and drops the oldest ones over the limit. */
function put(
  map: Map<string, string>,
  id: string,
  hash: string,
  max: number,
): void {
  map.delete(id);
  map.set(id, hash);
  for (const oldest of map.keys()) {
    if (map.size <= max) break;
    map.delete(oldest);
  }
}
