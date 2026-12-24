import { ServiceUnavailableException } from '@nestjs/common';
import { scrypt } from 'crypto';

/** Hashes that may wait for their turn. More are refused with 503. */
export const KEY_HASH_MAX_WAITING = 100;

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
 * It keeps nothing: ApiKeyUserResolverService holds on to the hashes of keys
 * in use, so those don't wait here behind unknown ones.
 */
export class KeyHasher {
  private readonly ownQueue: (() => void)[] = [];
  private readonly queue: (() => void)[] = [];
  private busy = false;

  constructor(private readonly salt: () => string) {}

  async hash(raw: string, options: HashOptions = {}): Promise<string> {
    const salt = this.salt();
    const waited = await this.takeTurn(options.own ?? false);
    try {
      if (waited) await options.beforeHash?.();
      return await scryptHex(raw, salt);
    } finally {
      this.endTurn();
    }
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
