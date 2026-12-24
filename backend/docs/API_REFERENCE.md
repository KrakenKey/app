# API Reference

## Base URL

```
http://localhost:8080
```

## Documentation

Interactive Swagger docs available at `/swagger` (development mode only).

## Authentication

All protected endpoints require an `Authorization` header:

```
Authorization: Bearer <jwt_or_api_key>
```

**JWT tokens** — Short-lived, obtained via Authentik OIDC login flow.

**API keys** — Long-lived, prefixed with `kk_`. Created from a dashboard session. The raw key is shown only once at creation time.

Both methods use the same header format. The backend tries JWT validation first, then falls back to API key validation.

API keys work for domains, certificates and endpoints, but some routes only accept a dashboard session and return `403` for a key, so a leaked key can't mint a replacement or take the account over:

- `POST /auth/api-keys`, `DELETE /auth/api-keys/:id`
- `PATCH /users/:id`, `DELETE /users/:id`
- `POST /organizations` and every organization change: members, roles, settings, deletion, ownership transfer, and `GET /organizations/:id/change-impact`
- `POST /billing/checkout`, `POST /billing/portal`, `POST /billing/upgrade`
- `POST /connectors`, `POST /connectors/:id/enrollment-token`, `PATCH /connectors/:id`, `DELETE /connectors/:id`

Admin rights also need a session; an admin's API key acts as a regular user. The routes are marked with `@SessionOnly()` and enforced by `JwtOrApiKeyGuard`.

### API key scopes and restrictions

A key can be limited when it is created. None of the limits can be changed afterwards; create a new key instead. A key created without limits has full access, which is also what every key created before scopes existed has.

**Scopes.** A key with `scopes` set can only call routes that declare one of them, and gets `403` (`This API key needs the <scope> scope for this request.`) everywhere else. Dashboard sessions are not affected.

| Scope | Routes |
| --- | --- |
| `certs:read` | `GET /certs/tls`, `GET /certs/tls/:id`, `/details`, `/chain`; `POST /connectors/report`, `PUT /connectors/config`, `DELETE /connectors/config` (connector-issued keys only) |
| `certs:issue` | `POST /certs/tls`, `POST /certs/tls/:id/retry` (failed issuance) |
| `certs:renew` | `POST /certs/tls/:id/renew`, `PATCH /certs/tls/:id`, `POST /certs/tls/:id/retry` (failed renewal) |
| `certs:revoke` | `POST /certs/tls/:id/revoke`, `DELETE /certs/tls/:id` |
| `domains:read` | `GET /domains`, `GET /domains/:id` |
| `domains:write` | `POST /domains`, `POST /domains/:id/verify`, `DELETE /domains/:id` |
| `endpoints:read` | `GET /endpoints`, `GET /endpoints/:id`, results, export, latest, `GET /endpoints/probes/mine` |
| `endpoints:write` | every other `/endpoints` route (create, update, delete, probes, regions, scan) |
| `probes:report` | `POST /probes/register`, `POST /probes/report`, `GET /probes/:probeId/config` |
| `account:read` | `GET /auth/profile`, `GET /auth/api-keys`, `GET /users/:id`, `GET /billing/subscription`, `POST /billing/upgrade/preview`, `GET /organizations/:id`, `GET /organizations/invitations`, `GET /organizations/:id/invitations`, `GET /connectors`, `GET /connectors/:id`, `GET /connectors/deployments` |
| `account:write` | `PATCH /auth/profile`, `POST /auth/confirm-auto-renewal`, `POST /feedback` |

The dashboard and CLI offer presets: **read-only** (`certs:read`, `domains:read`, `endpoints:read`, `account:read`), **cert renewal** (`certs:read`, `certs:renew`, `account:read`), **probe** (`probes:report`) and **full** (no scopes). The lists live in `API_KEY_SCOPES` and `API_KEY_PRESETS` in `@krakenkey/shared`. A new route is refused to scoped keys until it declares a scope with `@RequireScope()`, and `require-scope.coverage.spec.ts` fails if a route that accepts keys declares neither a scope nor `@SessionOnly()`.

**Domains.** `allowedDomainIds` limits the key to those domains (ids of domains on the account or its organization):

- certificates are visible only when every name on them is one of those domains or a subdomain; others return `404`
- `POST /certs/tls` refuses a CSR with any name outside them (`403`)
- only those domains are listed, the rest return `404`, and `POST /domains` is refused
- endpoints are visible, and can be created, only for hosts under those domains

**Certificates.** `allowedCertIds` limits the key to those certificates; others return `404`. Such a key cannot request new certificates. Without a domain limit it can read domains and endpoints but gets `403` on the routes that change them (`domains:write`, `endpoints:write`). Renewal keeps the certificate id, so the limit survives renewals.

When a key has both, a certificate must satisfy both. Keys limited to domains or certificates cannot use the probe routes, since a probe sees every endpoint assigned to it.

**Source IPs.** `allowedIps` takes up to 20 IPv4/IPv6 addresses or CIDR ranges. A request from any other address gets `403` (`This API key cannot be used from this IP address.`), is logged with the key id and address, does not update `lastUsedAt`, and does not count toward the failed-key lockout. The address is the client IP as resolved through `KK_TRUSTED_PROXIES`.

## Error Response Format

All errors follow a consistent JSON format:

```json
{
  "statusCode": 400,
  "message": "Invalid CSR PEM format",
  "error": "Bad Request",
  "timestamp": "2026-03-27T10:00:00.000Z",
  "path": "/certs/tls"
}
```

### Common HTTP Status Codes

| Code | Meaning |
|------|---------|
| 200 | Success (GET, PATCH, DELETE) |
| 201 | Created (POST) |
| 400 | Validation failure or invalid input, including malformed JSON or a body that doesn't match its `Content-Encoding` |
| 401 | Missing or invalid authentication |
| 403 | Insufficient permissions (wrong role) |
| 404 | Resource not found |
| 409 | Conflict (duplicate resource) |
| 413 | Request body too large (100 kB, or 2 MB for probe reports, connector reports and connector config summaries) |
| 415 | Unsupported `Content-Encoding` or charset |
| 422 | Validation errors (detailed) |
| 429 | Rate limit exceeded |
| 500 | Internal server error |
| 503 | Temporarily unavailable, for example during a database outage. Nothing is wrong with the request or its credentials: send it again after the seconds in `Retry-After` |

---

## Health Check

### GET /

Returns API status, version and the commit the running image was built from (`unknown` for a build without it, such as local development).

**Authentication**: None

```json
{
  "status": "ok",
  "version": "1.0.0",
  "commit": "7fa851e0c0ffee1234567890abcdef1234567890"
}
```

---

## Authentication & Profile

### GET /auth/register

Redirects to Authentik enrollment flow for new user registration.

**Query Parameters**: `ref` (optional): where the visitor came from, for example `reddit/my-post`. Kept with the account if this sign-in creates one. It is lowercased, characters outside `a-z0-9._/-` become `-`, and it is cut to 64 characters; it is never refused.

**Authentication**: None

### GET /auth/login

Redirects to Authentik OIDC login page.

**Query Parameters**: `source` (optional): `microsoft` skips the login page and goes straight to Microsoft (work, school or personal accounts). A first Microsoft sign-in creates the KrakenKey account. A Microsoft account whose email already belongs to a KrakenKey account is refused; connect it with `GET /auth/connect` instead. Any other value returns `400`. `ref` (optional): as for `GET /auth/register`.

**Authentication**: None

### GET /auth/connect

Connects an external account to an existing KrakenKey account, so the user can sign in with either. Authentik asks the user to sign in to the existing account first (or uses the SSO session they still have), then sends them to the provider and links the account. The user ends up back in the dashboard.

**Query Parameters**: `source` (required): `microsoft`.

**Authentication**: None (the redirect itself; the user signs in at Authentik)

### GET /auth/callback

OIDC callback handler. Exchanges the authorization code for tokens and provisions the user on first login (JIT provisioning).

**Query Parameters**: `code` (string)

**Authentication**: None

### GET /auth/logout-url

Returns the Authentik end-session endpoint for OIDC RP-initiated logout, and the app origin to return to afterwards. The dashboard clears its token, then sends the browser to `url` with `id_token_hint=<ID token>` and `post_logout_redirect_uri=<postLogoutRedirectUri>`, which ends the Authentik session. The ID token goes to Authentik, not to this API.

`url` is `KK_AUTHENTIK_ISSUER_URL` + `end-session/`. `postLogoutRedirectUri` is the origin of `KK_AUTHENTIK_REDIRECT_URI` and must be registered as a logout redirect URI on the Authentik provider.

**Authentication**: None

**Response:**
```json
{
  "url": "https://auth.krakenkey.io/application/o/krakenkey/end-session/",
  "postLogoutRedirectUri": "https://app.krakenkey.io"
}
```

### GET /auth/profile

Returns the authenticated user's full profile including plan, resource counts, and organization info.

**Response:**
```json
{
  "userId": "authentik-sub-id",
  "username": "alice",
  "email": "alice@example.com",
  "displayName": "Alice",
  "groups": ["users"],
  "plan": "business",
  "domainCount": 5,
  "certCount": 12,
  "apiKeyCount": 2,
  "organization": {
    "id": "uuid",
    "name": "My Team",
    "role": "owner"
  }
}
```

### PATCH /auth/profile

Update the current user's profile.

**Request:**
```json
{
  "displayName": "Alice Smith",
  "notificationPreferences": {
    "certExpiry": true,
    "domainVerification": true
  }
}
```

### GET /auth/api-keys

List the current user's active API keys. Returns metadata only (name, dates, last use); hashes are never exposed.

Query: `includeRevoked=true` also returns keys revoked in the last 30 days, with `revokedAt` set. The dashboard uses this; older clients that omit it only ever see active keys.

**Response:**
```json
[
  {
    "id": "uuid",
    "name": "CI/CD Key",
    "expiresAt": "2027-03-27T00:00:00.000Z",
    "createdAt": "2026-03-27T10:00:00.000Z",
    "revokedAt": null,
    "lastUsedAt": "2026-03-28T09:15:00.000Z",
    "lastUsedIp": "203.0.113.7",
    "scopes": ["certs:read", "certs:renew", "account:read"],
    "allowedDomainIds": ["3f1c2b9e-..."],
    "allowedCertIds": null,
    "allowedIps": ["203.0.113.7"]
  }
]
```

