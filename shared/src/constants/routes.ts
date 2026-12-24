export const API_ROUTES = {
  AUTH: {
    LOGIN: '/auth/login',
    REGISTER: '/auth/register',
    CONNECT: '/auth/connect',
    PROFILE: '/auth/profile',
    CALLBACK: '/auth/callback',
    LOGOUT_URL: '/auth/logout-url',
    CONFIRM_AUTO_RENEWAL: '/auth/confirm-auto-renewal',
    GITHUB_OIDC: '/auth/github-oidc',
    GITHUB_OIDC_TRUSTS: '/auth/github-oidc/trusts',
    GITHUB_OIDC_TRUST_BY_ID: (id: string) => `/auth/github-oidc/trusts/${id}`,
  },
  USERS: {
    BASE: '/users',
    BY_ID: (id: string) => `/users/${id}`,
  },
  DOMAINS: {
    BASE: '/domains',
    BY_ID: (id: string) => `/domains/${id}`,
    VERIFY: (id: string) => `/domains/${id}/verify`,
    DELETE: (id: string) => `/domains/${id}`,
  },
  TLS_CERTS: {
    BASE: '/certs/tls',
    BY_ID: (id: string) => `/certs/tls/${id}`,
    RENEW: (id: string) => `/certs/tls/${id}/renew`,
    RETRY: (id: string) => `/certs/tls/${id}/retry`,
    REVOKE: (id: string) => `/certs/tls/${id}/revoke`,
    DELETE: (id: string) => `/certs/tls/${id}`,
    DETAILS: (id: string) => `/certs/tls/${id}/details`,
  },
  API_KEYS: {
    BASE: '/auth/api-keys',
    BY_ID: (id: string) => `/auth/api-keys/${id}`,
  },
  DEVICE_AUTH: {
    CODE: '/auth/device/code',
    TOKEN: '/auth/device/token',
    REQUEST: (userCode: string) =>
      `/auth/device/${encodeURIComponent(userCode)}`,
    APPROVE: '/auth/device/approve',
    DENY: '/auth/device/deny',
  },
  ENDPOINTS: {
    BASE: '/endpoints',
    BY_ID: (id: string) => `/endpoints/${id}`,
    REGIONS: (id: string) => `/endpoints/${id}/regions`,
    REGION: (id: string, region: string) =>
      `/endpoints/${id}/regions/${region}`,
    RESULTS: (id: string) => `/endpoints/${id}/results`,
    PROBES_MINE: '/endpoints/probes/mine',
    PROBES: (id: string) => `/endpoints/${id}/probes`,
    PROBE: (id: string, probeId: string) =>
      `/endpoints/${id}/probes/${probeId}`,
    SCAN: (id: string) => `/endpoints/${id}/scan`,
    EXPORT_RESULTS: (id: string) => `/endpoints/${id}/results/export`,
    ALL_LATEST_RESULTS: '/endpoints/results/latest',
    LATEST_RESULTS: (id: string) => `/endpoints/${id}/results/latest`,
  },
  BILLING: {
    CHECKOUT: '/billing/checkout',
    PLANS: '/billing/plans',
    SUBSCRIPTION: '/billing/subscription',
    PORTAL: '/billing/portal',
    WEBHOOK: '/billing/webhook',
    UPGRADE_PREVIEW: '/billing/upgrade/preview',
    UPGRADE: '/billing/upgrade',
    MARKETPLACE_STATUS: '/billing/marketplace/status',
    MARKETPLACE_RESOLVE: '/billing/marketplace/resolve',
    MARKETPLACE_ACTIVATE: '/billing/marketplace/activate',
    MARKETPLACE_WEBHOOK: '/billing/marketplace/webhook',
    AWS_MARKETPLACE_STATUS: '/billing/aws-marketplace/status',
    AWS_MARKETPLACE_REGISTER: '/billing/aws-marketplace/register',
    AWS_MARKETPLACE_RESOLVE: '/billing/aws-marketplace/resolve',
    AWS_MARKETPLACE_LINK: '/billing/aws-marketplace/link',
    AWS_MARKETPLACE_PENDING: '/billing/aws-marketplace/pending',
  },
  ORGANIZATIONS: {
    BASE: '/organizations',
    BY_ID: (id: string) => `/organizations/${id}`,
    MEMBERS: (id: string) => `/organizations/${id}/members`,
    MEMBER: (id: string, userId: string) =>
      `/organizations/${id}/members/${userId}`,
    TRANSFER_OWNERSHIP: (id: string) =>
      `/organizations/${id}/transfer-ownership`,
    /** What a member leaving, or deleting the organization, would change. */
    CHANGE_IMPACT: (id: string) => `/organizations/${id}/change-impact`,
    /** Pending invitations for an organization (owner/admin). */
    INVITATIONS: (id: string) => `/organizations/${id}/invitations`,
    INVITATION: (id: string, invitationId: string) =>
      `/organizations/${id}/invitations/${invitationId}`,
    /** The signed-in user's own pending invitations. */
    MY_INVITATIONS: '/organizations/invitations',
    /** Takes the token from the invitation email in the body. */
    VIEW_INVITATION: '/organizations/invitations/view',
    /** Takes the token from the invitation email in the body. */
    ACCEPT_INVITATION: '/organizations/invitations/accept',
    DECLINE_INVITATION: (invitationId: string) =>
      `/organizations/invitations/${invitationId}/decline`,
  },
  NOTIFICATION_CHANNELS: {
    BASE: '/notifications/channels',
    BY_ID: (id: string) => `/notifications/channels/${id}`,
    TEST: (id: string) => `/notifications/channels/${id}/test`,
    ROTATE_SECRET: (id: string) =>
      `/notifications/channels/${id}/rotate-secret`,
  },
  PUBLIC_SCAN: {
    SCAN: '/public-scan',
  },
  CONNECTORS: {
    BASE: '/connectors',
    BY_ID: (id: string) => `/connectors/${id}`,
    ENROLLMENT_TOKEN: (id: string) => `/connectors/${id}/enrollment-token`,
    DEPLOYMENTS: '/connectors/deployments',
    DEPLOYMENTS_FOR_CERT: (certificateId: number) =>
      `/connectors/deployments?certificateId=${certificateId}`,
    ENROLL: '/connectors/enroll',
    TOKEN: '/connectors/token',
    ROTATE: '/connectors/rotate',
    REPORT: '/connectors/report',
    CONFIG: '/connectors/config',
  },
  REPORTS: {
    BASE: '/reports',
    BY_ID: (id: string) => `/reports/${id}`,
    SHARE: (id: string) => `/reports/${id}/share`,
    EXPORT: (id: string) => `/reports/${id}/export`,
    PUBLIC: (token: string) => `/public/reports/${encodeURIComponent(token)}`,
    PUBLIC_EXPORT: (token: string) =>
      `/public/reports/${encodeURIComponent(token)}/export`,
  },
} as const;
