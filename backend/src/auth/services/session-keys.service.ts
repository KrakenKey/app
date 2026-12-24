import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as jwt from 'jsonwebtoken';
import { JwksClient } from 'jwks-rsa';

/** How long fetched keys are used before Authentik is asked again. */
export const SESSION_KEYS_FRESH_MS = 10 * 60_000;
/** How long the last known keys are used while Authentik can't be reached. */
export const SESSION_KEYS_MAX_AGE_MS = 24 * 60 * 60_000;
/** Shortest time between two requests to Authentik. */
export const SESSION_KEYS_RETRY_MS = 10_000;
/** How long a request waits for Authentik. */
const FETCH_TIMEOUT_MS = 3_000;

/** A session can't be checked now, which says nothing about the session. */
export class SignInUnavailableError extends Error {
  constructor() {
    super('The signing keys of the sign-in service are unavailable');
    this.name = 'SignInUnavailableError';
  }
}

/** The id of the key that a session token says it is signed with. */
export function signingKeyId(token: string): string | null {
  try {
    const header = jwt.decode(token, { complete: true })?.header;
    return header?.alg === 'RS256' && header.kid ? header.kid : null;
  } catch {
    return null; // not JSON inside
  }
}

/**
 * The outage that kept a session from being checked, from the `info` that
 * passport gives a guard (one entry per strategy that didn't succeed).
 */
export function signInOutage(
  info: unknown,
): SignInUnavailableError | undefined {
  return [info].flat().find((entry) => entry instanceof SignInUnavailableError);
}

/**
 * The public keys Authentik signs session tokens with.
 *
 * Signing out every user because Authentik restarts would be wrong, so the
 * last known keys stay in use while it can't be reached. Unknown key ids can't
 * cause more than one request per SESSION_KEYS_RETRY_MS, and don't keep known
 * keys from being used.
 */
@Injectable()
export class SessionKeysService {
  private readonly logger = new Logger(SessionKeysService.name);
  private readonly client: Pick<JwksClient, 'getSigningKeys'>;
  private keys = new Map<string, string>();
  private fetchedAt = 0;
  private nextFetchAt = 0;
  private failing = false;
  private pending: Promise<void> | null = null;

  constructor(config: ConfigService) {
    const issuer = config.get<string>('KK_AUTHENTIK_ISSUER_URL') || '';
    this.client = new JwksClient({
      jwksUri: `${issuer.replace(/\/$/, '')}/jwks/`,
      cache: false,
      timeout: FETCH_TIMEOUT_MS,
    });
  }

  /**
   * The key with this id as PEM, or null when Authentik doesn't have it.
   * Throws SignInUnavailableError when that can't be found out.
   */
  async get(kid: string): Promise<string | null> {
    const known = this.keys.get(kid);
    if (known && this.age() < SESSION_KEYS_FRESH_MS) return known;

    await this.refresh();
    const key = this.keys.get(kid);
    if (key && this.age() < SESSION_KEYS_MAX_AGE_MS) return key;
    if (this.failing) throw new SignInUnavailableError();
    return null;
  }

  private age(): number {
    return Date.now() - this.fetchedAt;
  }

  /** Fetches the keys, unless that was just tried. Never rejects. */
  private async refresh(): Promise<void> {
    if (!this.pending) {
      if (Date.now() < this.nextFetchAt) return;
      this.pending = this.fetch().finally(() => {
        this.nextFetchAt = Date.now() + SESSION_KEYS_RETRY_MS;
        this.pending = null;
      });
    }
    await this.pending;
  }

  private async fetch(): Promise<void> {
    try {
      const keys = await this.client.getSigningKeys();
      this.keys = new Map(keys.map((key) => [key.kid, key.getPublicKey()]));
      this.fetchedAt = Date.now();
      if (this.failing) this.logger.log('Signing keys are available again');
      this.failing = false;
    } catch (err) {
      if (!this.failing) {
        this.logger.warn(
          `Could not fetch the signing keys, using the last known ones: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      this.failing = true;
    }
  }
}
