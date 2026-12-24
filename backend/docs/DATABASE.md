# Database Schema

## Overview

KrakenKey uses PostgreSQL as the primary data store via TypeORM. Migrations run automatically on startup.

## Configuration

Configured via environment variables (see [Configuration](./CONFIGURATION.md)):

| Variable | Description |
|----------|-------------|
| `KK_DB_HOST` | Database hostname |
| `KK_DB_PORT` | Database port (default: 5432) |
| `KK_DB_USERNAME` | Database user |
| `KK_DB_PASSWORD` | Database password |
| `KK_DB_DATABASE` | Database name (default: krakenkey) |
| `KK_DB_SYNCHRONIZE` | Auto-sync schema — **never enable in production** |
| `KK_DB_SSL` | Enable SSL connections |

---

## Entities

### User

Represents an authenticated user. The `id` comes from Authentik's `sub` claim (not a UUID).

```sql
CREATE TABLE "user" (
  "id" TEXT PRIMARY KEY,                          -- Authentik sub claim
  "username" VARCHAR NOT NULL UNIQUE,
  "email" VARCHAR NOT NULL UNIQUE,
  "groups" TEXT[] DEFAULT '{}',                    -- Authentik groups
  "displayName" VARCHAR,
  "notificationPreferences" JSONB,
  "createdAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  "autoRenewalConfirmedAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  "autoRenewalReminderSentAt" TIMESTAMP,
  "firstDomainAddedAt" TIMESTAMP,                 -- Milestones, each set once
  "firstDomainVerifiedAt" TIMESTAMP,              -- (hidden from API)
  "firstCertIssuedAt" TIMESTAMP,
  "firstCertRenewedAt" TIMESTAMP,                 -- (hidden from API)
  "firstPaidAt" TIMESTAMP,                        -- Own plan, or of an organization the user owns (hidden from API)
  "isInternal" BOOLEAN NOT NULL DEFAULT FALSE,    -- Matches KK_INTERNAL_USER_EMAILS; left out of funnel counts (hidden from API)
  "signupSource" VARCHAR(64),                     -- Where the account came from, e.g. reddit/my-post; NULL if unknown (hidden from API)
  "onboardingEmailSentAt" TIMESTAMP,
  "role" VARCHAR,                                 -- org role: owner/admin/member/viewer
  "organizationId" UUID REFERENCES organization(id) ON DELETE CASCADE
);
```

**Relationships:**
- Has many `UserApiKey`
- Has many `Domain`
- Has many `TlsCrt`
- Belongs to `Organization` (optional)

---

### Domain

Represents a domain registered by a user for DNS verification. Verification is required before certificates can be issued.

```sql
CREATE TABLE "domain" (
  "id" UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  "hostname" VARCHAR NOT NULL,                    -- FQDN (max 253 chars)
  "verificationCode" VARCHAR NOT NULL,            -- DNS TXT value (hidden from API)
  "isVerified" BOOLEAN DEFAULT FALSE,
  "verifiedAt" TIMESTAMP,                         -- Last passed verification; createdAt for domains verified before the column existed
  "verificationCheckFailures" INTEGER NOT NULL DEFAULT 0, -- consecutive re-checks with no DNS answer (hidden from API)
  "userId" TEXT NOT NULL REFERENCES "user"(id),
  "createdAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE("userId", "hostname")
);

CREATE INDEX idx_domain_user_verified ON domain("userId", "isVerified");
```

**Relationships:**
- Belongs to `User`

**Verification:**
- A daily cron job at 02:00 UTC re-checks DNS TXT records
- If DNS answers without the record (no matching TXT, `ENODATA`, or NXDOMAIN), `isVerified` is set to `false` and an email notification is sent
- If the lookup gets no answer (`ESERVFAIL`, `ETIMEOUT`, `ECONNREFUSED`, ...) after a few retries, the domain stays verified and `verificationCheckFailures` goes up by one; at 3 it is unverified with an email saying the record could not be checked. Any definitive answer resets it to 0
- Parent domain verification covers subdomains (verifying `example.com` authorizes `sub.example.com`)

