/** Longest signup source kept; longer values are cut. */
export const SIGNUP_SOURCE_MAX_LENGTH = 64;

/**
 * Where a new account came from, as one short label: a campaign
 * (`reddit/sc081-post`), a site (`news.ycombinator.com`) or a part of the
 * app (`cli`). Lowercase `[a-z0-9._/-]`; anything else becomes `-`.
 *
 * It comes from a link anyone can edit, so it is a hint and never trusted.
 * Returns null when nothing usable is left.
 */
export function normalizeSignupSource(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const label = value
    .slice(0, 256)
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, '-')
    .slice(0, SIGNUP_SOURCE_MAX_LENGTH)
    .replace(/^[-./_]+|[-./_]+$/g, '');
  return label || null;
}
