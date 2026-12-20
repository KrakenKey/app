/**
 * Maps a dashboard session JWT to the ID of the user it was issued to, so the
 * throttler can track signed-in requests by user and apply the account's tier.
 *
 * Returns null for any token that would not authenticate: bad signature,
 * wrong issuer, expired, or a key that can't be fetched. The rate limiter
 * runs before the auth guard, so it must never trust a claim it hasn't
 * verified: a forged `sub` would land the request in someone else's bucket.
 */
export interface SessionUserResolver {
  resolve(token: string): Promise<string | null>;
}

export const SESSION_USER_RESOLVER = Symbol('SESSION_USER_RESOLVER');
