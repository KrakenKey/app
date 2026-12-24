import type { OrgChangeImpact } from '@krakenkey/shared';
import { plural } from '../utils/apiKeyAccess';

const NAMED_DOMAINS = 5;

/** "2 domains (a.example, b.example) and 1 certificate", or null for none. */
function summary({ domains, certificates }: OrgChangeImpact): string | null {
  const parts: string[] = [];
  if (domains.length > 0) {
    const named = domains.slice(0, NAMED_DOMAINS).join(', ');
    const more = domains.length - NAMED_DOMAINS;
    parts.push(
      `${plural(domains.length, 'domain')} (${named}${more > 0 ? ` and ${more} more` : ''})`,
    );
  }
  if (certificates > 0) parts.push(plural(certificates, 'certificate'));
  return parts.length > 0 ? parts.join(' and ') : null;
}

/**
 * What a member leaving, or deleting the organization, does to domains and
 * certificates. `impact` is null when it couldn't be loaded; then only the
 * general rule is shown.
 */
export function OrgChangeImpactNote({
  impact,
  who,
}: {
  impact: OrgChangeImpact | null;
  /** The member's name, or "you" when the user is the one leaving. */
  who: string;
}) {
  const you = who === 'you';
  if (!impact) {
    return (
      <p className="mt-3">
        {you ? 'Your' : 'Their'} domains and certificates leave the organization
        too, and the domains have to be verified again.
      </p>
    );
  }
  const what = summary(impact);
  if (impact.change === 'organization_deleted') {
    return what ? <p>Moving to your account: {what}.</p> : null;
  }
  if (!what) return null;
  return (
    <>
      <p className="mt-3">
        Leaving with {who}: {what}.
      </p>
      {impact.domains.length > 0 && (
        <p className="mt-3">
          {you ? 'You have' : `${who} has`} to verify the domains again with a
          new TXT record. Until then, certificates for them can&apos;t be
          requested or renewed. If the organization still needs a domain, add it
          to another member&apos;s account and verify it there first.
        </p>
      )}
    </>
  );
}
