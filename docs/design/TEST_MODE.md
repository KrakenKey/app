# Test mode: design

Status: proposal, not built. Issue: [#159](https://github.com/KrakenKey/app/issues/159).

## Goal

Customers can try their automation (CLI, CI, Terraform, connector) against the production API without using up certificates, the CA's rate limits, or adding names to Certificate Transparency logs. A test key works like a live key; only the certificates differ: they come from Let's Encrypt's staging environment, which browsers don't trust.

Going live means swapping the key. Commands, domains and DNS records stay the same.

## Decisions

| Question | Decision | Why |
|---|---|---|
| Separate environment or a mode? | A mode on the production API | Domain verification and the `_acme-challenge` CNAME are shared, so there is nothing to set up twice |
| What carries the mode? | The credential. A dashboard session names it in the request | A header or flag could be forgotten in a script, and a test would then issue a real certificate |
| Can a certificate change mode? | No | A staging certificate can't become trusted; a new one has to be issued anyway |
| Does it cover monitoring? | No | Scanning has no quota problem. An endpoint that serves a test certificate correctly shows as untrusted |
| Alerts | Channels get them, marked as test. Emails are not sent | People test their webhooks; nobody wants expiry emails about test certificates |
| ARI | Works, against the staging directory | Staging has a `renewalInfo` endpoint |

## Data

A `mode` column (`live` or `test`, not null, default `live`) on:

- `tls_crt`
- `user_api_key`
- `connector` and the GitHub OIDC trust policy, which pass it on to the short-lived keys they are issued

Existing rows become `live`. The mode is set at creation and never updated.

Test keys start with `kk_test_`. The prefix is for people and secret scanners; the API always reads the mode from the database row. Existing checks for `kk_` keep working because the prefix still starts with it.

## Access

The mode is one more limit of a key, next to scopes, domains and certificates, so it belongs in `ApiKeyAccessService`:

- `canUseCert` returns false when the certificate's mode differs from the key's. Everything else follows from it: lists are filtered, and a certificate of the other mode answers `404`.
- `isRestricted` must be true for every test key **and** for every live key of an account that has test certificates. The simplest correct form is to filter by mode always, in the query, and not only for restricted keys.
- `allowedCertIds` may only name certificates of the key's own mode.

Dashboard sessions see both modes. `GET /certs/tls` takes `?mode=`, and `POST /certs/tls` takes `mode` in the body from a session only. With an API key, a `mode` in the body that differs from the key's is a `400`, not ignored.

Renew, retry, revoke and delete use the mode of the certificate.

A test key may do everything else its scopes allow, such as adding a domain or an endpoint. Those are real and count toward the plan.

## Issuing

- `resolveAcmeDirectoryUrl(config, mode)` returns the staging directory for `test`. The issuer (`issue`, `revoke`) and `AriService` pass the certificate's mode. Where the installation itself runs on staging (`KK_ACME_STAGING`), both modes use it.
- The ACME account key is shared. ACME requests are signed for one URL and nonce, so a request to staging can't be replayed against production. No new secret is needed.
- Test jobs go to their own queue, `tlsCertIssuanceTest`, with one job at a time. Test traffic then can't delay a live renewal.
- The challenge records of a live and a test order for the same name can exist at the same time: they are created and removed by value.
- Repeating a CSR within 15 minutes returns the earlier certificate. That lookup must include the mode, or a live request returns a test certificate.

**The one mistake that matters** is a test certificate where a live one was expected. Two checks guard against it. The issuer compares the issuer name of what the CA returned with the mode before storing it (staging issuers contain `(STAGING)`), and the API returns `mode` with every certificate.

## Limits

Test certificates never count toward the monthly, active or concurrent limits, in `enforceCertLimits`, `startQueuedRenewals` and the dashboard's usage numbers. They have their own:

| | Starter | Pro | Business |
|---|---|---|---|
| Test certificates a month | 10 | 100 | 500 |
| Active test certificates | 5 | 25 | 100 |
| In flight | 1 | 2 | 5 |

Test certificates are deleted 7 days after they expire or are revoked. Test keys count toward the API key limit.

Rate limits are shared with live requests: a test loop that runs wild should hit them.

## Renewal

Automatic renewal runs for test certificates too, since it is what people want to try. But a new certificate isn't due for two months, so `renew --if-due` could not be tested. For test certificates only:

`POST /certs/tls/:id/simulate-due` marks the certificate as due, the way an early replacement request from the CA does (`ariReplacementRequestedAt`). The connector, `--if-due` and the scheduled jobs then act on it as they would in earnest.

## Clients

| Client | Change |
|---|---|
| CLI | Shows `test` in lists and details; prints a note after issuing. No new flag |
| cert-action, Terraform provider | A `mode` output. No new input |
| Connector | Reads the mode from its token. For a test certificate, its check of the deployed certificate accepts an untrusted chain and still compares the serial number |
| Dashboard | A Test badge on certificates, keys, connectors and trust policies, a filter on the certificate list, and a warning on the details page |

## What must not change

- Milestones and the operator's reports: a test certificate is not a "first certificate".
- `GET /certs/tls` with an existing key returns exactly what it did.
- Account deletion revokes live certificates only; test certificates are just deleted.

## Steps

Each can ship on its own; nothing is visible to customers before step 3.

1. Column, mode in every certificate query, directory by mode, limits. A test pins the list of queries on `tls_crt` so a new one has to say how it treats the mode.
2. Test keys, the separate queue, `simulate-due`, clean-up job.
3. Dashboard, documentation, agent tool definitions.
4. Connectors and GitHub OIDC trust policies.
5. CLI, cert-action, Terraform provider.

The end-to-end suite then issues with a test key on production, which it can do as often as needed. Today it can renew one real certificate three times a week.

## Open

- **Which plans get it.** The issue proposes paid plans only. The table above gives Starter a small budget: trying the automation is part of evaluating KrakenKey, and it costs nothing but queue time.
- **The numbers in the limits table.**
