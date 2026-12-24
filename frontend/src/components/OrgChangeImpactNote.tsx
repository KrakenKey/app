import type { OrgChangeImpact } from '@krakenkey/shared';
import { plural } from '../utils/apiKeyAccess';

const NAMED = 5;

/** "2 domains (a.example, b.example) and 1 certificate", or null for none. */
function summary({ domains, certificates }: OrgChangeImpact): string | null {
  const parts: string[] = [];
  if (domains.length > 0) {
    const named = domains.slice(0, NAMED).join(', ');
    const more = domains.length - NAMED;
    parts.push(
      `${plural(domains.length, 'domain')} (${named}${more > 0 ? ` and ${more} more` : ''})`,
    );
  }
  if (certificates > 0) parts.push(plural(certificates, 'certificate'));
  return parts.length > 0 ? parts.join(' and ') : null;
}

/** The connector-managed certificates that stop renewing, if any. */
function ConnectorNote({ impact }: { impact: OrgChangeImpact }) {
  const lost = impact.connectorCertificates ?? [];
  if (lost.length === 0) return null;
  const shown = lost
    .slice(0, NAMED)
    .map((c) => `${c.name} (${c.connectorName})`)
    .join(', ');
  const more = lost.length - NAMED;
  return (
    <p className="mt-3">
      No longer renewed by a connector: {shown}
      {more > 0 ? ` and ${more} more` : ''}. Set up another connector for them
      before they expire.
    </p>
  );
}

/**
 * What a member leaving or becoming a viewer, or deleting the organization, does to domains and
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
    return (
      <>
        {what && <p>Moving to your account: {what}.</p>}
        <ConnectorNote impact={impact} />
      </>
    );
  }
  if (impact.change === 'member_becomes_viewer') {
    return <ConnectorNote impact={impact} />;
  }
  return (
    <>
      {what && (
        <p className="mt-3">
          Leaving with {who}: {what}.
        </p>
      )}
      {impact.domains.length > 0 && (
        <p className="mt-3">
          {you ? 'You have' : `${who} has`} to verify the domains again with a
          new TXT record. Until then, certificates for them can&apos;t be
          requested or renewed. If the organization still needs a domain, add it
          to another member&apos;s account and verify it there first.
        </p>
      )}
      <ConnectorNote impact={impact} />
    </>
  );
}