---

### TlsCrt

Represents a TLS certificate request and its lifecycle from submission through issuance, renewal, and revocation.

```sql
CREATE TABLE "tls_crt" (
  "id" SERIAL PRIMARY KEY,
  "rawCsr" VARCHAR,                               -- Original CSR PEM (hidden from API); NULL while awaiting_csr
  "parsedCsr" JSONB,                              -- Parsed CSR metadata; NULL while awaiting_csr
  "previousRawCsr" VARCHAR,                       -- CSR of the current cert while a renewal with a new CSR runs (hidden from API)
  "previousParsedCsr" JSONB,                      -- Parsed form of previousRawCsr
  "requestedNames" TEXT[],                        -- Names a pending certificate was created with; NULL for CSR requests
  "crtPem" TEXT,                                  -- Issued certificate PEM
  "status" VARCHAR DEFAULT 'pending',             -- awaiting_csr/pending/issuing/issued/failed/renewing/revoking/revoked
  "expiresAt" TIMESTAMP,                          -- Certificate expiration
  "lastRenewedAt" TIMESTAMP,
  "autoRenew" BOOLEAN DEFAULT TRUE,
  "renewalCount" INTEGER DEFAULT 0,
  "lastRenewalAttemptAt" TIMESTAMP,
  "renewalQueuedAt" TIMESTAMP,                    -- Set while a renewal waits for a concurrent pending slot
  "inFlightSince" TIMESTAMP,                      -- When the current issuance/renewal job was queued (job fencing token), or the revocation started
  "recoveryCount" INTEGER DEFAULT 0,              -- Times the current request was recovered after losing its job
  "revocationReason" INTEGER,                     -- RFC 5280 reason code (0-10)
  "failureReason" TEXT,                           -- Why the last issuance or renewal failed
  "renewalFailedAt" TIMESTAMP,                    -- Last renewal failed; the issued certificate was kept
  "renewalFailedEmailAt" TIMESTAMP,               -- Last renewal-failed email (at most one per day; hidden from API)
  "revokedAt" TIMESTAMP,
  "managedBy" TEXT,                               -- 'connector' or NULL (KrakenKey renews)
  "createdAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  "userId" TEXT NOT NULL REFERENCES "user"(id)
);

CREATE INDEX idx_tls_crt_user ON tls_crt("userId");
CREATE INDEX idx_tls_crt_renewal ON tls_crt("status", "autoRenew", "expiresAt");
CREATE INDEX "IDX_tls_crt_renewalQueuedAt" ON tls_crt("renewalQueuedAt") WHERE "renewalQueuedAt" IS NOT NULL;
CREATE INDEX "IDX_tls_crt_inFlight" ON tls_crt("inFlightSince") WHERE status IN ('pending', 'issuing', 'renewing') AND "renewalQueuedAt" IS NULL;
```

**Status Values:**

| Status | Description |
|--------|-------------|
| `awaiting_csr` | Created from names; waiting for a connector's CSR (`rawCsr`, `parsedCsr` NULL) |
| `pending` | CSR received, validated, job queued |
| `issuing` | ACME workflow actively running |
| `issued` | Certificate successfully issued |
| `failed` | Issuance failed after 3 retries |
| `renewing` | Renewal in progress, or waiting for a concurrent pending slot when `renewalQueuedAt` is set |
| `revoking` | Revocation request sent to ACME CA |
| `revoked` | Certificate successfully revoked |

**parsedCsr Structure:**

```json
{
  "subject": [
    {"name": "commonName", "shortName": "CN", "value": "example.com"}
  ],
  "extensions": [
    {
      "name": "subjectAltName",
      "altNames": [
        {"type": 2, "value": "example.com"},
        {"type": 2, "value": "www.example.com"}
      ]
    }
  ],
  "publicKeyLength": 4096
}
```

**Relationships:**
- Belongs to `User`