`scopes`, `allowedDomainIds`, `allowedCertIds` and `allowedIps` are `null` when the key is not limited that way.

`lastUsedAt` and `lastUsedIp` are updated on successful authentication, at most once a minute per key unless the client IP changes. `lastUsedIp` is the client address as resolved through `KK_TRUSTED_PROXIES`.

### POST /auth/api-keys

Generate a new API key.

**Request:**
```json
{
  "name": "pfe renewal",
  "expiresAt": "2027-03-27T00:00:00.000Z",
  "scopes": ["certs:read", "certs:renew", "account:read"],
  "allowedDomainIds": ["3f1c2b9e-..."],
  "allowedIps": ["203.0.113.7"]
}
```

Every field is optional. `name` defaults to `"default"` (max 100 chars). `expiresAt` is an ISO 8601 date string. `scopes`, `allowedDomainIds` (max 50), `allowedCertIds` (max 50) and `allowedIps` (max 20) are described in [API key scopes and restrictions](#api-key-scopes-and-restrictions); omit them for a full-access key. Unknown scopes, ids that don't belong to the account or its organization, and malformed IPs or ranges return `400`.

**Response:**
```json
{
  "id": "uuid",
  "name": "pfe renewal",
  "apiKey": "kk_a1b2c3d4...",
  "scopes": ["certs:read", "certs:renew", "account:read"],
  "allowedDomainIds": ["3f1c2b9e-..."],
  "allowedCertIds": null,
  "allowedIps": ["203.0.113.7"]
}
```

The `apiKey` value is shown **only once**. Store it securely.

### GitHub Actions OIDC

Workflows can authenticate without a stored API key. The account owner creates a **trust policy** for a repository in the dashboard; a workflow job in that repository then exchanges its GitHub OIDC token for an API key that lasts 15 minutes and carries the policy's scopes and restrictions. The [GitHub Action](https://github.com/KrakenKey/cert-action) does this when no `api-key` input is set and the job has `permissions: id-token: write`.

#### POST /auth/github-oidc

No authentication. Rate-limited as a public route.

```json
{ "token": "<GitHub Actions OIDC JWT>", "trustId": "optional uuid" }
```

The token must be signed by GitHub (`https://token.actions.githubusercontent.com`, keys from its JWKS, RS256 only), unexpired, and issued for the audience `https://api.krakenkey.io` (`KK_GITHUB_OIDC_AUDIENCE` on other environments). `trustId` names the trust policy to use. Always send it: another account can have a policy for the same repository, and without `trustId` the policies of all accounts are considered. Then the token must match exactly one trust policy:

- `repository` equals the token's `repository` (case-insensitive), and its numeric `repository_id` equals the one pinned on the policy. The id is pinned when the policy is created (see below) or else from the first token, so a repository deleted and re-created under the same name is refused.
- If the policy has `allowedRefs`, the token's `ref` equals one of them, or starts with an entry ending in `*` (`refs/tags/v*`).
- If the policy has `environment`, the job runs in that GitHub environment.
- The token's `event_name` is one of the policy's `allowedEvents`. A policy without `allowedEvents` accepts any event except `pull_request_target`, `workflow_run`, `check_run`, `check_suite`, `status`, `issue_comment`, `issues`, `discussion`, `discussion_comment`, `fork`, `watch` and `gollum` (`GITHUB_OIDC_UNTRUSTED_EVENTS` in `@krakenkey/shared`). People outside the repository can start those (a pull request from a fork and the CI that reports on it, a comment, a star), yet the run uses the base repository's workflow and the default branch's `ref`, so `allowedRefs` alone doesn't keep them out. List one in `allowedEvents` to accept it.
- If the policy has `allowedWorkflows`, the workflow file that started the run (the token's `workflow_ref` up to `@refs/`, in the same repository) is one of them.

**Response `200`:**
```json
{
  "apiKey": "kk_...",
  "expiresAt": "2026-10-06T00:15:00.000Z",
  "trustId": "uuid",
  "scopes": ["certs:read", "certs:renew", "account:read"]
}
```

`401` for an invalid, expired or wrong-audience token; `403` when no policy matches (the message names the token's event); `409` when several do, possibly of other accounts (pass `trustId`; the response doesn't list their ids). These keys are not listed under `GET /auth/api-keys`, don't count toward the plan's key limit, and are deleted an hour after they expire. Every exchange is logged with the repository, ref, event, workflow, commit, run id and actor; the policy records when it was last used and from which ref.

#### GET /auth/github-oidc/trusts

Lists trust policies (`account:read`). Each has `id`, `name`, `repository`, `repositoryId` (null until pinned), `allowedRefs`, `environment`, `allowedEvents`, `allowedWorkflows`, `scopes`, `allowedDomainIds`, `allowedCertIds`, `lastUsedAt`, `lastUsedRef` and `createdAt`.

#### POST /auth/github-oidc/trusts

Creates a policy. Dashboard session only, like creating API keys.

```json
{
  "name": "website deploy",
  "repository": "octo/website",
  "repositoryId": "123456789",
  "allowedRefs": ["refs/heads/main"],
  "environment": "production",
  "allowedEvents": ["push", "workflow_dispatch", "schedule"],
  "allowedWorkflows": [".github/workflows/deploy.yml"],
  "scopes": ["certs:read", "certs:renew", "account:read"],
  "allowedDomainIds": ["3f1c2b9e-..."]
}
```

Only `name` and `repository` are required. `allowedEvents` takes up to 20 lowercase GitHub event names; `allowedWorkflows` up to 20 paths of the form `.github/workflows/<file>.yml` (or `.yaml`), directly in `.github/workflows` since GitHub runs no workflows from subfolders. Both are matched exactly.

The policy is pinned to GitHub's numeric repository id right away when possible:

- With `repositoryId`, that id is used. If the repository is public and GitHub reports a different id, the request fails with `400`, which catches a typo in either field.
- Without it, KrakenKey looks the repository up on GitHub's public API (unauthenticated, 3-second timeout). A public repository is pinned to the id GitHub returns. A private, misspelled or renamed repository, or a failed lookup, leaves `repositoryId` null, and the policy pins to the first token that matches it.

For a private repository, get the id with `gh api repos/OWNER/NAME --jq .id`.

Scopes and restrictions work as for [API keys](#api-key-scopes-and-restrictions). Policies can't be edited; create a new one and delete the old. Up to 20 per account.

#### DELETE /auth/github-oidc/trusts/:id

Deletes a policy. Dashboard session only. Keys it already issued stay valid until they expire (at most 15 minutes).

### DELETE /auth/api-keys/:id

Revoke an API key. It stops authenticating immediately and no longer counts toward the plan's API key limit. The row is kept, and listed with `includeRevoked=true`, for 30 days; a daily job deletes it after that. Returns `404` if the key doesn't exist, belongs to someone else, or is already revoked.

### POST /auth/confirm-auto-renewal

Confirm auto-renewal for free tier users. Required every 6 months to keep auto-renewal active.

---

## Domains

All endpoints require authentication. Write operations require `owner`, `admin`, or `member` role in an organization.

### GET /domains

List all domains for the current user (or organization).

**Response:**
```json
[
  {
    "id": "uuid",
    "hostname": "example.com",
    "isVerified": true,
    "verifiedAt": "2026-03-27T10:05:00.000Z",
    "verificationCode": "krakenkey-site-verification=abc123...",
    "createdAt": "2026-03-27T10:00:00.000Z",
    "updatedAt": "2026-03-27T10:00:00.000Z"
  }
]
```

### POST /domains

Register a new domain.

**Request:**
```json
{
  "hostname": "example.com"
}
```

`hostname` must be a valid FQDN, max 253 characters. Subject to plan-based domain limits.

**Response** (201): Domain object with `verificationCode` for DNS TXT setup.

### GET /domains/:id

Get a specific domain.

### POST /domains/:id/verify

Trigger DNS TXT verification for a domain. Checks for the verification code in DNS TXT records.

**Response** (200): Updated domain object with `isVerified: true` and `verifiedAt` set on success.

**Error** (400): Verification failed. The `message` says which case applies:

- `Verification TXT record not found...`: DNS answered, but no TXT record on the name carries the code (or the name has no TXT records).
- `DNS lookup failed: <host> does not exist in DNS (ENOTFOUND)...`: the name does not exist (NXDOMAIN).
- `DNS lookup failed: could not look up TXT records for <host> (<code>)...`: the lookup got no answer (`ESERVFAIL`, `ETIMEOUT`, `ECONNREFUSED`, ...). This is usually temporary; try again in a few minutes.

### DELETE /domains/:id

Remove a domain. Certificates already issued for this domain remain valid.

---

## Certificates

All endpoints require authentication. Write operations require `owner`, `admin`, or `member` role.

### POST /certs/tls

Submit a Certificate Signing Request for issuance, or create a [pending certificate](#pending-certificates) that a connector issues with its own key. Send exactly one of `csrPem` and `names`; both or neither return `400`.

**Request (CSR):**
```json
{
  "csrPem": "-----BEGIN CERTIFICATE REQUEST-----\nMIIC...\n-----END CERTIFICATE REQUEST-----"
}
```

**Validation:**
- PEM format, max 10,000 characters
- At most 100 names (CN + SANs), as for `names`; more returns `400` `CSR must contain at most 100 names`
- CSR signature verified against embedded public key
- RSA (min 2048-bit) or ECDSA (P-256, P-384)
- All domains (CN + SANs) must be verified in the user's account
- Plan-based limits enforced (concurrent pending, total active, monthly quota)

**Response** (201):
```json
{
  "id": 42,
  "status": "pending"
}
```

#### Pending certificates

A connector keeps its private keys on its own machine, so it can't hand a CSR to the dashboard. Instead the certificate is created from its names, and the connector completes it later with a CSR made with its own key.

**Request (names):**
```json
{
  "names": ["example.com", "www.example.com"],
  "managedBy": "connector"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `names` | string[] | 1 to 100 DNS names; a leading `*.` wildcard is allowed. IP addresses, trailing dots and other forms return `400`. Names are lowercased and duplicates dropped; the order is kept. |
| `managedBy` | `"connector"` | Required with `names`. Any other value, or leaving it out, returns `400`. `managedBy` is not accepted with `csrPem`; use [PATCH](#patch-certstlsid) on an existing certificate. |

The names get the same checks a CSR's names get: each must be one of the account's (or organization's) verified domains or a subdomain of one (`400` otherwise, and `400` when no domain is verified), and an API key limited to domains may only use names under them (`403`). An API key limited to certificates cannot create one (`403`).

The certificate is created with status `awaiting_csr`, `rawCsr` and `parsedCsr` `null`, `requestedNames` set, `managedBy: "connector"` and `autoRenew: false`. Nothing is sent to the CA. It counts toward the total active certificate and monthly limits, but not the concurrent pending limit. A repeat of the same set of names within 15 minutes returns the original certificate, like a repeated CSR.

**Response** (201):
```json
{
  "id": 43,
  "status": "awaiting_csr"
}
```

The connector completes it with [`POST /certs/tls/:id/renew`](#post-certstlsidrenew) and a `csrPem` whose names equal `requestedNames`. Until then it can be deleted. See [CERTIFICATE_FLOW.md](CERTIFICATE_FLOW.md#pending-certificates) for the whole flow.

### GET /certs/tls

List all certificates for the current user (or organization).

### GET /certs/tls/:id

Get certificate details and status.

**Response:**
```json
{
  "id": 42,
  "status": "issued",
  "parsedCsr": {...},
  "crtPem": "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----",
  "expiresAt": "2026-06-25T10:00:00.000Z",
  "autoRenew": true,
  "renewalCount": 0,
  "managedBy": null,
  "renewAfter": "2026-05-26T10:00:00.000Z",
  "createdAt": "2026-03-27T10:00:00.000Z"
}
```

`managedBy` is `"connector"` when a customer-hosted connector renews the certificate (see [PATCH /certs/tls/:id](#patch-certstlsid)), otherwise `null`.

`requestedNames` is the list of names a [pending certificate](#pending-certificates) was created with, and stays set after the connector's CSR arrives. It is `null` for certificates requested with a CSR. While a certificate is `awaiting_csr`, `rawCsr` and `parsedCsr` are `null`, so read its names from `requestedNames`.

`renewAfter` (ISO 8601) is when the certificate will be renewed:

- **Connector-managed certificates:** the earlier of `expiresAt` minus the renewal window and the start of the CA's suggested window (`ariWindowStart`, see [ACME Renewal Information](CERTIFICATE_FLOW.md#acme-renewal-information-ari)), routine or early, since the connector follows the CA's suggestion. The renewal window is the owner's plan window but at least 30 days on every plan.
- **Other certificates:** `expiresAt` minus the plan's renewal window (Free: 5 days, paid plans: 30 days). `ariWindowStart` only counts, when it is earlier, once the CA has asked for early replacement (`ariReplacementRequestedAt` set), because that is the only time KrakenKey renews early. A routine ARI window does not move it.

After a failed renewal (`renewalFailedAt` set) it is never earlier than the next automatic attempt: 20 hours after the failure, or a quarter of the time left until expiry (or until the end of a CA early-replacement window) when that is sooner, but at least 2 hours after it.

It is computed on each read, and is `null` when the certificate has no expiry yet (not issued) or is revoked. For an `awaiting_csr` certificate it is the creation time: the certificate is due now. `GET /certs/tls` and `PATCH /certs/tls/:id` return the same two fields.

**After a failed renewal.** A renewal never removes the current certificate. If it fails while the current certificate is still valid, the status goes back to `issued` with the current `crtPem`, `chainPem` and `expiresAt` unchanged, `renewalFailedAt` (ISO 8601) set and the error in `failureReason`:

```json
{
  "id": 42,
  "status": "issued",
  "crtPem": "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----",
  "expiresAt": "2026-06-25T10:00:00.000Z",
  "failureReason": "CAA record for example.com prevents issuance",
  "renewalFailedAt": "2026-05-26T06:03:12.000Z",
  "renewAfter": "2026-05-27T02:03:12.000Z"
}
```

If the renewal used a new CSR, the CSR of the kept certificate is put back. Both fields are cleared when a renewal is requested again, and on revocation, so a client that renewed and then sees `issued` with `renewalFailedAt` set (and the same `crtPem` as before) knows the renewal failed. If the current certificate had already expired, the status is `failed` with no PEM, as for a failed issuance. See [Failed Renewals](CERTIFICATE_FLOW.md#failed-renewals).

`rawCsr` and internal fields are excluded from API responses.

### GET /certs/tls/:id/details

Get parsed certificate details (issuer, subject, key type/size, validity, fingerprint). Only available for `issued` certificates.

### GET /certs/tls/:id/chain

Get the full certificate chain: leaf certificate details, parsed intermediate CA entries, and the PEM-concatenated full chain. Only available for `issued` certificates.

**Response:**
```json
{
  "leafCert": {
    "serialNumber": "...",
    "issuer": "...",
    "subject": "...",
    "validFrom": "2026-05-14T10:00:00.000Z",
    "validTo": "2026-08-12T10:00:00.000Z",
    "keyType": "RSA",
    "keySize": 2048,
    "fingerprint": "..."
  },
  "intermediates": [
    {
      "serialNumber": "...",
      "issuer": "...",
      "subject": "...",
      "validFrom": "2026-01-01T00:00:00.000Z",
      "validTo": "2031-01-01T00:00:00.000Z",
      "fingerprint": "..."
    }
  ],
  "fullChainPem": "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----\n-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----"
}
```

Returns `400` if the certificate has not yet been issued.

### PATCH /certs/tls/:id

Update certificate metadata. Needs the `certs:renew` scope. Returns the updated certificate.

**Request:**
```json
{
  "autoRenew": false,
  "managedBy": "connector"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `autoRenew` | boolean | Turn KrakenKey's automatic renewal on or off. |
| `managedBy` | `"connector"` or `null` | `"connector"` hands renewal to a customer-hosted connector that keeps the private key and renews with a new CSR (see [renew](#post-certstlsidrenew)). KrakenKey then never renews the certificate on its own: the daily auto-renewal and ARI early replacement both skip it, whatever `autoRenew` says. Expiry warnings, `cert.expiring` and `cert.replacement_requested` alerts and ARI checks still run. `null` hands renewal back to KrakenKey. Any other value returns `400`. |

Other fields are ignored and never stored, the same as on every other route. In particular a `csrPem` here does not change the certificate's CSR; to renew with a new CSR, send it to [`POST /certs/tls/:id/renew`](#post-certstlsidrenew).

### POST /certs/tls/:id/renew

Manually queue a renewal for an `issued` certificate. Creates a new ACME order using the stored CSR, or a new one from the request body. By default the renewal always runs, whatever the expiry date, so it can be used to replace a certificate right away (for example after a key compromise).

A renewal replaces a certificate rather than adding one, so it doesn't count toward the total active or monthly certificate limits, and it is never refused for a plan limit. It does take one of the account's concurrent pending slots while it runs (pooled across an organization, shared with new requests). When they are all in use, the renewal waits: the response is `202` with `"queued": true`, the status is `renewing` and `renewalQueuedAt` is set on the certificate. Waiting renewals start on their own, oldest first, as earlier requests finish (within a minute of a slot freeing up), and `renewalQueuedAt` goes back to `null` when one starts. Nothing is sent to the CA while a renewal waits.

Rate limit category: `renewal`, its own allowance per tier (Free 10 an hour, Starter 30, Team 120, Business 300, Enterprise 600), separate from the `expensive` one used for issuance. `ifDue=true` requests count even when nothing is due. See [RATE_LIMITING.md](../../docs/RATE_LIMITING.md).

**Request body (optional):**
```json
{
  "csrPem": "-----BEGIN CERTIFICATE REQUEST-----\n...\n-----END CERTIFICATE REQUEST-----"
}
```

Without a body, the CSR stored at first issuance is used again, so the key stays the same. With `csrPem`, the certificate is renewed with that CSR, which lets a client that keeps its keys locally rotate the key on every renewal:

- The CSR gets the same checks as [POST /certs/tls](#post-certstls): PEM format, at most 10,000 characters, a valid signature, and an RSA (2048 bits or more) or ECDSA (P-256, P-384) key. A CSR that fails returns `400`. Domain verification is not checked again, the same as any renewal; the name rule below keeps the certificate on the names it already had.
- Its names (CN plus DNS SANs, lowercased, without duplicates, in any order) must equal the certificate's names. Otherwise the response is `400` with the message `CSR names must match the certificate`. To change names, request a new certificate.
- Once the renewal is accepted (started or waiting), the new CSR replaces the stored one, so the renewal, later renewals and a retry after a failed renewal use it. When `ifDue=true` skips the renewal, the stored CSR is left unchanged.

Scope (`certs:renew`), roles, API key limits and rate limit category are the same with or without a body.

**Completing a pending certificate.** For an `awaiting_csr` certificate (see [pending certificates](#pending-certificates)) the body is required: without `csrPem` the response is `400` `This certificate is waiting for a CSR`. The CSR gets the checks above, its names must equal `requestedNames` (same comparison, `400` `CSR names must match the certificate` otherwise), and they must still be under the account's verified domains. Then it is issued like a new request: the CSR is stored, the status goes `pending` -> `issuing` -> `issued`, a `cert.issued` alert is sent, and the concurrent pending and monthly limits apply, so a full account gets `402` here rather than a queued request (the certificate itself already holds its place in the total active and monthly counts). `ifDue=true` always treats it as due. `certs:renew` is enough, so an API key limited to that certificate (`allowedCertIds`) can complete it. If two requests race, one gets `409`.

```json
{
  "id": 43,
  "status": "pending",
  "skipped": false
}
```

**Restarting a failed certificate.** A `failed` certificate with `managedBy: "connector"` is issued again when `csrPem` is sent. The response is the one above, and the checks and plan limits are those of [retry](#post-certstlsidretry), but the new CSR is used: the connector no longer has the key of the one that failed. The names must equal the certificate's. `certs:renew` is enough. This works once an hour for each certificate; sooner gets `409` with the time from which it works again. While it keeps failing, the owner gets at most one failure email a day.

**Query parameters:**

| Name | Type | Default | Description |
|------|------|---------|-------------|
| `ifDue` | boolean | `false` | Only renew if the certificate is inside its plan's renewal window (Free: 5 days before expiry, paid plans: 30 days, the same window auto-renewal uses). A connector-managed certificate is due once its `renewAfter` has passed (at least 30 days before expiry, earlier when the CA's ARI window opens sooner), and only then, even when the CA has asked for early replacement. Only the string `true` turns it on. |

A certificate the CA has asked to replace early (`ariReplacementRequestedAt` set, see [ACME Renewal Information](CERTIFICATE_FLOW.md#acme-renewal-information-ari)) counts as due whatever the window.

Use `ifDue=true` when calling renew on a schedule (cron, systemd timer, CI): it renews once the certificate is due and does nothing on the other days, so no quota is used. A certificate with no recorded expiry is always renewed. The status and CSR checks run first either way, so a certificate that is not `issued` still returns `400`.

**Response `201` (renewal started):**
```json
{
  "id": 42,
  "status": "renewing",
  "skipped": false,
  "queued": false
}
```

**Response `202` (renewal accepted, waiting for a free concurrent pending slot):**
```json
{
  "id": 42,
  "status": "renewing",
  "skipped": false,
  "queued": true
}
```

Poll `GET /certs/tls/:id` either way: the status goes `renewing` -> `issued`. A new `crtPem` means the renewal succeeded; `renewalFailedAt` set (with the old `crtPem`) means it failed and the current certificate was kept. It ends `failed` only when the current certificate had already expired.

**Response `200` (`ifDue=true`, not due yet; nothing queued, status unchanged):**
```json
{
  "id": 42,
  "status": "issued",
  "skipped": true,
  "reason": "not_due",
  "expiresAt": "2026-12-20T09:15:00.000Z",
  "renewalWindowDays": 30
}
```

After a failed renewal, `ifDue=true` also skips as `not_due` until the next automatic attempt (see `renewAfter` above), and the response adds `retryAfter` (ISO 8601). A request without `ifDue` renews right away.

**Response `200` (`ifDue=true`, a renewal is already running or waiting; nothing changed):**
```json
{
  "id": 42,
  "status": "renewing",
  "skipped": true,
  "reason": "in_progress",
  "queued": true
}
```

**Errors:** `400` when the certificate is `pending`, `issuing`, `failed` (unless a connector restarts it, see above), `revoking` or `revoked`, has no stored CSR and none was sent, or the CSR is invalid or has other names; `404` when it doesn't exist or the API key can't see it; `409` when a renewal of it is already running or waiting (status `renewing`, without `ifDue`), when another request started one at the same moment, or when another request completed the `awaiting_csr` certificate, or when a connector restarted the `failed` certificate less than an hour ago; `402` only when completing an `awaiting_csr` certificate or restarting a `failed` one; `429` past the `renewal` rate limit.

A request whose job is lost (for example Redis lost its data, or the job stalled more often than the worker allows) doesn't stay in flight for good. After 30 minutes with no waiting, active or delayed job, a renewal is queued again, keeping its current certificate meanwhile, at most twice; the third time it loses its job it is stopped and recorded as a failed renewal (`issued` with `renewalFailedAt`, or `failed` once the certificate has expired). A new certificate goes to `failed` with a `failureReason` saying it was interrupted and the usual failure email, so `POST /certs/tls/:id/retry` works.

### POST /certs/tls/:id/retry

Retry issuance for a `failed` certificate. Re-queues the original CSR. Returns `201` with `{"id": 42, "status": "pending"}`; plan limits apply as for a new request. A scoped API key needs `certs:issue`.

For an `issued` certificate whose last renewal failed (`renewalFailedAt` set), retry renews it again, exactly like [`POST /certs/tls/:id/renew`](#post-certstlsidrenew) without a body: no plan limits, `201` with `{"id": 42, "status": "renewing", "queued": false}`, or `202` with `"queued": true` when it waits for a concurrent pending slot. A scoped API key needs `certs:renew`.

**Errors:** `400` when the certificate is neither `failed` nor `issued` with a failed renewal, or has no stored CSR; `403` when a scoped key lacks the scope for that retry; `409` when a renewal of it started meanwhile; `429` past the `expensive` rate limit.

### POST /certs/tls/:id/revoke

Revoke an issued certificate via ACME. Organization owners and admins can revoke any certificate of their organization; everyone else only their own (`404` otherwise). The certificate's owner gets the `cert.revoked` email and alert.

**Request:**
```json
{
  "reason": 1
}
```

`reason` is an optional RFC 5280 revocation code (0–10). Default: 0 (unspecified).

A certificate whose renewal is still waiting for a slot (status `renewing`, `renewalQueuedAt` set) can be revoked too: its current certificate is revoked and the waiting renewal is dropped. If the CA refuses the revocation (`500`), the waiting renewal stays queued at its place. Once a renewal has started, revoke returns `400` until it finishes. If the certificate changes state while the request runs (for example its waiting renewal starts, or another revoke wins), the response is `409`.

A certificate the CA has already revoked counts as revoked. If the API process stops in the middle of a revocation, the certificate stays `revoking` and the revocation is finished within about half an hour, with the same `reason`. After three failed attempts (or when the certificate has expired meanwhile) it goes back to `issued`, with the CA's answer in `failureReason`.

### DELETE /certs/tls/:id

Delete a certificate record. Only `failed`, `revoked` or `awaiting_csr` certificates can be deleted. A deleted certificate that had been issued still counts toward that month's limit.

### Certificate Status Values

| Status | Description |
|--------|-------------|
| `awaiting_csr` | Created from names; waiting for a connector's CSR. Not sent to the CA. |
| `pending` | CSR received, job queued |
| `issuing` | ACME workflow running |
| `issued` | Certificate issued successfully |
| `failed` | Failed after 3 retries |
| `renewing` | Renewal in progress |
| `revoking` | Revocation in progress |
| `revoked` | Certificate revoked |

---

## Billing

See [Billing](./BILLING.md) for full plan details and subscription lifecycle.

### POST /billing/checkout

Create a Stripe Checkout session. Returns a URL to redirect the user to.

**Request:**
```json
{
  "plan": "starter"
}
```

Valid plans: `starter`, `team`, `business`, `enterprise`

Returns `409 Conflict` when the user, or the organization they bill for, already has an `active`, `past_due`, `trialing` or `unpaid` subscription. Use `POST /billing/upgrade` or the billing portal to change plans.

### GET /billing/subscription

Get the current user's (or organization's) subscription.

While a payment has failed (`status: "past_due"`), `pastDueSince` is when the first payment failed and `graceEndsAt` is when the paid plan's limits stop applying unless the payment goes through (14 days later). Both are `null` otherwise.

### POST /billing/portal

Create a Stripe Customer Portal session for managing payment methods, invoices, and cancellation.

### POST /billing/upgrade/preview

Preview the prorated cost of upgrading.

**Request:**
```json
{
  "plan": "business"
}
```

**Response:**
```json
{
  "currentPlan": "team",
  "newPlan": "business",
  "proratedAmount": 4500,
  "currency": "usd"
}
```

### POST /billing/upgrade

Execute a subscription upgrade. Charges the prorated difference immediately.

### POST /billing/webhook

Stripe webhook endpoint. Verifies webhook signature and processes events. Not called by users directly.

---

## Organizations

See [Organizations](./ORGANIZATIONS.md) for full feature documentation.

All endpoints require authentication.

### POST /organizations

Create a new organization. Requires Team+ plan. The creating user becomes the owner.

**Request:**
```json
{
  "name": "My Team"
}
```

### GET /organizations/:id

The organization and its members, for any member. `PATCH /organizations/:id` returns the same.

```json
{
  "id": "0b9f...",
  "name": "Acme",
  "ownerId": "user-id",
  "status": "active",
  "createdAt": "2026-01-01T00:00:00.000Z",
  "members": [
    { "id": "user-id", "username": "ann", "email": "ann@example.com", "displayName": "Ann", "role": "owner" }
  ]
}
```

### POST /organizations/:id/members

Invite a user. Requires `owner` or `admin` role. Creates a pending invitation (7 days) and emails the user a link; they join only by accepting it there. `email` is matched to an account without regard to letter case. Inviting again sends a new link, and the previous one stops working. For a user who is already a member, only the role changes and no email is sent.

**Request:**
```json
{
  "email": "bob@example.com",
  "role": "member"
}
```

**Response (201):** `{ "status": "invited", "invitation": { ... } }` or `{ "status": "role_updated" }`. The emailed link is never in the response.

**Errors:** `404` when no account has this address. `409` when more than one account matches it, or the user is in another organization or has an active paid plan (one message for both). `402` when the organization has no free seat. `503` when the invitation email couldn't be sent or email isn't set up: nobody is invited, so try again later. When this was a second invitation, the first one is gone too.

### GET /organizations/invitations

The signed-in user's pending invitations: `[{ "id": "...", "expiresAt": "..." }]`. The organization, role and inviter are shown from the emailed link. Scope `account:read`.

### POST /organizations/invitations/view

The invitation an emailed link is for. Dashboard session only. The link is `https://<dashboard>/invitation#token=...`; send its token in the body.

**Request:** `{ "token": "..." }`

**Response (200):** the invitation, as in `GET /organizations/:id/invitations`. `404` when the token is unknown, expired, replaced or withdrawn, or for another user.

### POST /organizations/invitations/accept

Accept an invitation and join the organization, with the token from the emailed link. Dashboard session only. The token works once, only for the invited user.

**Request:** `{ "token": "..." }`

`404` as for `view`. `409` when already in an organization, with an active paid plan of your own, or when the organization is being dissolved; `402` when the organization has no free seat. `204` on success.

### POST /organizations/invitations/:invitationId/decline

Decline one of your invitations by its id. Needs no token. Dashboard session only. `204`.

### GET /organizations/:id/invitations

The organization's pending invitations. Requires `owner` or `admin` role. Scope `account:read`.

### DELETE /organizations/:id/invitations/:invitationId

Withdraw a pending invitation. Requires `owner` or `admin` role. Dashboard session only. `204`.

### DELETE /organizations/:id/members/:userId

Remove a member. Owners and admins can remove non-owners; members and viewers can only remove themselves (leave the organization), and get `403` for anyone else. The owner can't leave without transferring ownership first (`400`). The member keeps their domains and certificates, but the domains become unverified with a new verification code.

### GET /organizations/:id/change-impact

What a member leaving (`?change=member_leaves&userId=...`) or becoming a viewer (`?change=member_becomes_viewer&userId=...`), or deleting the organization (`?change=organization_deleted`), does to domains and certificates: `{ "change", "domains": ["example.com"], "certificates": 2, "connectorCertificates": [{ "certificateId", "name", "connectorName" }] }`. Dashboard session only. `403` when a member or viewer asks about someone else, or anyone but the owner about deleting. See [Organizations](./ORGANIZATIONS.md#preview-a-change).

### PATCH /organizations/:id

Update organization name. Requires `owner` or `admin` role.

### DELETE /organizations/:id

Delete organization. Owner only. Queues async dissolution.

### POST /organizations/:id/transfer-ownership

Transfer ownership to another member. Owner only.

**Request:**
```json
{
  "email": "bob@example.com"
}
```

### PATCH /organizations/:id/members/:userId

Update a member's role. Requires `owner` or `admin` role.

**Request:**
```json
{
  "role": "admin"
}
```

---

## Endpoints (Monitoring)

See [Endpoints](./ENDPOINTS.md) for full feature documentation.

All endpoints require authentication.

### POST /endpoints

Create a monitored endpoint. For a host and port you already monitor, it updates that endpoint's label and SNI and adds the given probes and regions instead; a new scan is requested only when the last request is older than the plan's scan interval.

**Request:**
```json
{
  "host": "api.example.com",
  "port": 443,
  "label": "Production API"
}
```

### GET /endpoints

List all monitored endpoints.

### GET /endpoints/results/latest

Get the latest result from each probe for all of your endpoints in one request: every endpoint `GET /endpoints` returns, your organization's included, and for an API key limited to specific domains only the hosts under them. Scope `endpoints:read`; counts as one read. Use it instead of calling `GET /endpoints/:id/results/latest` for each endpoint.

**Response (200):** a flat array of scan results, the same objects as `GET /endpoints/:id/results/latest`. Group them by `endpointId`; an endpoint that has not been scanned yet has none.

```json
[
  {
    "id": "0b8f6f0e-5a0c-4d0e-9a55-1f1f3f6f7a10",
    "endpointId": "7f1c1d1a-2f0b-4c59-8a3b-0d7a6f1f2b11",
    "probeId": "hosted-us-east-1",
    "host": "api.example.com",
    "port": 443,
    "connectionSuccess": true,
    "certDaysUntilExpiry": 61,
    "scannedAt": "2026-12-01T12:00:00.000Z",
    "...": "..."
  }
]
```

### GET /endpoints/:id

Get endpoint details.

### PATCH /endpoints/:id

Update endpoint settings: `sni`, `label`, `isActive`, `probeIds`, `hostedRegions`. `probeIds` and `hostedRegions` are whole lists: probes and regions missing from them are removed, new ones are added (new regions count toward the plan's limits), and the rest stays. An unknown probe id returns `400`. When any part is refused, nothing changes.

### DELETE /endpoints/:id

Delete an endpoint.

### POST /endpoints/:id/scan

Request an immediate scan.

### GET /endpoints/:id/results

Get paginated scan results.

### GET /endpoints/:id/results/latest

Get the latest result from each assigned probe.

### GET /endpoints/:id/results/export

Export results as CSV or JSON. Query parameter: `format=csv` or `format=json`.

### GET /endpoints/probes/mine

List available connected probes.

### POST /endpoints/:id/probes

Assign probes to an endpoint.

### DELETE /endpoints/:id/probes/:probeId

Unassign a probe.

### POST /endpoints/:id/regions

Add a hosted probe region.

### DELETE /endpoints/:id/regions/:region

Remove a hosted region.

---

## Connectors

A connector is an agent that runs on your own machines. It keeps private keys there, renews certificates with fresh CSRs, and installs them on local targets. It has no long-lived credential: it enrolls once with a single-use token, keeps an identity key pair (ECDSA P-384; Ed25519 for connectors enrolled before P-384 support), and signs a request for a short-lived API key whenever it needs one. See [Connector identity keys](#connector-identity-keys).

Connectors belong to the user who creates them, like API keys and GitHub trust policies. Active (not revoked) connectors are limited by plan and counted across the organization's members (Starter 1, Pro 5, Business 50, Enterprise unlimited); one more returns `402` with `code: "plan_limit_exceeded"` and a message naming the plan that raises the limit. See [Billing](./BILLING.md#per-plan-feature-limits).

| Method | Path | Auth | Rate limit | Description |
|--------|------|------|------------|-------------|
| GET | `/connectors` | JWT or key with `account:read` | read | List connectors, revoked ones included |
| GET | `/connectors/:id` | JWT or key with `account:read` | read | Get one connector with its deployments and config summary |
| GET | `/connectors/deployments?certificateId=` | JWT or key with `account:read` | read | Where one certificate is deployed |
| POST | `/connectors` | Dashboard session only | write | Create a connector and its enrollment token |
| POST | `/connectors/:id/enrollment-token` | Dashboard session only | write | New enrollment token for a connector that has not enrolled |
| PATCH | `/connectors/:id` | Dashboard session only | write | Change `name` or `clientLabel` |
| DELETE | `/connectors/:id` | Dashboard session only | write | Revoke the connector and its keys (`204`) |
| POST | `/connectors/enroll` | None (enrollment token in the body) | public-strict | Enroll with the token and a public key |
| POST | `/connectors/token` | None (signed body) | connector-token | Get an API key that lasts one hour |
| POST | `/connectors/rotate` | None (signed body) | public-strict | Replace the connector's public key |
| POST | `/connectors/report` | Key issued to a connector | connector-report | Report deployment status |
| PUT | `/connectors/config` | Key issued to a connector | connector-report | Share a read-only summary of the connector's config (`204`) |
| DELETE | `/connectors/config` | Key issued to a connector | connector-report | Clear the shared config summary (`204`) |

Enroll and rotate are limited to 10 requests per minute per IP each, token exchange to 60 per minute per IP (so a site with many connectors behind one address can restart them together), and reports and config summaries to 60 per hour per connector (each route counted separately). See [RATE_LIMITING.md](../../docs/RATE_LIMITING.md). A connector belonging to someone else returns `404`.

### Connector object

```json
{
  "id": "uuid",
  "name": "web-01",
  "clientLabel": "Acme Corp",
  "scopes": ["certs:read", "certs:renew"],
  "allowedCertIds": [42],
  "allowedDomainIds": null,
  "enrolledAt": "2026-10-10T14:00:00.000Z",
  "enrollmentTokenExpiresAt": null,
  "revokedAt": null,
  "lastSeenAt": "2026-10-10T15:00:00.000Z",
  "version": "0.2.0",
  "os": "linux",
  "arch": "amd64",
  "keyAlgorithm": "ecdsa-p384",
  "createdAt": "2026-10-10T13:55:00.000Z"
}
```

`keyAlgorithm` is the algorithm of the connector's identity key, `ecdsa-p384` or `ed25519`, and `null` until it enrolls. `lastSeenAt` is the last enrollment, key exchange, rotation or status report. `version`, `os` and `arch` are what the connector last sent. `GET /connectors/:id` adds `deployments`, every target the connector last reported (see [below](#post-connectorsreport)) for certificates the caller can still see: the owner's or their current organization's, and within an API key's certificate and domain restrictions. The list does not include deployments. Instead, each connector in `GET /connectors` has `deploymentSummary`: `{ "certificates": 2, "targets": 3, "failing": 1 }`, counted over the same deployments `GET /connectors/:id` would show the caller, where `failing` counts targets in `failed` or `rolled_back`.

`GET /connectors/:id` also adds `configSummary`, `configHash` and `configReportedAt`: the config summary the connector last shared (see [below](#put-connectorsconfig)), its hash and when it arrived, or `null` for all three when it has not shared one. The list does not include them.

### POST /connectors

```json
{
  "name": "web-01",
  "clientLabel": "Acme Corp",
  "scopes": ["certs:read", "certs:renew"],
  "allowedCertIds": [42],
  "allowedDomainIds": ["3f1c2b9e-..."]
}
```

- `name`: 1 to 64 characters. `clientLabel`: optional, 1 to 64 characters, for the customer or site the connector serves.
- `scopes`: `certs:read` and optionally `certs:renew`. `certs:read` is required.
- `allowedCertIds` and `allowedDomainIds` work as for [API keys](#api-key-scopes-and-restrictions), up to 50 each, and must belong to your account or organization. At least one of them must be set: there are no unrestricted connectors.

**Response `201`:**

```json
{
  "connector": { "...": "connector object" },
  "enrollmentToken": "kkce_...",
  "expiresAt": "2026-10-11T13:55:00.000Z"
}
```

`expiresAt` is when the token stops working. The connector object carries the same time in `enrollmentTokenExpiresAt` until the connector enrolls or is revoked; after that it is `null`.

The token is shown once. It is `kkce_` followed by 32 random bytes (base64url), stored only as an HMAC-SHA256 keyed with `KK_HMAC_SECRET`, works once, and expires after 24 hours. `name` and `clientLabel` may not contain control or invisible format characters (newlines, bidi overrides); `allowedCertIds` entries must fit a 32-bit integer.

### POST /connectors/:id/enrollment-token

Issues a new token for a connector that hasn't enrolled yet, for example because the first one expired. The previous token stops working. Returns `201` `{ "enrollmentToken": "kkce_...", "expiresAt": "..." }`, or `409` once the connector has enrolled or been revoked.

### PATCH /connectors/:id

```json
{
  "name": "web-02",
  "clientLabel": null,
  "scopes": ["certs:read"],
  "allowedCertIds": [42, 43],
  "allowedDomainIds": null
}
```

Every field is optional; send only what changes. `clientLabel: null` clears the label. `scopes`, `allowedCertIds` and `allowedDomainIds` get the same checks as at creation: scopes from `certs:read` and `certs:renew` with `certs:read` included, ids that belong to the account or its organization, and at least one of the two restrictions left after the change. A list replaces the current one; `[]` or `null` clears that restriction.

Changing scopes or either restriction revokes every live key the connector was issued, so its next key exchange carries the new limits (the connector's key pair is unchanged). Renaming doesn't touch keys. A revoked connector can't be changed (`409`).

### DELETE /connectors/:id

Revokes the connector: it can no longer enroll, get keys or rotate, and every key it was issued stops working at once. The connector stays listed with `revokedAt` set. Revoking a revoked connector returns `204` again.

### Connector identity keys

Two algorithms are accepted. The server stores the algorithm with the key at enrollment and rotation, and verifies every signed request with the stored algorithm only; a request can't pick another one.

| `keyAlgorithm` | Public key | Signature | Messages |
|----------------|------------|-----------|----------|
| `ecdsa-p384` | Standard base64 of the SubjectPublicKeyInfo DER, 120 bytes with an uncompressed point (160 characters, starting `MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAE`). The point must be on the curve and the encoding canonical | ECDSA with SHA-384, ASN.1 DER (`SEQUENCE { r, s }`, strict DER, 1 <= r, s < n), standard base64 | `V2`: the second line names the algorithm |
| `ed25519` | Standard base64 with padding (44 characters) of the raw 32 bytes, a canonical point outside the small-order subgroup; the eight small-order points (the identity and the all-zero key among them) are refused, since signatures under them can be forged | 64 bytes, standard base64 | `V1`, unchanged, so connectors already running keep working |

New connectors use `ecdsa-p384`. Ed25519 connectors move to P-384 by themselves: connector releases with P-384 support rotate their key the first time they start against an API that offers it (see [POST /connectors/token](#post-connectorstoken)). Rotations never go from P-384 back to Ed25519. Another algorithm (for example ML-DSA) can be added later as a new `keyAlgorithm` value with its own name on the V2 lines, without changing the routes.

`KK_CONNECTOR_ED25519_ALLOWED=false` stops accepting Ed25519 for enrollment and key exchange: both answer `403` with `code: "connector_key_algorithm_not_allowed"` and `keyAlgorithms` (the accepted algorithms, preferred first). The key exchange answers it only after the signature checks out, so nobody else learns it. Rotating an Ed25519 key to P-384 keeps working, so the remaining connectors can finish moving.

### POST /connectors/enroll

```json
{
  "token": "kkce_...",
  "keyAlgorithm": "ecdsa-p384",
  "publicKey": "<base64 of the P-384 SPKI DER>",
  "version": "0.2.0",
  "os": "linux",
  "arch": "amd64"
}
```

`keyAlgorithm` is `ecdsa-p384` or `ed25519`; when left out the key is read as Ed25519, as connectors from before it send it. `publicKey` follows the rules of that algorithm (see [Connector identity keys](#connector-identity-keys)); a key that doesn't match the named algorithm is a `400`. `version` (up to 64 characters), `os` and `arch` (up to 32) are printable ASCII without spaces. A malformed field, or a refused algorithm (`403`), does not use up the token.

**Response `200`:** `{ "connectorId": "uuid", "name": "web-01", "keyAlgorithm": "ecdsa-p384" }`

An API without P-384 support answers a P-384 enrollment with `400` (`publicKey must be the base64 of a 32-byte Ed25519 public key`) before looking at the token. The connector takes that as "not supported", logs a warning and enrolls with Ed25519 using the same token.

The token is consumed by a single conditional update, so of several requests with the same token exactly one succeeds. An unknown, expired, already used or replaced token, or one for a revoked connector, returns `401` `Invalid enrollment token` with no further detail.

### Signed requests

`/connectors/token` and `/connectors/rotate` carry a signature by the connector's identity key instead of a bearer token:

- `timestamp`: RFC 3339 UTC with second precision, `2026-10-10T14:00:00Z`. Refused when more than 300 seconds from the server's clock.
- `nonce`: base64url without padding of at least 16 random bytes, at most 64 characters. Each nonce works once per connector; used nonces are kept for 11 minutes (twice the allowed skew plus a minute), longer than any timestamp stays acceptable.
- `signature`: standard base64 of the signature over the UTF-8 message below, lines joined with `\n` and no trailing newline, in the format of the connector's stored algorithm.

Any failure (unknown, unenrolled or revoked connector, bad signature, stale timestamp, reused nonce) returns `401` `Invalid connector credentials`. Malformed fields return `400`. If the nonce store (Redis) is unavailable the request fails with `503` rather than skipping the replay check.

### POST /connectors/token

```json
{ "connectorId": "uuid", "timestamp": "2026-10-10T14:00:00Z", "nonce": "...", "signature": "..." }
```

Signed message, for an `ecdsa-p384` connector:

```
KRAKENKEY-CONNECTOR-TOKEN-V2
ecdsa-p384
<connectorId>
<timestamp>
<nonce>
```

and for an `ed25519` connector, as before:

```
KRAKENKEY-CONNECTOR-TOKEN-V1
<connectorId>
<timestamp>
<nonce>
```

**Response `200`:**

```json
{
  "apiKey": "kk_...",
  "expiresAt": "2026-10-10T15:00:00.000Z",
  "keyAlgorithm": "ed25519",
  "keyAlgorithms": ["ecdsa-p384", "ed25519"]
}
```

`keyAlgorithm` is the algorithm stored for the connector. `keyAlgorithms` lists the algorithms accepted for a new key, preferred first. This is how a connector learns that the API supports P-384: when its own key is not the first algorithm in the list that it supports, it rotates to that one. APIs from before P-384 send neither field.

The key lasts one hour and carries the connector's scopes, `allowedCertIds` and `allowedDomainIds`, enforced by the same guards as any other key. When those were changed while the request ran, the response is `409` and no key is issued; ask again. Like GitHub OIDC keys, it is not listed under `GET /auth/api-keys`, doesn't count toward the plan's key limit, and is deleted an hour after it expires.

### POST /connectors/rotate

```json
{
  "connectorId": "uuid",
  "newKeyAlgorithm": "ecdsa-p384",
  "newPublicKey": "...",
  "timestamp": "...",
  "nonce": "...",
  "signature": "...",
  "newKeySignature": "..."
}
```

When the new key or the current key is P-384, both keys sign this message: the **current** key in `signature` (verified with the stored algorithm) and the **new** key in `newKeySignature`, which proves the connector holds it:

```
KRAKENKEY-CONNECTOR-ROTATE-V2
<current keyAlgorithm>
<newKeyAlgorithm>
<connectorId>
<newPublicKey>
<timestamp>
<nonce>
```

An Ed25519 connector rotating to another Ed25519 key (no `newKeyAlgorithm`, as older connectors send it) signs with the current key only, over:

```
KRAKENKEY-CONNECTOR-ROTATE-V1
<connectorId>
<newPublicKey>
<timestamp>
<nonce>
```

Returns `204`. From then on only the new key is accepted, and every API key issued to the connector so far is revoked, so rotating after a suspected compromise of the host also cuts off any key taken from it. The connector gets a fresh key with the new key pair. `newPublicKey` must differ from the current key (`400`) and follows the rules of `newKeyAlgorithm` (default `ed25519`). A missing or wrong `newKeySignature` is the usual `401`. Rotating from P-384 to Ed25519 is a `400`, and rotating to Ed25519 while `KK_CONNECTOR_ED25519_ALLOWED=false` is a `403`.

A key issued to a connector that has been revoked or has expired gets `401` but does not count toward the failed-key lockout (10 failures in 15 minutes, per IPv4 address or IPv6 /64 network): it is a known key, not a guess, and many connectors at one site using their keys after a revocation must not lock that site's address out of API key auth. Failed `/connectors/token` and `/connectors/rotate` requests don't count toward it either.

### POST /connectors/report

Sent by the connector with a key from `POST /connectors/token`. Any other credential, including a full-access key or a dashboard session, gets `403`. Limited to 60 reports per hour per connector, counted separately from the owner's other API requests.

```json
{
  "version": "0.2.0",
  "os": "linux",
  "arch": "amd64",
  "certificates": [
    {
      "certificateId": 42,
      "targets": [
        {
          "label": "nginx-main",
          "state": "verified",
          "serial": "04a1b2...",
          "error": null,
          "updatedAt": "2026-10-10T14:00:00Z"
        }
      ]
    }
  ]
}
```

- `label`: `^[A-Za-z0-9._-]{1,64}$`, unique within a certificate.
- `state`: `pending`, `staged`, `activated`, `verified`, `activated_unverifiable`, `failed` or `rolled_back`.
- `serial`: optional, hex, at most 64 characters, stored lowercase. `error`: optional, at most 200 characters; control characters are replaced with spaces. `updatedAt`: RFC 3339 in UTC with a `Z` and a time part, seconds or fractional seconds (e.g. `2026-10-10T14:00:00.000Z`), when the target last changed. A value more than 5 minutes ahead of server time is a `400`.
- Up to 500 certificates, 50 targets each, each certificate once. Certificate ids beyond a 32-bit integer can't exist and come back in `rejectedCertificateIds`.
- The body may be up to 2 MB on this route, for requests with a `kk_` bearer token; other requests get the usual 100 kB. The key is checked after the body is read, so a made-up `kk_` token can still make the API read up to 2 MB before the `401`.

Every certificate must belong to the connector's owner or their organization and fall within the connector's `allowedCertIds` and `allowedDomainIds`. Certificates that don't are skipped (nothing about them is stored) and listed in the response; the rest of the report is stored.

Each report replaces what the connector said before about the certificates in it: targets are upserted, and targets it no longer lists for a certificate in the report are deleted. Certificates not in the report are left alone, and an empty `targets` list removes all of a certificate's targets. The connector's `lastSeenAt`, `version`, `os` and `arch` are updated, even when every certificate is skipped.

**Response `200`:**

```json
{ "accepted": 1, "rejectedCertificateIds": [43] }
```

`accepted` is the number of certificates stored. The only whole-report refusals are `400` for an invalid body and `403` when the bearer is not a key issued to a connector.

A target entering `failed` or `rolled_back` from any other state (or appearing in one) sends a `deploy.failed` alert, unless that target (connector, certificate, label) already alerted in the last 6 hours. The cooldown holds whatever the target does in between, including recovering, flapping, or being left out of a report and listed again. Reporting the same failure again, or moving between `failed` and `rolled_back`, never alerts. Channels get at most 20 `deploy.failed` alerts per report. The owner gets at most one `deploy.failed` email per connector per hour, listing up to 10 failures and the total; failures held back in that hour are counted in the next email. The cooldowns live in Redis and are shared by all API instances; if Redis is unavailable, no `deploy.failed` alert or email is sent.

### PUT /connectors/config

Sent by the connector with a key from `POST /connectors/token` (from connector 0.3.0): a read-only summary of what it is configured to do, shown on the connector's page in the dashboard. Any other credential gets `403`, like the report. Nothing in KrakenKey can change a connector's config; it lives on the connector's host. The connector builds the summary from an allowlist of known-safe settings, so commands, environment, file owners and modes, tags, cloud account ids, certificate ARNs and secrets are never sent. Setting `krakenkey.share_config: false` in the connector config stops it sharing and clears what is stored.

```json
{
  "hash": "<sha256 of the canonical summary, 64 lowercase hex>",
  "version": "0.3.0",
  "checkIntervalSeconds": 3600,
  "plugins": [
    { "name": "azure-keyvault", "version": "0.3.0", "source": "bundled" }
  ],
  "certificates": [
    {
      "certificateId": 42,
      "names": ["www.example.com"],
      "keyStore": {
        "plugin": "azure-keyvault",
        "keyType": "ecdsa-p256",
        "settings": { "vault": "kv-prod", "certificate_name": "www" }
      },
      "targets": [
        {
          "label": "nginx-main",
          "plugin": "file",
          "implicit": false,
          "runsCommand": true,
          "verify": { "host": "www.example.com", "port": 443, "skipChainValidation": false },
          "settings": { "dir": "/etc/nginx/certs", "fullchain": "site.pem", "key": "site.key" }
        }
      ]
    }
  ],
  "truncated": false
}
```

- `hash`: `^[0-9a-f]{64}$`. Opaque to KrakenKey: stored as sent and never recomputed.
- `version`: printable ASCII without spaces, at most 64 characters. `checkIntervalSeconds`: integer, 1 to 604800 (7 days), or `null`.
- `plugins`: up to 50. `name`: `^[A-Za-z0-9._-]{1,64}$`; `version`: at most 64 printable ASCII characters, or `null`; `source`: `bundled`, `data_dir`, `path` or `builtin`. Built-in plugins (`local`, `file`, `exec`) are listed with `source: "builtin"` and the connector's version; `path` plugins send `version: null`.
- `certificates`: up to 500. `certificateId`: integer, at least 1. `names`: up to 100, each at most 253 printable ASCII characters.
- `keyStore.plugin` and `targets[].plugin`: same rule as plugin names. `keyType`: at most 32 printable ASCII characters, or `null`.
- `targets`: up to 50 per certificate. `label`: `^[A-Za-z0-9._-]{1,64}$`. `implicit`: the connector added the target itself (for example a key store that is also a target). `runsCommand`: the target runs a command after deploying, or is the `exec` target.
- `verify`: `null` or `{ "host": string (at most 253) or null, "port": 1-65535 or null, "skipChainValidation": boolean }`. `port` can be `null` while `host` is set.
- `settings`: a flat object of at most 10 keys matching `^[a-z][a-z0-9_]{0,31}$`. Values are strings (at most 256 characters; control characters are replaced with spaces), booleans or finite numbers. Nested objects, lists and `null` values are a `400`.
- `truncated`: `true` when the connector cut anything to fit these limits: certificates, targets, plugins, names or long setting values.
- `null` for `plugins`, `certificates`, `names`, `targets` or `settings` is read as empty. Unknown fields are dropped.
- The body may be up to 2 MB, as for the report.

The summary replaces the previous one and updates `lastSeenAt`. Certificates outside the connector's restrictions are stored too; the dashboard points them out. **Response `204`**.

### DELETE /connectors/config

Same credential as `PUT`. Clears the stored summary, hash and time. **Response `204`**, also when nothing was stored.

### GET /connectors/deployments

`?certificateId=42` (required, a positive 32-bit integer). Returns the certificate's deployments across the user's connectors that are not revoked, for the certificate page's "Deployed to" column. Returns `[]` when the caller can't see the certificate (another account, an organization they left, or outside their API key's restrictions):

```json
[
  {
    "connectorId": "uuid",
    "connectorName": "web-01",
    "certificateId": 42,
    "label": "nginx-main",
    "state": "verified",
    "serial": "04a1b2...",
    "error": null,
    "updatedAt": "2026-10-10T14:00:00.000Z",
    "reportedAt": "2026-10-10T14:00:05.000Z"
  }
]
```

`updatedAt` is the connector's time for the last change on the target; `reportedAt` is when KrakenKey last received it.

### Connector alerts

- `deploy.failed`: as above. Details: `connectorId`, `connectorName`, `clientLabel`, `certificateId`, `label`, `state`, `error`, `serial`; the resource is the certificate. Microsoft Teams cards backslash-escape Markdown characters in these values, so text from a connector can't add links or formatting.
- `connector.stale`: an hourly job (at :45) finds enrolled, unrevoked connectors not seen for 24 hours and alerts once per connector. Any later contact (key exchange, rotation or report) re-arms it, so a connector that comes back and goes quiet again alerts again. Details: `connectorId`, `connectorName`, `clientLabel`, `lastSeenAt`, `version`; the resource is the connector. Emails are grouped, one per user per run.

Both are also email notifications, on by default, that can be turned off in Settings (`deploy_failed`, `connector_stale`). `connector_stale` also covers the email about certificates a connector stops renewing because an organization changed; there is no channel alert for that one.

---

## Notification Channels

Send alerts to Slack, Microsoft Teams or your own HTTPS endpoint, alongside the existing emails. Channels belong to the signed-in user. Each user can have up to 10.

| Method | Path | Scope | Rate limit | Description |
|--------|------|-------|------------|-------------|
| GET | `/notifications/channels` | `account:read` | read | List channels |
| POST | `/notifications/channels` | `account:write` | write | Add a channel |
| PATCH | `/notifications/channels/:id` | `account:write` | write | Change `name`, `url`, `events` or `enabled` |
| DELETE | `/notifications/channels/:id` | `account:write` | write | Delete a channel (`204`) |
| POST | `/notifications/channels/:id/test` | `account:write` | expensive | Send a `test` alert now and report the result |
| POST | `/notifications/channels/:id/rotate-secret` | `account:write` | write | New webhook signing secret (webhook channels only) |

A channel that belongs to someone else returns `404`. API keys limited to specific domains or certificates can list channels but get `403` on the write routes, because a channel receives alerts for the whole account.

### Channel types and URLs

| `type` | Accepted URL |
|--------|--------------|
| `slack` | A Slack incoming webhook: `https://hooks.slack.com/services/...` |
| `teams` | A Teams **Workflows** webhook (Power Automate "When a Teams webhook request is received"): https, host ending in `.logic.azure.com`, `.powerplatform.com`, `.environment.api.powerplatform.com` or `.webhook.office.com`. Microsoft has retired Office 365 connectors, so their `outlook.office.com/webhook/...` URLs are not accepted. |
| `webhook` | Any `https` URL whose host resolves only to public addresses. Any port is fine. URLs with a username or password, `localhost`, and private, loopback, link-local or IPv4-mapped private addresses are rejected. The host is checked again on every delivery. |

URLs and webhook secrets are stored encrypted (AES-256-GCM, key derived from `KK_HMAC_SECRET`). Responses only include `urlMasked`, for example `https://hooks.slack.com/…a1B2`.

### Events

| Event | Sent when |
|-------|-----------|
| `cert.issued` | A new certificate was issued |
| `cert.renewed` | A certificate was renewed |
| `cert.failed` | Issuance or renewal failed after all retries |
| `cert.expiring` | The daily expiry check found a certificate inside its plan's renewal window, whoever renews it. Daily until it expires; with auto-renewal off on the first day of the window and 14, 7, 3, 2, 1 and 0 days before expiry |
| `cert.revoked` | A certificate was revoked |
| `cert.replacement_requested` | The CA asked for early replacement (ACME ARI) |
| `domain.verification_failed` | A verified domain failed its daily TXT re-check: the record is gone (`reason: TXT verification record not found`), or DNS lookups for it got no answer on 3 daily checks in a row (`reason` says it could not be checked, `dnsError` has the last DNS error code) |
| `endpoint.scan_failed` | A monitored endpoint started failing: connection error, incomplete or untrusted chain, or expired certificate. Sent when a probe's result changes from healthy (or no previous result) to failing, not on every failing scan. |
| `deploy.failed` | A connector reported a target entering `failed` or `rolled_back` (see [Connector alerts](#connector-alerts)) |
| `connector.stale` | A connector has not been seen for 24 hours; once per outage |

When `events` is left out, a new channel subscribes to everything except `cert.issued` and `cert.renewed`.

### POST /notifications/channels

**Request:**
```json
{
  "type": "webhook",
  "name": "SIEM",
  "url": "https://hooks.example.com/krakenkey",
  "events": ["cert.failed", "cert.expiring", "endpoint.scan_failed"]
}
```

**Response (201):**
```json
{
  "id": "3f0c9a4e-8d1b-4c55-9a8e-2b7d1c0e6f11",
  "type": "webhook",
  "name": "SIEM",
  "urlMasked": "https://hooks.example.com/…okey",
  "events": ["cert.failed", "cert.expiring", "endpoint.scan_failed"],
  "enabled": true,
  "hasSecret": true,
  "lastDeliveryAt": null,
  "lastDeliveryStatus": null,
  "lastError": null,
  "createdAt": "2026-10-05T12:00:00.000Z",
  "updatedAt": "2026-10-05T12:00:00.000Z",
  "secret": "whsec_6vQ2..."
}
```

`secret` is only present for webhook channels and only in this response. Store it now; it cannot be read back. Use `rotate-secret` to get a new one, which also returns it once and replaces the old one immediately.

### POST /notifications/channels/:id/test

Sends a `test` event right away (no queue, no retries) and records the outcome on the channel.

```json
{ "ok": false, "status": 404, "error": "HTTP 404" }
```

### Delivery

Alerts are queued on the `notifications` BullMQ queue, one job per channel. Each delivery is a `POST` with a 10 second timeout. Redirects are not followed. Network errors, timeouts, `408`, `429` and `5xx` are retried up to 5 attempts with exponential backoff starting at 30 seconds. Any other non-2xx status is recorded as failed and not retried. Every attempt updates `lastDeliveryAt`, `lastDeliveryStatus` (`ok` or `failed`) and `lastError`.

### Webhook payload

```http
POST /krakenkey HTTP/1.1
Content-Type: application/json
User-Agent: KrakenKey-Webhooks/1
X-KrakenKey-Event: cert.expiring
X-KrakenKey-Delivery: 9b2e6f0a-41c7-4d8e-a1f3-6c0d2b7e9a55
X-KrakenKey-Signature: t=1759665600,v1=5f1c...e9

{
  "id": "9b2e6f0a-41c7-4d8e-a1f3-6c0d2b7e9a55",
  "type": "cert.expiring",
  "createdAt": "2026-10-05T06:00:01.000Z",
  "data": {
    "title": "Certificate expiring soon",
    "subject": "api.example.com",
    "resource": { "type": "certificate", "id": 42 },
    "details": {
      "certificateId": 42,
      "expiresAt": "2026-10-10T00:00:00.000Z",
      "daysUntilExpiry": 5
    },
    "url": "https://app.krakenkey.io/dashboard/certificates"
  }
}
```

`id` is unique per delivery and repeats across retries of the same delivery, so you can use it to drop duplicates. `data.resource` is `null` for `test` events. `data.details` varies by event.

### Verifying the signature

`X-KrakenKey-Signature` is `t=<unix seconds>,v1=<hex>`, where `<hex>` is HMAC-SHA256 of `<t>.<raw request body>` keyed with the full secret string (including `whsec_`). Compute it over the raw bytes before parsing the JSON, compare in constant time, and reject old timestamps to stop replays.

```js
const crypto = require('node:crypto');

function verifyKrakenKey(rawBody, header, secret, toleranceSec = 300) {
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=')));
  const t = Number(parts.t);
  if (!t || Math.abs(Date.now() / 1000 - t) > toleranceSec) return false;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${t}.${rawBody}`)
    .digest('hex');
  const given = Buffer.from(parts.v1 ?? '', 'hex');
  const want = Buffer.from(expected, 'hex');
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

// Express: app.post('/krakenkey', express.raw({ type: 'application/json' }), (req, res) => {
//   if (!verifyKrakenKey(req.body.toString('utf8'), req.get('X-KrakenKey-Signature'), process.env.KK_WEBHOOK_SECRET))
//     return res.sendStatus(401);
//   ...
// });
```

---

## Reports

Portfolio TLS reports: scan a list of hosts once and get expiry, issuer, hostname coverage, chain problems and reachability for each, sorted by what needs attention first. Owner only: another account's report returns `404`, also for organization members. API keys limited to specific domains or certificates get `403` on every report route.

### POST /reports

Create a report. Scope: `account:write`. Rate limit category: expensive.

**Request:**
```json
{
  "name": "Client sites",
  "hosts": ["example.com", "shop.example.com", "api.example.com:8443"]
}
```

- `hosts`: one hostname per entry, optionally with `:port` (default `443`). A pasted URL such as `https://example.com/login` is reduced to its host and port. Entries are lowercased and duplicates (same host and port) dropped.
- IP addresses, single-label names (`localhost`), wildcards and internal suffixes (`.local`, `.internal`, `.lan`, `.home.arpa`) are refused with `400`; `message` lists every rejected entry. Names that resolve to a private or internal address are refused at scan time and show up as a critical host.
- Plan limit, counted after dedupe: Free 25 hosts per report, paid plans 250. Over the limit returns `403` with `code: "plan_limit_exceeded"`, `limit`, `current` and `plan`.

Returns the report with `status: "pending"`. Hosts are scanned in the background, five at a time with a 20 second limit each, through the same scanner as `POST /public-scan`. Status moves `pending` -> `running` -> `complete` (or `failed`), and each host is stored as soon as it finishes, so poll `GET /reports/:id`.

### GET /reports

List your reports (newest first, up to 100). Scope: `account:read`. Each item has `id`, `name`, `status`, `hostCount`, `completedCount`, `counts` (`critical`, `warning`, `notice`, `ok`), `share` (`{ expiresAt, createdAt }` or `null`), `createdAt`, `completedAt` and `expiresAt`. No per-host results.

### GET /reports/:id

Full report. Scope: `account:read`.

```json
{
  "id": "1f0c...",
  "name": "Client sites",
  "status": "complete",
  "hostCount": 3,
  "completedCount": 3,
  "share": null,
  "createdAt": "2026-10-05T10:00:00.000Z",
  "completedAt": "2026-10-05T10:00:41.000Z",
  "expiresAt": "2027-01-03T10:00:00.000Z",
  "summary": {
    "totalHosts": 3,
    "scannedHosts": 3,
    "counts": { "critical": 1, "warning": 0, "notice": 1, "ok": 1 },
    "issuers": [{ "issuer": "Let's Encrypt", "count": 2 }],
    "letsEncryptHosts": 2,
    "earliestExpiry": { "host": "shop.example.com", "port": 443, "notAfter": "2026-10-28T09:12:00Z", "daysLeft": 22 }
  },
  "hosts": [
    {
      "host": "api.example.com",
      "port": 8443,
      "status": "complete",
      "severity": "critical",
      "problems": [{ "code": "unreachable", "severity": "critical", "message": "Could not connect: connection refused" }],
      "reachable": false,
      "daysLeft": null,
      "issuerName": null,
      "letsEncrypt": null
    }
  ]
}
```

Each host also carries `tlsVersion`, `notAfter`, `issuer` (full DN), `subject`, `sans`, `hostnameCovered`, `trusted`, `chainDepth`, `keyType`, `keySize`, `error` and `scannedAt`. Hosts are sorted by severity, then fewest days left, then hostname. Hosts not scanned yet have `severity: null` and sort last.

| Severity | Problems |
|----------|----------|
| `critical` | unreachable or scan failed, no certificate, expired, hostname not covered by any SAN (a wildcard covers exactly one label), untrusted chain, server sends no intermediates |
| `warning` | expires within 14 days, TLS older than 1.2, RSA key under 2048 bits or EC key under 256 bits |
| `notice` | expires within 30 days |
| `ok` | none of the above |

### GET /reports/:id/export?format=csv

Download the report as CSV (sorted like the report). Scope: `account:read`. `format` defaults to `csv`; any other value returns `400`. Columns: `host, port, severity, status, reachable, days_left, not_after, issuer, lets_encrypt, tls_version, key, hostname_covered, trusted, problems`. Cells that start with `=`, `+`, `-` or `@` are prefixed with `'` so spreadsheets do not run them as formulas.

### DELETE /reports/:id

Delete a report, its results and its share link. Scope: `account:write`. Returns `204`.

### POST /reports/:id/share

Create a read-only share link. Scope: `account:write`. Replaces any existing link, so the old one stops working.

```json
{
  "url": "https://app.krakenkey.io/r/3q2-7wEh...",
  "token": "3q2-7wEh...",
  "expiresAt": "2026-11-04T10:05:00.000Z"
}
```

The token is 32 random bytes, base64url encoded. Only its SHA-256 hash is stored, so the link is shown once; create a new one to get it again. Links expire 30 days after creation.

### DELETE /reports/:id/share

Revoke the share link of one of your reports. Open to organization viewers too. Scope: `account:write`. Returns `204`.

### GET /public/reports/:token

The shared report. No authentication; rate limited per IP (public category). Returns `name`, `status`, `hostCount`, `completedCount`, `createdAt`, `completedAt`, `shareExpiresAt`, `summary` and `hosts`, with no report id, owner or account details. Unknown, revoked and expired tokens all return `404`. Responses carry `Cache-Control: no-store` and `X-Robots-Tag: noindex, nofollow`.

### GET /public/reports/:token/export?format=csv

CSV download of a shared report, same rules as above.

### Retention

Reports are deleted 90 days after creation by a daily job at 03:30, which also clears expired share links.

---

## Users

Admin-only endpoints except where noted.

### GET /users

List all users. Admin only.

### GET /users/:id

Get a user. Accessible to the user themselves or admins.

### PATCH /users/:id

Update a user. Accessible to the user themselves or admins. Only an admin can change `email` (`403` otherwise): the address comes from the sign-in provider, which verified it.

### DELETE /users/:id

Delete a user account. Cascades: revokes every certificate that is still valid (also one that is being renewed), deletes domains, anonymizes feedback, deletes API keys. The sign-in account (email address, password, authenticators) is deleted shortly after.

Accessible to the user themselves or admins.

---

## Rate Limiting

Rate limits are applied per IP address, per user, and per API key. Limits vary by endpoint category. When rate limited, the API returns `429 Too Many Requests` with a `Retry-After` header.

---

## CSR Format Requirements

- **Format**: PEM with 64-character lines
- **Key types**: RSA (min 2048-bit, recommended 4096) or ECDSA (P-256, P-384)
- **Signature**: Must be self-signed with the corresponding private key
- **Domains**: CN and/or SANs — all must be verified in your account
- **Max size**: 10,000 characters, at most 100 names
- **Wildcards**: Supported (e.g. `*.example.com`) — requires base domain verification

See [Certificate Flow](./CERTIFICATE_FLOW.md) for CSR generation examples.
