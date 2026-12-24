# Rate Limiting

The KrakenKey API applies tier-aware rate limits through a global NestJS guard. Limits vary by **subscription tier** and by **request category**, so a single numeric "requests per minute" figure does not describe the behavior.

Implementation lives in `backend/src/throttler/`.

---

## Limits by tier and category

| Tier | Public | Reads | Writes | Expensive | Renewals |
|------|--------|-------|--------|-----------|----------|
| free (Starter) | 30/min | 60/min | 20/min | 5/hr | 10/hr |
| pro | 60/min | 300/min | 60/min | 30/hr | 120/hr |
| business | 120/min | 600/min | 120/min | 60/hr | 300/hr |
| enterprise | 120/min | 1000/min | 200/min | 100/hr | 600/hr |

Source of truth: `backend/src/throttler/config/rate-limit-tiers.config.ts` (renewal numbers in `RENEWAL_LIMITS_PER_HOUR`). Update the table above and the one in the KrakenKey monorepo's `AGENTS.md` whenever that file changes.

Each limit applies **per route**, not across the API. See [Tracking key](#tracking-key).

`PUBLIC` routes are always limited per IP at the `free` row; the guard doesn't look at the token there. The higher Public values for paid tiers are currently unused.

**Renewals** (`POST /certs/tls/:id/renew`) have their own allowance instead of the expensive one. A renewal replaces a certificate, so it can't grow an account, and renewals are often driven by daily timers (CI jobs, the CLI with `--if-due`, connectors) that fire together across all of an account's certificates. Each tier's number is at least twice its expensive allowance and lets an account at its plan's total active certificate limit renew everything within a few hours of clustered requests: the free plan's 10 certificates in one hour, Pro's 150 in under two, Business's 1000 in under four. `ifDue=true` requests count even when nothing is due. The number of ACME orders running at once is capped separately by the plan's concurrent pending limit: renewals past it wait their turn instead of failing (see [CERTIFICATE_FLOW.md](../backend/docs/CERTIFICATE_FLOW.md#renewal-queue)). Completing an `awaiting_csr` certificate goes through the same route and the same allowance, but it is still a new certificate, so the monthly and concurrent pending limits refuse it with `402` when reached.

Three connector categories use the same limit on every tier:

| Category | Limit | Tracked by | Routes |
|----------|-------|-----------|--------|
| `public-strict` | 10/min | client IP | `POST /connectors/enroll`, `POST /connectors/rotate` |
| `connector-token` | 60/min | client IP | `POST /connectors/token` |
| `connector-report` | 60/hr | connector | `POST /connectors/report`, `PUT /connectors/config`, `DELETE /connectors/config` (each its own bucket) |

Why these numbers:

- **Enroll and rotate** happen once per connector install and rarely after, so 10 a minute per address is plenty and keeps token guessing (pointless against 256-bit tokens anyway) and junk traffic cheap to absorb.
- **Token exchange** happens about once an hour per connector (keys last an hour). An MSP can run up to 50 connectors behind one NAT address, and after a power cut or a host image update they all restart and ask for a key within the same minute. 60 a minute per address lets all 50 through with room for retries, while each request still costs a forger a valid signature by the connector's identity key, so a higher limit doesn't weaken anything.
- **Reports** are counted per connector, keyed by the connector behind the `kk_` key (`connector:<id>`), not against the owner's write bucket, so one busy connector can't use up the owner's other API requests and 50 connectors don't share one budget. A connector reports after each step of a deployment run (pending, staged, activated, verified) plus a periodic check-in, which fits in 60 an hour with headroom. A key that isn't a connector's (the route refuses it with `403`) is tracked by IP.

---

## Categories

Defined in `interfaces/rate-limit-category.enum.ts`:

| Category | Enum value | Covers |
|----------|-----------|--------|
| `public` | `PUBLIC` | Unauthenticated endpoints: `/`, `/health`, the login, registration and OAuth callback routes under `/auth`, `POST /public-scan` |
| `public-strict` | `PUBLIC_STRICT` | Unauthenticated connector credential exchanges: `POST /connectors/enroll`, `POST /connectors/rotate` |
| `connector-token` | `CONNECTOR_TOKEN` | `POST /connectors/token` |
| `connector-report` | `CONNECTOR_REPORT` | `POST /connectors/report`, `PUT /connectors/config`, `DELETE /connectors/config` |
| `read` | `AUTHENTICATED_READ` | Authenticated reads: list domains, view certificates, endpoint history |
| `write` | `AUTHENTICATED_WRITE` | Authenticated mutations: create domain, delete certificate, update endpoint |
| `expensive` | `EXPENSIVE` | Resource-heavy operations: certificate issuance, retry, revocation, domain verification |
| `renewal` | `RENEWAL` | `POST /certs/tls/:id/renew` |

`AuthController` is `PUBLIC` at the class level, but its authenticated routes (profile, API keys, `confirm-auto-renewal`) override that with `AUTHENTICATED_READ` or `AUTHENTICATED_WRITE`.

A route declares its category with `@RateLimitCategoryDecorator()`, read from the handler first and then the controller:

```ts
import { RateLimitCategoryDecorator } from '../throttler/decorators/rate-limit-category.decorator';
import { RateLimitCategory } from '../throttler/interfaces/rate-limit-category.enum';

@Post()
@RateLimitCategoryDecorator(RateLimitCategory.EXPENSIVE)
create(@Request() req: RequestWithUser, @Body() createTlsCrtDto: CreateTlsCrtDto) { /* ... */ }
```

**Undecorated routes fall back to an inference from the HTTP method**: `GET`, `HEAD` and `OPTIONS` are treated as `read`, and everything else as `write`. A new expensive endpoint that forgets the decorator is therefore limited as an ordinary write, so decorate expensive handlers explicitly.

---

## Tier resolution

`TierAwareThrottlerGuard` resolves the caller's tier per request via the `TIER_RESOLVER` token, bound to `SubscriptionTierResolver` (`backend/src/billing/services/subscription-tier-resolver.service.ts`), which delegates to `BillingService.resolveUserTier()`.

If the billing lookup throws, `SubscriptionTierResolver` logs a warning and returns `free`, the most restrictive tier. The guard has its own catch with the same fallback, but the resolver never rethrows, so in practice it is not reached. Either way, a billing or database outage tightens limits rather than removing them.

> `DefaultTierResolver` in `throttler/services/` returns `free` unconditionally and is **not** wired in `throttler.module.ts`. It exists as a drop-in for environments without billing.

---

## Tracking key

`getTracker()` keys buckets by identity where it can, and by IP otherwise:

| Caller | Tracker |
|--------|---------|
| Bearer JWT that verifies, non-`PUBLIC` route | `user:<sub>` |
| Bearer JWT that doesn't verify (bad signature, other issuer, expired) | client IP |
| Bearer JWT, `PUBLIC` route | client IP |
| API key (`Bearer kk_...`), non-`PUBLIC` route | `user:<owner id>` |
| Unknown, expired or locked-out API key | client IP |
| Service key (`Bearer kk_svc_...`) | client IP |
| Unauthenticated | client IP |

The guard does not override `generateKey()`, so the library default applies: the stored key is a hash of the controller name, the handler name and the tracker. **Every route has its own bucket.** A free-tier user gets 5 issuances per hour *and* 10 renewals per hour *and* 5 domain verifications per hour, and being blocked on one route does not block the others.

Details that matter when changing this code:

- **The guard runs as `APP_GUARD`, before the auth guards**, so it verifies a session JWT itself before keying by its `sub`. `SessionUserResolverService` (`backend/src/auth/services/session-user-resolver.service.ts`) checks the RS256 signature against Authentik's JWKS, the issuer and the expiry, as `JwtStrategy` does, and caches a verified token in process for up to 5 minutes (never past its `exp`). A token that doesn't verify keys by client IP at the default tier. Before this, the guard decoded the payload without verifying it, so anyone could send a token naming another user's `sub` and spend that user's allowance (and get their tier).
- **`PUBLIC`, `PUBLIC_STRICT` and `CONNECTOR_TOKEN` routes ignore the token entirely** and always key by IP at the default tier.
- **An IPv6 client is keyed by its /64 network**, since one client can use any address in its own. IPv4 clients are keyed by address.
- **API key requests key by the key's owner**, and the owner's plan sets the tier, so all of a user's keys share one bucket and keys from different users behind one NAT don't. The owner comes from `ApiKeyUserResolverService` (`backend/src/auth/services/api-key-user-resolver.service.ts`), which caches lookups in process for 60 seconds (never past the key's `expiresAt`), checks the IP lockout before any hashing, and applies the key's IP allowlist on every request. A key it can't resolve falls back to client IP at the default tier. Service keys always key by IP.
- **A failed API key counts toward the lockout even when the limiter answers `429`.** The limiter looks the key up first, so it records the failure (`ApiKeySecurityService.recordFailure`), and `ApiKeyStrategy` doesn't count the same request again. Ten failures in 15 minutes lock the client out for 15 minutes, by address for IPv4 and by /64 network for IPv6.
- **Key hashes run one at a time, off the event loop** (`backend/src/auth/key-hasher.ts`). `ApiKeyUserResolverService` keeps the hash of a key in use after its 60-second owner lookup expires, and hands it to the auth guard of the same request, so such a key is hashed once and never waits. At most 100 hashes wait; past that, a request with a key whose hash isn't cached gets `503`. Service keys are hashed on every request.
- `req.ip` is used, never `req.ips[0]`. `req.ip` resolves the client through the trusted proxy chain (`backend/src/config/trusted-proxies.ts`); the leftmost `X-Forwarded-For` entry is client-controlled and forgeable, so keying on it would let a caller mint unlimited buckets.

---

## Storage

Counters live in Redis via `@nest-lab/throttler-storage-redis`, under the key prefix `throttle:`, on the connection configured by `KK_BULLMQ_HOST`, `KK_BULLMQ_PORT` and `KK_BULLMQ_PASSWORD`. Limits are shared across API replicas because the store is shared; restarting an API pod does not reset a caller's counter.

Windows are **fixed**, not sliding: the hit counter's expiry is set on the first request of a window and is not extended by later ones. Once a caller exceeds the limit, a separate block key is set for `blockDuration`, counted from that moment. The guard passes the category TTL as `blockDuration` (which is also the library default), so a caller who goes over a limit is blocked for one full window from the request that exceeded it, regardless of how much of the original window was left.

### Without Redis

While Redis doesn't answer, `FallbackThrottlerStorage` (`backend/src/throttler/fallback-throttler.storage.ts`) counts in the memory of the API process, with the same limits, windows and blocks, so requests that don't need Redis keep working. What differs during an outage:

- Counts start from zero, and each API process counts for itself. With two replicas a caller can get up to twice the limit.
- At most 50,000 keys are counted (about 10 MB). Past that, the key whose window started first is forgotten.
- API key lockouts are counted in memory too (`ApiKeySecurityService`), with the same threshold and duration, for up to 10,000 client addresses. A lockout that starts there lasts its full 15 minutes, also when Redis is back sooner. One that was stored in Redis doesn't apply until Redis is back.

A request that catches Redis failing waits at most about a second (`REDIS_TIMEOUT_MS`). After that the connection counts as down, and requests go straight to memory until it has reconnected, which it tries at least every two seconds. The API logs one warning when Redis goes away and one line when it is back.

---

## Client behavior

An exceeded limit returns **`429 Too Many Requests`** with a `Retry-After` header giving the seconds until the block lifts. Allowed responses carry `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset` (seconds until the current window resets).

Clients should back off rather than retry immediately. Expensive and renewal windows are hourly, so a tight retry loop on a failed issuance will stay blocked for up to an hour.

For the plan limits that cap resource *totals* (domains, certificates per month, monitored endpoints) rather than request rates, see the Plan Limits table in the KrakenKey monorepo's `AGENTS.md`. Those are enforced separately from this guard.

---

## Testing

```bash
cd backend
yarn test throttler
```

`guards/tier-aware-throttler.guard.spec.ts` covers category resolution, tier lookup and tracker selection. When adding a tier, update `RATE_LIMIT_TIERS` and extend the guard spec. The config is a plain record, so a missing tier silently falls back to `free` via `RATE_LIMIT_TIERS[tier] ?? RATE_LIMIT_TIERS[DEFAULT_TIER]`.
