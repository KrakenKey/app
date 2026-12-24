/**
 * Maps a user API key (`kk_...`) to the ID of the user who owns it, so the
 * throttler can track API key requests by user and apply the account's tier.
 *
 * Returns null for anything that would not authenticate (unknown, revoked or
 * expired keys, keys used from outside their IP allowlist). Implementations
 * must never log or persist the raw key. `request` identifies the HTTP
 * request, so a failed key is counted once however often it is looked up.
 */
export interface ApiKeyUserResolver {
  resolve(rawKey: string, ip: string, request?: object): Promise<string | null>;
  /**
   * The connector a short-lived key was issued to, or null for any other
   * key (or one that wouldn't authenticate). Same rules as resolve().
   */
  resolveConnector?(
    rawKey: string,
    ip: string,
    request?: object,
  ): Promise<string | null>;
}

export const API_KEY_USER_RESOLVER = Symbol('API_KEY_USER_RESOLVER');
