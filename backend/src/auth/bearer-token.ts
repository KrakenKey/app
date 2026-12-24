/**
 * The token in an `Authorization: Bearer <token>` header, or null.
 *
 * The rate limiter and every auth strategy read the header with this, so a
 * request can't authenticate as one caller and be counted as another. The
 * scheme is case-insensitive (RFC 9110) and nothing may follow the token.
 */
export function bearerToken(header: string | undefined): string | null {
  return /^Bearer +(\S+)$/i.exec(header ?? '')?.[1] ?? null;
}

/** A user API key (`kk_`), which includes short-lived and connector keys. */
export function isUserApiKey(token: string | null): token is string {
  return token !== null && token.startsWith('kk_') && !isServiceKey(token);
}

/** A service key of the hosted probe infrastructure (`kk_svc_`). */
export function isServiceKey(token: string | null): token is string {
  return token !== null && token.startsWith('kk_svc_');
}
