# Certificate Issuance Flow

End-to-end walkthrough of how KrakenKey processes certificate requests, from CSR submission through ACME issuance to automated renewal.

## Certificate Lifecycle

```
  submit names (connector)
                 │
                 ▼
          ┌──────────────┐
          │ awaiting_csr │  (no CSR yet, nothing sent to the CA)
          └──────┬───────┘
                 │  connector sends its CSR (renew)
                 │
             submit CSR
                 │
                 ▼
            ┌─────────┐
            │ pending  │
            └────┬─────┘
                 │  BullMQ job picked up
                 ▼
            ┌─────────┐
            │ issuing  │──── ACME DNS-01 challenge ────┐
            └────┬─────┘                               │
                 │                                     │
           success │                              failure (after 3 retries)
                 │                                     │
                 ▼                                     ▼
            ┌─────────┐                          ┌──────────┐
            │ issued   │                          │  failed  │
            └────┬─────┘                          └──────────┘
                 │                                     │
        expiring │ (auto-renew)               retry │ (manual)
                 ▼                                     │
            ┌──────────┐                               │
            │ renewing  │◄─────────────────────────────┘
            └────┬──────┘
                 │  success: new certificate
                 │  failure: current certificate kept,
                 │           renewalFailedAt set
                 ▼
            ┌─────────┐
            │ issued   │  (renewed, or renewal failed)
            └────┬─────┘
                 │
          revoke │ (manual)
                 ▼
            ┌──────────┐
            │ revoking  │
            └────┬──────┘
                 │
                 ▼
            ┌─────────┐
            │ revoked  │
            └──────────┘
```

### Status Values

