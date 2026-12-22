import type { ParsedCsr, TlsCert } from '@krakenkey/shared';

/* ── Billing ────────────────────────────────────────────────────────────── */

export const freeSub = {
  id: 'sub_free',
  plan: 'free',
  status: 'active',
  currentPeriodEnd: null,
  cancelAtPeriodEnd: false,
  organizationId: null,
  createdAt: '2025-01-01T00:00:00.000Z',
};

export const proSub = {
  ...freeSub,
  id: 'sub_pro',
  plan: 'pro',
  currentPeriodEnd: '2026-04-20T00:00:00.000Z',
};

export const businessSub = {
  ...freeSub,
  id: 'sub_business',
  plan: 'business',
  currentPeriodEnd: '2026-04-20T00:00:00.000Z',
};

export const cancelingSub = {
  ...proSub,
  cancelAtPeriodEnd: true,
};

export const upgradePreview = {
  immediateAmountCents: 4200,
  currency: 'usd',
  targetPlan: 'business' as const,
  currentPeriodEnd: '2026-04-20T00:00:00.000Z',
};

/* ── Organizations ─────────────────────────────────────────────────────── */

export const mockOrg = {
  id: 'org_001',
  name: 'Acme Corp',
  ownerId: 'usr_test_001',
  plan: 'business',
  createdAt: '2025-06-01T00:00:00.000Z',
  members: [
    {
      id: 'usr_test_001',
      username: 'testuser',
      email: 'test@example.com',
      displayName: 'Test User',
      role: 'owner' as const,
    },
    {
      id: 'usr_member_002',
      username: 'janedoe',
      email: 'jane@example.com',
      displayName: 'Jane Doe',
      role: 'admin' as const,
    },
    {
      id: 'usr_member_003',
      username: 'bobsmith',
      email: 'bob@example.com',
      displayName: 'Bob Smith',
      role: 'member' as const,
    },
  ],
};

/* ── Domains ───────────────────────────────────────────────────────────── */

export const mockDomains = [
  {
    id: 'dom_001',
    hostname: 'example.com',
    isVerified: true,
    verificationCode: 'kk-verify-abc123',
    userId: 'usr_test_001',
    createdAt: '2025-02-01T00:00:00.000Z',
    verifiedAt: '2025-02-02T00:00:00.000Z',
  },
  {
    id: 'dom_002',
    hostname: 'staging.example.com',
    isVerified: false,
    verificationCode: 'kk-verify-def456',
    userId: 'usr_test_001',
    createdAt: '2025-03-01T00:00:00.000Z',
    verifiedAt: null,
  },
];

/* ── Certificates ──────────────────────────────────────────────────────── */

const csr = (commonName: string): ParsedCsr => ({
  subject: [{ name: 'commonName', shortName: 'CN', value: commonName }],
  attributes: [],
  publicKey: { keyType: 'ECDSA', bitLength: 384 },
  extensions: [],
});

/** What GET /certs/tls returns: an issued and a failed certificate. */
export const mockCertificates = [
  {
    id: 1,
    rawCsr: null,
    parsedCsr: csr('shop.example.com'),
    requestedNames: null,
    crtPem: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
    chainPem: null,
    status: 'issued',
    expiresAt: new Date(Date.now() + 80.5 * 86_400_000).toISOString(),
    lastRenewedAt: null,
    autoRenew: true,
    renewalCount: 0,
    lastRenewalAttemptAt: null,
    revocationReason: null,
    failureReason: null,
    revokedAt: null,
    managedBy: null,
    renewAfter: new Date(Date.now() + 50.5 * 86_400_000).toISOString(),
    createdAt: '2025-03-01T00:00:00.000Z',
    userId: 'usr_test_001',
  },
  {
    id: 2,
    rawCsr: null,
    parsedCsr: csr('broken.example.com'),
    requestedNames: null,
    crtPem: null,
    chainPem: null,
    status: 'failed',
    expiresAt: null,
    lastRenewedAt: null,
    autoRenew: false,
    renewalCount: 0,
    lastRenewalAttemptAt: null,
    revocationReason: null,
    failureReason: 'DNS problem',
    revokedAt: null,
    managedBy: null,
    renewAfter: null,
    createdAt: '2025-03-15T00:00:00.000Z',
    userId: 'usr_test_001',
  },
] satisfies TlsCert[];

/* ── Org-Aware User Overrides ──────────────────────────────────────────── */

export const orgOwnerUser = {
  plan: 'business',
  organizationId: 'org_001',
  role: 'owner' as const,
  resourceCounts: { domains: 12, certificates: 8, apiKeys: 6 },
};

export const orgMemberUser = {
  id: 'usr_member_002',
  username: 'janedoe',
  email: 'jane@example.com',
  displayName: 'Jane Doe',
  plan: 'business',
  organizationId: 'org_001',
  role: 'member' as const,
  resourceCounts: { domains: 12, certificates: 8, apiKeys: 6 },
};

export const dissolvingOrg = {
  ...mockOrg,
  status: 'dissolving' as const,
};

export const paidUserSub = {
  ...proSub,
  cancelAtPeriodEnd: false,
};

export const canceledPaidSub = {
  ...proSub,
  cancelAtPeriodEnd: true,
};

/* ── Cross-Member Domains (for org visibility tests) ──────────────────── */

export const orgMixedDomains = [
  ...mockDomains,
  {
    id: 'dom_003',
    hostname: 'other-member.io',
    isVerified: true,
    verificationCode: 'kk-verify-xyz789',
    userId: 'usr_member_003',
    createdAt: '2025-04-01T00:00:00.000Z',
    verifiedAt: '2025-04-02T00:00:00.000Z',
  },
];

/* ── API Keys ──────────────────────────────────────────────────────────── */

export const mockApiKeys = [
  {
    id: 'key_001',
    name: 'ci-deploy',
    createdAt: '2025-01-15T00:00:00.000Z',
    expiresAt: '2026-01-15T00:00:00.000Z',
    revokedAt: null,
    lastUsedAt: '2025-03-01T12:00:00.000Z',
    lastUsedIp: '203.0.113.7',
  },
  {
    id: 'key_002',
    name: 'local-dev',
    createdAt: '2025-02-01T00:00:00.000Z',
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    lastUsedIp: null,
  },
  {
    id: 'key_003',
    name: 'old-laptop',
    createdAt: '2025-01-01T00:00:00.000Z',
    expiresAt: null,
    revokedAt: '2025-02-20T00:00:00.000Z',
    lastUsedAt: '2025-02-19T08:00:00.000Z',
    lastUsedIp: '198.51.100.4',
  },
];

/* ── GitHub Actions trust policies ─────────────────────────────────────── */

export const mockGithubOidcTrusts = [
  {
    id: '6f0c1a2b-0000-4000-8000-000000000001',
    name: 'website deploy',
    repository: 'octo/website',
    repositoryId: '123456',
    allowedRefs: ['refs/heads/main'],
    environment: 'production',
    allowedEvents: null,
    allowedWorkflows: null,
    scopes: null,
    allowedDomainIds: null,
    allowedCertIds: null,
    lastUsedAt: '2025-03-01T12:00:00.000Z',
    lastUsedRef: 'refs/heads/main',
    createdAt: '2025-02-01T00:00:00.000Z',
  },
];