---

### CertificateUsage

Certificates that were issued and then deleted, per user and month. They still count toward that month's plan limit.

```sql
CREATE TABLE "certificate_usage" (
  "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  "month" DATE NOT NULL,                          -- first day of the month (UTC)
  "deleted" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("userId", "month")
);
```

---

### UserApiKey

API keys for programmatic access. Keys are hashed with scrypt using `KK_HMAC_SECRET` as salt.

```sql
CREATE TABLE "user_api_key" (
  "id" UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  "name" VARCHAR NOT NULL DEFAULT 'default',      -- Friendly name (max 100 chars)
  "hash" VARCHAR NOT NULL UNIQUE,                 -- scrypt hash (hidden from API)
  "expiresAt" TIMESTAMP,
  "createdAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE
);

CREATE INDEX idx_api_key_user ON user_api_key("userId");
```

Key format: `kk_` prefix followed by random bytes. The raw key is only returned once at creation time.

Later migrations added `revokedAt`, `lastUsedAt`, `lastUsedIp`, the restriction arrays (`scopes`, `allowedDomainIds`, `allowedCertIds`, `allowedIps`), `source` (`github-oidc` or `connector` for short-lived keys, null otherwise) and `connectorId` (the connector a short-lived key was issued to; `ON DELETE CASCADE`, partial index where not null).

---

### ServiceApiKey

System-level API keys for probe instances and internal services. Separate from user keys.

```sql
CREATE TABLE "service_api_key" (
  "id" UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  "name" VARCHAR NOT NULL,
  "hash" VARCHAR NOT NULL UNIQUE,                 -- scrypt hash (hidden from API)
  "expiresAt" TIMESTAMP,
  "revokedAt" TIMESTAMP,
  "createdAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
```

Key format: `kk_svc_` prefix. Can be revoked (soft delete via `revokedAt`).

---

### Subscription

Subscription records linked to users or organizations, billed by Stripe, Microsoft Marketplace or AWS Marketplace.

```sql
CREATE TABLE "subscription" (
  "id" UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  "plan" VARCHAR NOT NULL,                        -- free/pro/business/enterprise
  "status" VARCHAR NOT NULL,                      -- active/past_due/unpaid/canceled/incomplete/trialing
  "stripeCustomerId" VARCHAR,                    -- null for Marketplace-only accounts
  "stripeSubscriptionId" VARCHAR UNIQUE,
  "source" VARCHAR NOT NULL DEFAULT 'stripe',     -- stripe/marketplace/aws_marketplace
  "marketplaceSubscriptionId" VARCHAR,            -- Microsoft subscription ID or AWS license ARN; unique when set
  "marketplaceOfferId" VARCHAR,                   -- Microsoft offer ID or AWS product code
  "marketplacePlanId" VARCHAR,                    -- Microsoft plan ID or AWS contract dimension
  "marketplaceStatus" VARCHAR,                    -- Subscribed/Suspended/Unsubscribed, or AWS pending/active/ended
  "marketplaceQuantity" INTEGER,
  "awsCustomerAccountId" VARCHAR,                 -- buyer's AWS account ID
  "awsAgreementId" VARCHAR,                       -- AWS agreement behind the license
  "currentPeriodStart" TIMESTAMP,
  "currentPeriodEnd" TIMESTAMP,
  "pastDueSince" TIMESTAMP,                       -- first failed payment while past_due; null otherwise
  "userId" TEXT REFERENCES "user"(id),
  "organizationId" UUID REFERENCES organization(id),
  "createdAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_subscription_user ON subscription("userId");
CREATE INDEX idx_subscription_org ON subscription("organizationId");
CREATE UNIQUE INDEX "UQ_subscription_marketplaceSubscriptionId"
  ON subscription("marketplaceSubscriptionId") WHERE "marketplaceSubscriptionId" IS NOT NULL;
CREATE INDEX "IDX_subscription_awsCustomerAccountId" ON subscription("awsCustomerAccountId");
CREATE INDEX "IDX_subscription_awsAgreementId" ON subscription("awsAgreementId");
```