| Status | Description |
|--------|-------------|
| `awaiting_csr` | Created from names for a connector; waiting for its CSR. Nothing sent to the CA yet. See [Pending Certificates](#pending-certificates) |
| `pending` | CSR received, validated, and queued for processing |
| `issuing` | ACME workflow actively running (order created, challenges in progress) |
| `issued` | Certificate successfully issued and stored. When `renewalFailedAt` is set, its last renewal failed and the current certificate is still in place; see [Failed Renewals](#failed-renewals) |
| `failed` | Issuance failed after 3 retry attempts, or a renewal failed after the certificate had already expired |
| `renewing` | Renewal in progress, or waiting for a free concurrent pending slot (`renewalQueuedAt` set) |
| `revoking` | Revocation request sent to ACME CA |
| `revoked` | Certificate successfully revoked |

---

## Step 1: Generate a CSR

Before submitting to KrakenKey, generate a Certificate Signing Request using OpenSSL.

### Single Domain

```bash
# Generate private key
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:4096 -out domain.key

# Generate CSR
openssl req -new -key domain.key -out domain.csr \
  -subj "/CN=example.com"
```

### Multiple Domains (SANs)

```bash
# Generate private key
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:4096 -out domain.key

# Generate CSR with Subject Alternative Names
openssl req -new -key domain.key -out domain.csr \
  -subj "/CN=example.com" \
  -addext "subjectAltName=DNS:example.com,DNS:www.example.com,DNS:api.example.com"
```

### Wildcard Certificate

```bash
openssl req -new -key domain.key -out domain.csr \
  -subj "/CN=*.example.com" \
  -addext "subjectAltName=DNS:*.example.com,DNS:example.com"
```

### ECDSA Key (Alternative to RSA)

```bash
# Generate ECDSA key (P-256 or P-384)
openssl ecparam -genkey -name prime256v1 -out domain.key

# Generate CSR
openssl req -new -key domain.key -out domain.csr \
  -subj "/CN=example.com"
```

### CSR Requirements

| Requirement | Details |
|-------------|---------|
| Format | PEM-encoded, 64-character line width |
| Key types | RSA (min 2048-bit, recommended 4096) or ECDSA (P-256, P-384) |
| Signature | CSR must be self-signed with the corresponding private key |
| Max size | 10,000 characters |
| Names | At most 100 (CN + SANs), Let's Encrypt's own limit per certificate |
| Subject | At most one Common Name (CN) |
| Extensions | At most one extension request, no extension repeated, and subjectAltName entries must be DNS names (no IP addresses, emails or URIs) |
| Domains | All domains in the CSR (CN + SANs) must be verified in your account, when the certificate is requested and again on every issuance, renewal and retry |

---

## Step 2: Verify Domain Ownership

Every domain in the CSR must be verified before a certificate can be issued. See the [Domain Verification Guide](../../docs/DOMAIN_VERIFICATION_GUIDE.md) for full instructions.

**Key points:**
- Add a DNS TXT record with the verification code provided by KrakenKey
- Parent domain verification covers subdomains (verifying `example.com` authorizes `sub.example.com`)
- Wildcard certificates require the base domain to be verified
- TXT records must remain in DNS — a daily cron job at 02:00 UTC re-verifies all domains

---

## Step 3: Submit the CSR

### Via API

```bash
# Read CSR file content
CSR_PEM=$(cat domain.csr)

# Submit CSR
curl -X POST https://api.example.com/certs/tls \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"csrPem\": \"$CSR_PEM\"}"
```

**Response:**

```json
{
  "id": 42,
  "status": "pending",
  "parsedCsr": {
    "subject": [{"shortName": "CN", "value": "example.com"}],
    "extensions": [{"name": "subjectAltName", "altNames": [{"type": 2, "value": "example.com"}]}],
    "publicKeyLength": 4096
  },
  "createdAt": "2026-03-27T10:00:00.000Z"
}
```

### What Happens on Submission

1. **CSR Validation** — Signature verified, key strength checked, PEM format normalized
2. **Domain Authorization** — All domains in the CSR checked against user's verified domains
3. **Plan Limits** — Concurrent pending, total active, and monthly certificate quotas enforced
4. **Job Queued** — A `tlsCertIssuance` job is added to the BullMQ queue
5. **Status: `pending`** — Certificate record created in database

---

## Step 4: ACME Issuance (Background)

The BullMQ job processor handles issuance asynchronously:

```
┌──────────────┐     ┌──────────────┐     ┌──────────────────┐
│  Check CNAME │────▶│  Create ACME │────▶│  Create DNS      │
│  Delegation  │     │    Order     │     │  TXT Records     │
└──────────────┘     └──────────────┘     └────────┬─────────┘
                                                   │
                                          15 attempts × 10s
                                                   │
                                                   ▼
┌──────────────┐     ┌──────────────┐     ┌──────────────────┐
│  Finalize    │◄────│  Complete    │◄────│  Wait for DNS    │
│    Order     │     │  Challenges  │     │  Propagation     │
└──────┬───────┘     └──────────────┘     └──────────────────┘
       │
       ▼
┌──────────────┐
│  Store Cert  │
│  in DB       │
└──────┬───────┘
       │
       ▼
  Clean up DNS records
  Send success email
  Update metrics
```

### DNS-01 Challenge Process

1. **Challenge delegation checked** for every domain in the CSR, before any order is created (see [Challenge delegation precheck](#challenge-delegation-precheck) below)
2. **ACME order created** with Let's Encrypt for all domains in the CSR
3. **A TXT record is created for every domain** the CA hasn't already validated, all of them before the next step:
   - Record name: `_acme-challenge.{domain}` (dots flattened to dashes in the hostname)
   - Record value: ACME challenge token
   - TTL: 60 seconds
   - Zone: The configured `KK_ACME_AUTH_ZONE_DOMAIN`
4. **DNS propagation polling**: Up to 15 attempts at 10-second intervals, until every record is visible, then one 30-second cooldown for the whole order
5. **Challenges completed** with the ACME server, then their results are awaited
6. **Order finalized** with the original CSR
7. **Certificate PEM** retrieved and stored
8. **DNS TXT records cleaned up**: each challenge removes only its own value, so other orders publishing at the same record keep theirs

A value whose order never cleaned it up (the worker died mid-order, for example during a redeploy, or the cleanup failed) is removed by `ChallengeRecordSweeperService`, hourly at :50. It removes values in the auth zone that look like a key authorization (43 base64url characters), are at least an hour old (Cloudflare's `created_on`; on Route53, which keeps no creation time, the first run that saw the value, stored in `acme_challenge_txt_seen`) and are not at the record of a certificate that is `pending`, `issuing` or a started `renewing`. It cleans at most 100 records a run. Removal goes through the DNS strategy, so on Route53 it is the same compare-and-swap batch an order uses.

So a certificate with many names takes about as long as one with a single name.

### Requests Running at Once

Each API process runs five jobs at a time (`ISSUANCE_CONCURRENCY`). A job takes about a minute and spends nearly all of it waiting for DNS and the CA. The number follows from Let's Encrypt's limit on new orders for KrakenKey's one ACME account (300 per 3 hours, refilled at 100 an hour; renewals that name the certificate they replace are exempt), not from CPU or memory.

A job that has just been picked up gives its slot back, and is looked at again 10 seconds later, while a job picked up before it (in any API process)

- is for a certificate with a name in common. The CA answers two orders for the same names with one shared order, so running both would make them remove each other's TXT value; or
- is one of two already running for the same account, organizations counted as one (`MAX_RUNNING_PER_ACCOUNT`), so one account with many requests can't take every slot.

Waiting this way uses none of the job's attempts, and the certificate stays `pending` or `renewing`.

When the CA answers a request with a rate limit, the job waits up to two minutes for it to clear. A longer limit, such as too many certificates for the same names, fails the job at once with the CA's message.

### Challenge delegation precheck

KrakenKey answers DNS-01 challenges from its own auth zone (`KK_ACME_AUTH_ZONE_DOMAIN`), so the customer delegates the challenge name to us once with a CNAME:

```
_acme-challenge.example.com.  CNAME  example-com.acme.krakenkey.io.
```

Dots in the customer domain are flattened to dashes to build the target, matching the record the DNS strategies write. A wildcard request (`*.example.com`) is checked against the base domain, since both share one `_acme-challenge` name.

Without that CNAME the CA can never see the TXT record we publish. Before this check existed, such a request still looked healthy on our side: the propagation poll queries the record in our own auth zone through `KK_ACME_DNS_RESOLVERS`, so it found the TXT value, waited out the 30-second cooldown and asked the CA to validate. The CA, following `_acme-challenge.<domain>` from the customer's zone, found nothing and failed the challenge with an opaque error, after the order had already counted against Let's Encrypt's rate limits. The precheck runs **before** the ACME client is even initialized, so a misconfigured domain costs nothing at the CA.

Resolution behavior:

- The **system resolver** is used, not `KK_ACME_DNS_RESOLVERS`. Those resolvers are authoritative for our own zone and may not answer recursive queries for customer domains.
- CNAME chains are followed for up to **5 hops**, and stop early once the expected target is reached. Each lookup uses a 5-second timeout with 2 tries.
- Only a **missing or mismatched** CNAME fails the job. Any other resolver condition — timeout, `SERVFAIL`, refusal — is logged as a warning and issuance proceeds, so a flaky resolver never blocks a correctly configured domain.

Both failure messages are actionable and name the exact record to create. Abbreviated here; the full text also tells the customer to request the certificate again once the record is fixed:

| Condition | Message |
|-----------|---------|
| No CNAME at `_acme-challenge.<domain>` | `ACME challenge delegation missing: no CNAME found at … Create a CNAME record from … to …` |
| CNAME points elsewhere | `ACME challenge delegation mismatch: … points to …, expected …` |

Both are classified as **permanent** failures by the issuance processor. Only the customer can fix them, so the job fails on the first attempt instead of using its retries. See [Retry Policy](#retry-policy).

### Retry Policy

| Setting | Value |
|---------|-------|
| Attempts | 3 (the first try plus 2 retries) |
| Backoff | Exponential (5-second base delay) |
| Retry delays | ~5s, then ~10s |

If the last attempt of a new certificate fails, the certificate status is set to `failed`, the error message is stored in `failureReason` (truncated to 2,000 characters) and a failure notification email is sent. `failureReason` is returned by `GET /certs/tls` and `GET /certs/tls/:id`, shown on the dashboard, and cleared when the next attempt starts. A renewal that fails keeps the current certificate instead; see [Failed Renewals](#failed-renewals).

Some failures are classified as **permanent** and skip retries entirely: an invalid CSR, a malformed ACME key authorization, a missing or mismatched challenge delegation, a CA policy refusal (including CAA), a deactivated ACME account, or a CA rate limit. Retrying the first group would produce the same result every time while delaying the customer's failure notification. CA rate limits last hours to days, far longer than the seconds-scale backoff, so they fail fast too and the customer can retry once the limit clears. Any of these fails the job on the first attempt. The patterns are listed in `PERMANENT_FAILURE_PATTERNS` in `backend/src/certs/tls/processors/tls-crt-issuer.processor.ts`; add to that list when introducing an error that only the customer can resolve.

---

## Step 5: Retrieve the Certificate

### Poll for Status

```bash
curl https://api.example.com/certs/tls/42 \
  -H "Authorization: Bearer $API_KEY"
```

**Response (issued):**

```json
{
  "id": 42,
  "status": "issued",
  "crtPem": "-----BEGIN CERTIFICATE-----\nMIIE...\n-----END CERTIFICATE-----\n",
  "parsedCsr": { ... },
  "expiresAt": "2026-06-25T10:00:00.000Z",
  "autoRenew": true,
  "renewalCount": 0,
  "createdAt": "2026-03-27T10:00:00.000Z"
}
```

### Get Certificate Details

```bash
curl https://api.example.com/certs/tls/42/details \
  -H "Authorization: Bearer $API_KEY"
```

Returns parsed certificate information including issuer, subject, key type/size, validity period, and fingerprint.

---

## Auto-Renewal

KrakenKey automatically monitors and renews certificates.

### How It Works

- **CertMonitorService** runs daily at **06:00 UTC**
- Finds all `issued` certificates with `autoRenew: true` that are expiring within the renewal window
- Queues renewal jobs to the `tlsCertRenewal` BullMQ queue
- Sends an expiry warning email and a `cert.expiring` alert for every certificate inside the plan's renewal window, whoever is supposed to renew it. The email says who that is: KrakenKey, a connector, or nobody, because auto-renewal is paused (a Starter owner hasn't confirmed it in six months) or off for the certificate
- Warns once a day until the certificate expires. With auto-renewal off, only on the first day of the window and 14, 7, 3, 2, 1 and 0 days before expiry. On the day the "auto-renewal is paused" email goes out, the owner doesn't get a second email for each certificate; the alert is still sent
- Runs once even when two API processes are up (a blue/green deploy, or more than one replica): the first to claim `cron-lock:cert-monitor:<hour>` in Redis runs it. The ARI, domain re-verification and activation reminder jobs use the same lock. A run that crashes is not repeated in the same hour; the next scheduled run picks up what it missed
- Connector-managed certificates (`managedBy: "connector"`) get the warning but are never renewed here; see [Connector-Managed Certificates](#connector-managed-certificates)

### Renewal Queue

Each renewal, automatic or through the API, first claims the certificate with one conditional update (`issued` -> `renewing`). Two callers racing for the same certificate can't both win, so only one renewal and one ACME order are queued.

A renewal never fails because of a plan limit. It does take one of the account's concurrent pending slots while it runs, the same slots new requests use (pooled across an organization). When they are all in use, the renewal waits with `renewalQueuedAt` set and nothing sent to the CA, and a waiting renewal doesn't hold a slot. Waiting renewals start oldest first: when an issuance or renewal job finishes, and from a sweep that runs every minute. A Postgres advisory lock per account keeps two API processes from starting more than the account has room for.

So an account with many certificates due at once, for example after a CA asks for early replacement through ARI, renews all of them, a few at a time.

While a renewal runs or waits, `POST /certs/tls/:id/renew` answers `409`, or `200` with `"skipped": true, "reason": "in_progress"` when called with `?ifDue=true`, so a daily timer doesn't fail. A certificate whose renewal is still waiting can be revoked; the waiting renewal is dropped. The daily expiry check keeps sending the expiry warning and `cert.expiring` alert for a certificate that is renewing or waiting inside its warning window, since the renewal may not finish in time.

**Lost jobs.** Each request handed to the worker records `inFlightSince`, and its job carries that value as a fencing token: the worker only acts on a job whose token still matches the certificate and whose certificate is in the state the job was queued for, and drops any other (a duplicate, or a job left over from a start that was rolled back). The sweep that starts waiting renewals also looks, every minute, for certificates in flight for more than 30 minutes with no waiting, active or delayed job (BullMQ fails a job that stalls too often without telling the worker, and Redis can lose its data). A renewal goes back into the queue (it keeps its current certificate meanwhile, whether or not its job had started); a new certificate goes to `failed` with a `failureReason` saying it was interrupted (and a `cert.failed` alert), so it can be retried. Certificates already in flight before this was added have no `inFlightSince`; the first sweep gives them one and judges them 30 minutes later. A job's final failure that couldn't record itself (for example the database was down) is cleaned up the same way from the worker's `failed` event. A recovered request that ends failed gets the usual failure email, alert and metric. A renewal is queued again at most twice; the third time it loses its job (`recoveryCount`) it is not queued again, so a request that keeps crashing its worker doesn't send an order every half hour: it becomes a [failed renewal](#failed-renewals) that keeps its certificate, or `failed` if that certificate has expired. The job's final write is conditional too: it only lands while the certificate still has the job's processing status and token, so a job that stalled and was replaced can't overwrite the newer result.

### Failed Renewals

A renewal never removes the current certificate. `crtPem`, `chainPem` and `expiresAt` stay as they are while the renewal runs or waits, and are only replaced when the new certificate is issued.

If the renewal fails after its retries (or loses its job a third time) while the current certificate is still valid:

- The status goes back to `issued`, with `renewalFailedAt` set and the error in `failureReason`. `GET /certs/tls/:id`, `/chain` and `/details` keep returning the current certificate, so the CLI, the GitHub Action, the connector and Terraform can still download it.
- The owner gets a "renewal failed" email (same preference as the issuance failure email), at most one per certificate per 24 hours (`renewalFailedEmailAt`), since close to expiry a failing renewal is retried every few hours. Alert channels subscribed to `cert.failed` get it on every failure, with `renewal: true` and `currentCertificateExpiresAt`. A renewal that ends `failed` because the certificate expired is always emailed.
- Expiry warnings and `cert.expiring` alerts continue, and ARI checks continue on the current certificate.
- If the renewal used a new CSR, the CSR the current certificate was issued with is put back (`rawCsr`, `parsedCsr`), so a later automatic renewal or retry never issues a certificate for a key the client may have thrown away. The new CSR is kept only when the renewal succeeds. Connector-managed certificates work the same way: the connector still holds the key of the certificate it deployed and sends a CSR for a fresh key on its next renewal.
- The next automatic attempt is not before `renewalRetryAt`: 20 hours after the failure, or a quarter of the time left until the deadline when that is sooner, but at least 2 hours. The deadline is the expiry, or the end of the CA's window when the CA asked for early replacement and that comes first. With weeks left that means about one attempt a day; with a day left, every 6 hours. An hourly job (`CertMonitorService.retryFailedRenewals`) renews such certificates again once that time has passed and they are due (inside the plan's renewal window, or past the start of an early-replacement window; free-plan confirmation applies). A failed manual renewal before the window is left for the daily check once the certificate is due. `renewAfter` is never earlier than the retry time, so a connector waits too, and `renew?ifDue=true` answers `200` with `"skipped": true, "reason": "not_due"` and `retryAfter` until then. A renewal requested without `ifDue`, or `POST /certs/tls/:id/retry`, runs right away.
- A failure that keeps the certificate counts toward the recovery limit only through lost jobs: an automatic renewal keeps `recoveryCount`, and only a successful renewal or a renewal a user asks for (renew or retry) starts it over, so a renewal that keeps losing its job isn't queued again every day.
- Revoking the certificate clears `renewalFailedAt` and `failureReason`.
- Requesting a renewal again clears `renewalFailedAt` and `failureReason`. A client that renewed and then sees `issued` with `renewalFailedAt` set (and its old `crtPem`) knows that renewal failed.

If the current certificate has already expired when the renewal fails, the certificate goes to `failed` with no PEM, as a failed issuance does, and is retried with `POST /certs/tls/:id/retry`.

### Renewal Windows

| Plan | Renewal Window |
|------|---------------|
| Starter (`free`) | 10 days before expiry |
| Pro, Business, Enterprise | 30 days before expiry |

### ACME Renewal Information (ARI)

The renewal windows above decide normal timing. KrakenKey also asks the CA for its suggested renewal window ([RFC 9773](https://www.rfc-editor.org/rfc/rfc9773)) so it can replace a certificate early when the CA asks, for example before a mass revocation.

- **AriMonitorService** runs hourly. For each `issued` certificate with `autoRenew: true` or `managedBy: "connector"` whose next check is due, it computes the certificate's ARI identifier (`base64url(AKI).base64url(serial)`), fetches `GET <renewalInfo>/<id>` from the ACME directory (no account needed), and stores `ariWindowStart`, `ariWindowEnd` and `ariExplanationUrl`. The next check follows the CA's `Retry-After`, clamped to 1-24 hours (default 6 hours); a certificate the CA has no info for is checked again after 24 hours, and a failed request after 6 hours.
- The window only pulls a renewal earlier when the CA asks for **early replacement**:
  - the window moved more than a day earlier than the one seen at the previous check (what a CA does before revoking in bulk), or
  - the first window seen starts in the first half of the certificate's lifetime (a normal Let's Encrypt window starts about two thirds in), or
  - the CA sent an `explanationURL`.
- Then `ariReplacementRequestedAt` is set and the certificate is renewed as soon as the CA's window opens, whatever the plan's renewal window. Free-plan owners still need a current auto-renewal confirmation. `renew?ifDue=true` also treats such a certificate as due. Connector-managed certificates are not renewed here; the owner gets the `cert.replacement_requested` alert and the connector sees the earlier window through `renewAfter`.
- A normal window (Let's Encrypt suggests renewing about 30 days before expiry for a 90-day certificate) changes nothing: the free plan still renews 10 days before expiry and paid plans 30 days before.
- Every renewal order sends `replaces: <ARI identifier of the old certificate>` so the CA links the two. If the CA refuses it (for example the certificate was already replaced), the order is retried without it.
- Issuing a new certificate stores its identifier and clears the old window. Set `KK_ACME_ARI=false` to turn the checks off; `replaces` is still sent.

### Connector-Managed Certificates

A customer-hosted connector can renew a certificate itself, so the private key never leaves the customer's machine and is replaced on every renewal. It marks the certificate with `PATCH /certs/tls/:id` and `{"managedBy": "connector"}`. From then on:

- KrakenKey never renews the certificate on its own. The daily auto-renewal and ARI early replacement skip it, whatever `autoRenew` says.
- Expiry warnings and `cert.expiring` alerts still fire inside the plan's renewal window, and `cert.replacement_requested` when the CA asks for early replacement, so the owner hears about a connector that stopped renewing. The free-plan confirmation below does not apply to them.
- ARI checks still run and store the CA's window.
- The certificate's `renewAfter` tells the connector when to renew: the earlier of `expiresAt` minus the renewal window and `ariWindowStart`, whether the CA's window is routine or an early-replacement request, since the connector follows the CA's suggestion (RFC 9773). For these certificates the window is the plan's window but at least 30 days, so on the Free plan too they are renewed 30 days before expiry at the latest.
- For certificates KrakenKey renews, `renewAfter` is `expiresAt` minus the plan window, and only moves to `ariWindowStart` once `ariReplacementRequestedAt` is set, matching when the server actually renews.
- The connector renews with `POST /certs/tls/:id/renew` and a body of `{"csrPem": "..."}` holding a CSR for a new key with the same names. The new CSR replaces the stored one. `?ifDue=true` treats the certificate as due once `renewAfter` has passed.

- A certificate that ends `failed` (a first issuance that failed, or a renewal that failed after the certificate had expired) is requested again by the connector: `POST /certs/tls/:id/renew` with a new CSR issues it like a retry would, once an hour at most. So fixing the cause, such as a missing CNAME, is enough.

`{"managedBy": null}` hands renewal back to KrakenKey, which then renews with the last CSR it stored.

### Pending Certificates

A connector can also issue a certificate the first time, so even the first key never leaves the customer's machine. Since the key doesn't exist yet when the certificate is set up in the dashboard, the certificate is created from its names instead of a CSR:

1. `POST /certs/tls` with `{"names": ["example.com", "www.example.com"], "managedBy": "connector"}` (instead of `csrPem`). The names get the same checks a CSR's names get: verified domains, and the domain limits of the API key used. The certificate is created with status `awaiting_csr`, no CSR (`rawCsr` and `parsedCsr` are `null`), `requestedNames` set, `managedBy: "connector"` and `autoRenew: false`. Nothing is queued and nothing goes to the CA.
2. The connector is given access to that certificate, for example with an API key limited to it (`allowedCertIds`, scopes `certs:read` and `certs:renew`). It sees the certificate as due: `renewAfter` is the creation time.
3. The connector generates a key, builds a CSR for exactly the `requestedNames` (CN plus DNS SANs, any order and case) and sends it to `POST /certs/tls/:id/renew` as `{"csrPem": "..."}`. Without a CSR the response is `400` `This certificate is waiting for a CSR`; with different names it is `400` `CSR names must match the certificate`. The names are checked against the verified domains again, in case one lost its verification meanwhile.
4. The CSR is stored and the certificate is issued like a new request: `pending` -> `issuing` -> `issued` through the issuance queue, with the usual `cert.issued` email and alert, or `failed` with a `failureReason` (and the connector requests it again with a new CSR). From then on it is an ordinary [connector-managed certificate](#connector-managed-certificates).

Limits: an `awaiting_csr` certificate counts toward the total active certificate limit and, since it is created that month, the monthly limit. It does not count toward concurrent pending requests, because nothing is in flight. When the connector completes it, the concurrent pending limit applies, and the certificate is not counted twice for the other two.

While it waits, the auto-renewal, ARI and expiry jobs skip it (they only look at `issued` certificates), it can't be revoked or retried, and it can be deleted with `DELETE /certs/tls/:id`. The dashboard lists it by its requested names with the status "Awaiting CSR".

### Free Tier Confirmation

Free tier users must confirm auto-renewal every 6 months by calling:

```bash
curl -X POST https://api.example.com/auth/confirm-auto-renewal \
  -H "Authorization: Bearer $API_KEY"
```

If not confirmed within 6 months, auto-renewal is paused until re-confirmed.

### Manual Renewal

```bash
curl -X POST https://api.example.com/certs/tls/42/renew \
  -H "Authorization: Bearer $API_KEY"
```

A manual renewal always runs. It doesn't count toward the total active or monthly certificate limits, and past the concurrent pending limit it waits (`202`, `"queued": true`) instead of failing; see [Renewal Queue](#renewal-queue). Without a body it reuses the stored CSR (the same key); send `{"csrPem": "..."}` to renew with a new CSR for the same names. To renew from a scheduled job without re-issuing every day, add `?ifDue=true`: the request only renews once the certificate is inside the renewal window above, and otherwise returns `200` with `"skipped": true` and queues nothing. See [API_REFERENCE.md](API_REFERENCE.md#post-certstlsidrenew).

### Disabling Auto-Renewal

```bash
curl -X PATCH https://api.example.com/certs/tls/42 \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"autoRenew": false}'
```

---

## Revocation

Revoke a certificate when the private key is compromised or the certificate is no longer needed.

```bash
curl -X POST https://api.example.com/certs/tls/42/revoke \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"reason": 1}'
```

### RFC 5280 Revocation Reason Codes

| Code | Reason |
|------|--------|
| 0 | Unspecified |
| 1 | Key compromise |
| 2 | CA compromise |
| 3 | Affiliation changed |
| 4 | Superseded |
| 5 | Cessation of operation |
| 9 | Privilege withdrawn |
| 10 | AA compromise |

The answer from the CA decides the result. One it has already revoked, for example because the CA did so itself, counts as revoked too. If the API process stops half way, the certificate stays `revoking`; the every-minute sweep asks the CA again after 30 minutes, at most three times, and puts the certificate back to `issued` with a `failureReason` if that doesn't work.

Revoked and failed certificates can be deleted from your account:

```bash
curl -X DELETE https://api.example.com/certs/tls/42 \
  -H "Authorization: Bearer $API_KEY"
```

Only certificates in `failed` or `revoked` status can be deleted.

---

## Retrying Failed Certificates

If issuance failed (e.g. DNS propagation timeout), you can retry:

```bash
curl -X POST https://api.example.com/certs/tls/42/retry \
  -H "Authorization: Bearer $API_KEY"
```

This re-queues the original CSR for another issuance attempt. For a [pending certificate](#pending-certificates) that failed, that is the CSR the connector sent, whose key the connector may have thrown away; leave the retry to the connector if one runs for it.

On an `issued` certificate whose last renewal failed (`renewalFailedAt` set), retry renews it again instead, exactly like `POST /certs/tls/:id/renew`: status `renewing`, no plan limits, and `202` with `"queued": true` when it waits for a concurrent pending slot. A scoped API key needs `certs:issue` to retry a failed issuance and `certs:renew` to retry a failed renewal.

---

## Plan Limits

Certificate operations are subject to plan-based quotas:

| Limit | Starter (`free`) | Pro | Business | Enterprise |
|-------|------------------|-----|----------|------------|
| Certificates per month | 5 | 100 | 1,000 | Custom |
| Active certificates | 10 | 150 | 1,000 | Custom |
| Concurrent pending | 2 | 10 | 50 | Custom |

The monthly count takes every certificate created since the first of the month (UTC). Deleting one that was issued doesn't lower it (`certificate_usage` keeps the count); deleting a request that never got a certificate does.

Active certificates are `issued` ones plus [pending certificates](#pending-certificates) still `awaiting_csr`.

See [Billing](./BILLING.md) for full plan details.
