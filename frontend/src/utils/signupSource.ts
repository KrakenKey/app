import { normalizeSignupSource } from '@krakenkey/shared';

/** Pages that people reach from somewhere specific, without a campaign link. */
const PAGE_SOURCES: [prefix: string, source: string][] = [
  ['/device', 'cli'],
  ['/marketplace', 'microsoft-marketplace'],
  ['/aws-marketplace', 'aws-marketplace'],
  ['/invitation', 'invitation'],
  ['/r/', 'shared-report'],
];

/** `app.example.com` and `auth.example.com` are the same site. */
function sameSite(a: string, b: string): boolean {
  const site = (host: string) => host.split('.').slice(-2).join('.');
  return site(a) === site(b);
}

/**
 * Where this visit came from, or null: a `ref` from our own website, a
 * campaign link (`utm_source`, with `utm_campaign` if set), the page it
 * started on, or the hostname of the site that linked here. Never the full
 * referring address.
 */
export function detectSignupSource(
  href: string,
  referrer: string,
): string | null {
  const url = new URL(href);

  const ref = normalizeSignupSource(url.searchParams.get('ref'));
  if (ref) return ref;

  const utmSource = normalizeSignupSource(url.searchParams.get('utm_source'));
  if (utmSource) {
    const campaign = normalizeSignupSource(
      url.searchParams.get('utm_campaign'),
    );
    return normalizeSignupSource(
      campaign ? `${utmSource}/${campaign}` : utmSource,
    );
  }

  const page = PAGE_SOURCES.find(([prefix]) => url.pathname.startsWith(prefix));
  if (page) return page[1];

  // Back from signing in: the referrer is the identity provider
  if (url.pathname.startsWith('/auth/')) return null;

  try {
    const { protocol, hostname } = new URL(referrer);
    if (!protocol.startsWith('http') || sameSite(hostname, url.hostname)) {
      return null;
    }
    return normalizeSignupSource(hostname.replace(/^www\./, ''));
  } catch {
    return null; // no referrer
  }
}

// Read once, when the app loads: navigating inside the app changes the
// address. Kept in memory only; nothing is stored in the browser.
const signupSource = detectSignupSource(
  window.location.href,
  document.referrer,
);

/** Adds the visit's source to a sign-in or sign-up URL, if there is one. */
export function withSignupSource(
  url: string,
  source: string | null = signupSource,
): string {
  if (!source) return url;
  return `${url}${url.includes('?') ? '&' : '?'}ref=${encodeURIComponent(source)}`;
}