**Relationships:**
- Belongs to `User` (personal subscription) OR `Organization` (team subscription)

---

### Marketplace Operation

Microsoft Marketplace webhook operations that were handled, so a redelivered webhook is acknowledged without being applied twice. AWS Marketplace events are recorded here too, with the ID `aws:<EventBridge event id>` and the license ARN as `subscriptionId`, changes the hourly AWS reconcile made as `aws-reconcile:<uuid>`, entitled licenses that were never linked as `aws-unlinked:<uuid>`, and pending links an owner removed as `aws-unlink:<uuid>`.

```sql
CREATE TABLE "marketplace_operation" (
  "id" VARCHAR PRIMARY KEY,                       -- Microsoft operation ID
  "subscriptionId" VARCHAR NOT NULL,              -- Microsoft SaaS subscription ID (indexed)
  "action" VARCHAR NOT NULL,                      -- Subscribe/ChangePlan/ChangeQuantity/Suspend/Reinstate/Renew/Unsubscribe
  "result" VARCHAR NOT NULL,                      -- applied/rejected/ignored
  "detail" TEXT,
  "ackStatus" VARCHAR,                            -- Success/Failure sent to Microsoft, if it waited on one
  "dissolveOrganizationId" UUID,                  -- organization this operation dissolves, if any
  "dissolveCancel" BOOLEAN,
  "createdAt" TIMESTAMP NOT NULL DEFAULT now()
);
```

---

### AWS Marketplace Registration

AWS Marketplace purchases resolved at the fulfillment URL, waiting for the buyer to sign in and link them. Deleted when linked; otherwise kept for 24 hours, and the hourly AWS reconcile deletes expired rows. The AWS registration token itself is never stored.

```sql
CREATE TABLE "aws_marketplace_registration" (
  "id" VARCHAR PRIMARY KEY,                       -- SHA-256 (hex) of the ID in the landing page URL
  "customerAwsAccountId" VARCHAR NOT NULL,
  "licenseArn" VARCHAR NOT NULL,
  "productCode" VARCHAR NOT NULL,
  "agreementId" VARCHAR,                          -- ResolveCustomer Metadata.AgreementId, if returned
  "offerType" VARCHAR,                            -- x-amzn-marketplace-offer-type (free-trial), if sent
  "createdAt" TIMESTAMP NOT NULL DEFAULT now(),
  "expiresAt" TIMESTAMP NOT NULL                  -- indexed
);
```

---

### ACME Challenge TXT Seen

When the hourly challenge sweeper (`ChallengeRecordSweeperService`) first saw each challenge TXT value in the auth zone, for DNS providers that keep no creation time (Route53). A value is removed an hour after it was first seen, unless a certificate in flight uses its record. Rows for values gone from the zone are deleted on the next run. Unused with Cloudflare, whose records carry `created_on`.

```sql
CREATE TABLE "acme_challenge_txt_seen" (
  "recordName" VARCHAR NOT NULL,                  -- lowercased, no trailing dot
  "value" VARCHAR NOT NULL,
  "firstSeenAt" TIMESTAMP NOT NULL,
  "lastSeenAt" TIMESTAMP NOT NULL,                -- indexed
  PRIMARY KEY ("recordName", "value")
);
```

---

### Organization

Teams with role-based access control. Requires the Pro plan or higher.

```sql
CREATE TABLE "organization" (
  "id" UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  "name" VARCHAR NOT NULL,                        -- 2-80 characters
  "ownerId" TEXT NOT NULL,
  "status" VARCHAR DEFAULT 'active',              -- active/dissolving
  "createdAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_org_owner ON organization("ownerId");
```

**Relationships:**
- Has one owner (`User`)
- Has many members (`User` via `organizationId` foreign key)
- Has many pending invitations (`OrganizationInvitation`)

### OrganizationInvitation

