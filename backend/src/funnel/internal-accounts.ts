/**
 * Internal accounts (the team's own, test accounts) are left out of funnel
 * counts and ops notifications. KK_INTERNAL_USER_EMAILS lists them,
 * comma-separated: full addresses (`luke@example.com`) and whole domains
 * (`@krakenkey.io`). Matching ignores case and surrounding spaces.
 */
export interface InternalAccountMatcher {
  emails: string[];
  domains: string[];
}

export function parseInternalAccounts(
  value: string | undefined,
): InternalAccountMatcher {
  const emails: string[] = [];
  const domains: string[] = [];
  for (const raw of (value ?? '').split(',')) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry.startsWith('@')) {
      if (entry.length > 1) domains.push(entry.slice(1));
    } else if (entry.includes('@')) {
      emails.push(entry);
    }
  }
  return { emails, domains };
}

export function isInternalEmail(
  matcher: InternalAccountMatcher,
  email: string | null | undefined,
): boolean {
  if (!email) return false;
  const normalized = email.trim().toLowerCase();
  if (matcher.emails.includes(normalized)) return true;
  const at = normalized.lastIndexOf('@');
  return at >= 0 && matcher.domains.includes(normalized.slice(at + 1));
}
