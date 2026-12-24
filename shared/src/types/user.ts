export type OrgRole = 'owner' | 'admin' | 'member' | 'viewer';

/**
 * A pending invitation to join an organization. Joining takes the invited
 * user's acceptance, from the link in the invitation email: an invitation
 * alone gives the organization nothing.
 */
export interface OrgInvitation {
  id: string;
  organizationId: string;
  organizationName: string;
  role: Exclude<OrgRole, 'owner'>;
  /** The invited user. */
  email: string;
  username: string;
  /** Who sent it; null once that user has been deleted. */
  invitedBy: { username: string; email: string } | null;
  createdAt: string;
  expiresAt: string;
}

/**
 * GET /organizations/invitations: one of the signed-in user's own pending
 * invitations. Who sent it, and for which organization, is shown from the
 * link in the invitation email.
 */
export interface PendingInvitation {
  id: string;
  expiresAt: string;
}

/**
 * POST /organizations/:id/members: `invited` for a new invitation (or a
 * refreshed one), `role_updated` when the user was already a member and
 * only their role changed.
 */
export interface InviteMemberResponse {
  status: 'invited' | 'role_updated';
  invitation?: OrgInvitation;
}

/** The changes GET /organizations/:id/change-impact can describe. */
export const ORG_CHANGES = [
  'member_leaves',
  'member_becomes_viewer',
  'organization_deleted',
] as const;

export type OrgChange = (typeof ORG_CHANGES)[number];

/**
 * GET /organizations/:id/change-impact: what a change would do to domains
 * and certificates, to show before it is confirmed.
 */
export interface OrgChangeImpact {
  change: OrgChange;
  /**
   * `member_leaves`: the hostnames that go with the member and have to be
   * verified again. `organization_deleted`: the hostnames of other members
   * that move to the owner. `member_becomes_viewer`: none.
   */
  domains: string[];
  /** Certificates (not failed or revoked) that go along with them. */
  certificates: number;
  /** Connector-managed certificates that a connector will stop renewing. */
  connectorCertificates: {
    certificateId: number;
    name: string;
    connectorName: string;
  }[];
}

export interface User {
  id: string;
  username: string;
  email: string;
  groups: string[];
  displayName?: string | null;
  notificationPreferences?: NotificationPreferences;
  plan?: string;
  createdAt?: string;
  role?: OrgRole | null;
  organizationId?: string | null;
}

export interface UserProfile extends User {
  createdAt: string;
  plan?: string;
  autoRenewalConfirmedAt?: string | null;
  firstDomainAddedAt?: string | null;
  firstCertIssuedAt?: string | null;
  /**
   * Usage counted the way the plan limits count it: across the
   * organization's members for an org member. The newer counts are missing
   * on responses from older API versions.
   */
  resourceCounts: {
    domains: number;
    certificates: number;
    apiKeys: number;
    /** Active (not revoked) connectors. */
    connectors?: number;
    /** Alert channels (Slack, Teams, webhook). */
    alertChannels?: number;
    /** GitHub Actions OIDC trust policies. */
    githubOidcTrusts?: number;
    /** Organization members, owner included; 0 outside an organization. */
    orgMembers?: number;
  };
}

export const NotificationType = {
  CERT_ISSUED: 'cert_issued',
  CERT_RENEWED: 'cert_renewed',
  CERT_FAILED: 'cert_failed',
  CERT_EXPIRY_WARNING: 'cert_expiry_warning',
  CERT_REVOKED: 'cert_revoked',
  DOMAIN_VERIFICATION_FAILED: 'domain_verification_failed',
  PLAN_LIMIT_REACHED: 'plan_limit_reached',
  AUTO_RENEWAL_PAUSED: 'auto_renewal_paused',
  WELCOME: 'welcome',
  ACTIVATION_REMINDER: 'activation_reminder',
  DEPLOY_FAILED: 'deploy_failed',
  CONNECTOR_STALE: 'connector_stale',
} as const;

export type NotificationType =
  (typeof NotificationType)[keyof typeof NotificationType];

export type NotificationPreferences = Partial<
  Record<NotificationType, boolean>
>;

export interface UpdateProfileRequest {
  displayName?: string;
  notificationPreferences?: NotificationPreferences;
}