A pending invitation to join an organization. Deleted when accepted, declined or withdrawn; an expired one is ignored and replaced if the user is invited again.

```sql
CREATE TABLE "organization_invitation" (
  "id" UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  "organizationId" UUID NOT NULL REFERENCES "organization"("id") ON DELETE CASCADE,
  "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,       -- invited user
  "role" VARCHAR(16) NOT NULL,                                             -- admin/member/viewer
  "invitedById" TEXT REFERENCES "user"("id") ON DELETE SET NULL,
  "createdAt" TIMESTAMP NOT NULL DEFAULT now(),
  "tokenHash" VARCHAR(64),                                                 -- SHA-256 of the token in the emailed link (hidden from API)
  "tokenExpiresAt" TIMESTAMP,                                              -- when the link stops working
  "expiresAt" TIMESTAMP NOT NULL,                                          -- read by releases without emailed links only; always in the past
  CONSTRAINT "UQ_organization_invitation_org_user" UNIQUE ("organizationId", "userId")
);

CREATE INDEX "IDX_organization_invitation_userId" ON "organization_invitation" ("userId");
CREATE UNIQUE INDEX "UQ_organization_invitation_tokenHash" ON "organization_invitation" ("tokenHash");
```
- Has one `Subscription`

---

### Endpoint

TLS endpoints monitored by probes.

```sql
CREATE TABLE "endpoint" (
  "id" UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  "host" VARCHAR NOT NULL,
  "port" INTEGER NOT NULL,
  "sni" VARCHAR,                                  -- SNI override
  "label" VARCHAR,                                -- Friendly name
  "isActive" BOOLEAN DEFAULT TRUE,
  "lastScanRequestedAt" TIMESTAMP,
  "ownerId" TEXT NOT NULL REFERENCES "user"(id)
);
```

**Relationships:**
- Belongs to `User`
- Has many `EndpointHostedRegion`
- Has many `EndpointProbeAssignment`

---

### EndpointHostedRegion

Join table linking endpoints to managed cloud probe regions.

```sql
CREATE TABLE "endpoint_hosted_region" (
  "id" UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  "endpointId" UUID NOT NULL REFERENCES endpoint(id),
  "region" VARCHAR NOT NULL,
  UNIQUE("endpointId", "region")
);
```

---

### EndpointProbeAssignment

Join table linking endpoints to connected probe instances.

```sql
CREATE TABLE "endpoint_probe_assignment" (
  "id" UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  "endpointId" UUID NOT NULL REFERENCES endpoint(id),
  "probeId" UUID NOT NULL,
  UNIQUE("endpointId", "probeId")
);
```

---

### NotificationChannel

A Slack, Microsoft Teams or webhook destination for alerts, owned by one user (limited per plan and counted across an organization: Starter 1, Pro 5, Business 25). `urlEncrypted` and `secretEncrypted` hold `v1:<iv>:<tag>:<ciphertext>` (AES-256-GCM, key derived from `KK_HMAC_SECRET` with HKDF-SHA256), because a Slack or Teams URL is itself a credential.

```sql
CREATE TABLE "notification_channel" (
  "id" UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  "type" VARCHAR(16) NOT NULL CHECK ("type" IN ('slack', 'teams', 'webhook')),
  "name" VARCHAR(100) NOT NULL,
  "urlEncrypted" TEXT NOT NULL,
  "secretEncrypted" TEXT,              -- webhook signing secret
  "events" TEXT[] NOT NULL DEFAULT '{}',
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "lastDeliveryAt" TIMESTAMP,
  "lastDeliveryStatus" VARCHAR(16),    -- 'ok' | 'failed'
  "lastError" TEXT,                    -- at most 500 characters
  "createdAt" TIMESTAMP DEFAULT now(),
  "updatedAt" TIMESTAMP DEFAULT now()
);
CREATE INDEX "IDX_notification_channel_userId" ON "notification_channel" ("userId");
```

### Report

Portfolio TLS reports (#123). Deleted 90 days after creation.

```sql
CREATE TABLE "report" (
  "id" UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  "name" VARCHAR(100),
  "status" VARCHAR(16) NOT NULL DEFAULT 'pending', -- pending, running, complete, failed
  "hostCount" INTEGER NOT NULL,
  "shareTokenHash" VARCHAR(64) UNIQUE,            -- SHA-256 of the share token
  "shareCreatedAt" TIMESTAMP,
  "shareExpiresAt" TIMESTAMP,                     -- 30 days after creation
  "createdAt" TIMESTAMP NOT NULL DEFAULT now(),
  "startedAt" TIMESTAMP,
  "completedAt" TIMESTAMP,
  "expiresAt" TIMESTAMP NOT NULL                  -- createdAt + 90 days
);
```

### ReportHost

One row per host in a report, written as each scan finishes.

```sql
CREATE TABLE "report_host" (
  "id" UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  "reportId" UUID NOT NULL REFERENCES "report"(id) ON DELETE CASCADE,
  "position" INTEGER NOT NULL,                    -- order in the submitted list
  "host" VARCHAR(253) NOT NULL,
  "port" INTEGER NOT NULL DEFAULT 443,
  "status" VARCHAR(16) NOT NULL DEFAULT 'pending', -- pending, complete, error
  "severity" VARCHAR(16),                         -- critical, warning, notice, ok
  "result" JSONB,                                 -- classified scan result
  "scannedAt" TIMESTAMP,
  UNIQUE ("reportId", "host", "port")
);
```

### Connector

A customer-hosted connector (migration `AddConnectors1786000000000`). Created with a single-use enrollment token, stored only as an HMAC-SHA256 keyed with `KK_HMAC_SECRET` (the token is 256 random bits, so a fast keyed hash is enough and keeps the public enroll route cheap) and cleared when used, replaced or revoked. Enrollment stores the connector's public key and its algorithm (`keyAlgorithm`, migration `AddConnectorKeyAlgorithm1792000000000`; rows from before it are `ed25519`). Signed requests are verified with the stored algorithm. Revoked rows are kept.

```sql
CREATE TABLE "connector" (
  "id" UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  "name" VARCHAR(64) NOT NULL,
  "clientLabel" VARCHAR(64),
  "scopes" TEXT[] NOT NULL,                       -- certs:read, optionally certs:renew
  "allowedCertIds" INTEGER[],
  "allowedDomainIds" UUID[],                      -- at least one of the two is set
  "publicKey" TEXT,                               -- Ed25519: base64 of the raw key (never small order); ECDSA P-384: base64 of the SPKI DER
  "keyAlgorithm" VARCHAR(32) NOT NULL DEFAULT 'ed25519', -- 'ed25519' or 'ecdsa-p384'; meaningless while publicKey is NULL
  "enrollmentTokenHash" TEXT,                      -- unique where not null
  "enrollmentTokenExpiresAt" TIMESTAMP,
  "enrolledAt" TIMESTAMP,
  "revokedAt" TIMESTAMP,
  "lastSeenAt" TIMESTAMP,
  "staleAlertedAt" TIMESTAMP,                     -- set when a connector.stale alert is sent
  "version" VARCHAR(64),
  "os" VARCHAR(32),
  "arch" VARCHAR(32),
  "createdAt" TIMESTAMP NOT NULL DEFAULT now()
);
```

### ConnectorDeployment

The latest reported state of each target a connector installs a certificate on, one row per (connector, certificate, label).

```sql
CREATE TABLE "connector_deployment" (
  "connectorId" UUID NOT NULL REFERENCES "connector"(id) ON DELETE CASCADE,
  "certificateId" INTEGER NOT NULL REFERENCES "tls_crt"(id) ON DELETE CASCADE,
  "label" VARCHAR(64) NOT NULL,
  "state" VARCHAR(32) NOT NULL,                   -- pending, staged, activated, verified,
                                                  -- activated_unverifiable, failed, rolled_back
  "serial" VARCHAR(64),
  "error" VARCHAR(200),
  "updatedAt" TIMESTAMP NOT NULL,                 -- as reported by the connector
  "reportedAt" TIMESTAMP NOT NULL,                -- when the report arrived
  PRIMARY KEY ("connectorId", "certificateId", "label")
);
CREATE INDEX "IDX_connector_deployment_certificateId" ON "connector_deployment" ("certificateId");
```

---

### FunnelEvent

Append-only log of account milestones and actions, for the operator. Written by `FunnelService` (`src/funnel/`); not exposed by the API.

```sql
CREATE TABLE "funnel_events" (
  "id" BIGSERIAL PRIMARY KEY,
  "userId" TEXT REFERENCES "user"("id") ON DELETE SET NULL, -- NULL once the account is deleted
  "event" VARCHAR(48) NOT NULL,                   -- e.g. account.signed_up, domain.verified, cert.issued
  "occurredAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "props" JSONB NOT NULL DEFAULT '{}'             -- Allowlisted per event (FUNNEL_EVENT_PROPS); no hostnames, emails or IPs
);

CREATE INDEX "IDX_funnel_events_event_occurredAt" ON "funnel_events"("event", "occurredAt");
CREATE INDEX "IDX_funnel_events_userId" ON "funnel_events"("userId");
```

Rows older than 400 days are deleted daily at 04:45 UTC. Internal accounts (`isInternal`) get no rows.

---

## Entity Relationship Diagram

```
┌──────────┐       ┌──────────────┐       ┌───────────────┐
│   User   │──1:N──│   Domain     │       │  Organization │
│          │──1:N──│   TlsCrt     │       │               │
│          │──1:N──│  UserApiKey  │       └───────┬───────┘
│          │──N:1──│ Organization │──1:1──Subscription
│          │──1:N──│  Endpoint    │
│          │──1:N──│  Connector   │──1:N── ConnectorDeployment, UserApiKey
└──────────┘       └──────────────┘
                          │
                   ┌──────┴──────┐
                   │             │
          EndpointHosted   EndpointProbe
            Region          Assignment
```

---

## Migrations

Migrations run automatically on startup via TypeORM's `migrationsRun: true` configuration.

### Generating Migrations

```bash
# Generate migration from entity changes
npx typeorm migration:generate src/migrations/MigrationName

# Create empty migration
npx typeorm migration:create src/migrations/MigrationName

# Run pending migrations
npx typeorm migration:run

# Revert last migration
npx typeorm migration:revert
```

**Important:** In production, always use migrations (`KK_DB_SYNCHRONIZE=false`). The `synchronize` option is for development convenience only and can cause data loss.

---

## Backup & Recovery

### Backup

```bash
# Full database backup
pg_dump -h localhost -U postgres -d krakenkey > backup.sql

# Compressed backup
pg_dump -h localhost -U postgres -d krakenkey | gzip > backup.sql.gz

# Custom format (faster restore)
pg_dump -h localhost -U postgres -d krakenkey -F custom > backup.dump
```

### Restore

```bash
# From SQL dump
psql -h localhost -U postgres -d krakenkey < backup.sql

# From compressed dump
gunzip -c backup.sql.gz | psql -h localhost -U postgres -d krakenkey

# From custom format
pg_restore -h localhost -U postgres -d krakenkey backup.dump
```

---

## Monitoring

```sql
-- Active connections
SELECT datname, count(*) FROM pg_stat_activity GROUP BY datname;

-- Database size
SELECT pg_size_pretty(pg_database_size('krakenkey'));

-- Table sizes
SELECT tablename, pg_size_pretty(pg_total_relation_size('public.' || tablename))
FROM pg_tables WHERE schemaname = 'public'
ORDER BY pg_total_relation_size('public.' || tablename) DESC;

-- Long-running queries
SELECT pid, now() - query_start AS duration, query
FROM pg_stat_activity
WHERE query_start < now() - interval '5 minutes';
```
