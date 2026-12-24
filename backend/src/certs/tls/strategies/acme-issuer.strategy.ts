import { Injectable, Logger } from '@nestjs/common';
import { createPrivateKey } from 'crypto';
import { CertIssuerStrategy } from '../interfaces/tls-crt-issuer.interface';
import { DnsProvider } from '../interfaces/dns-provider.interface';
import { ConfigService } from '@nestjs/config/dist/config.service';
import * as acme from 'acme-client';
import { resolveAcmeDirectoryUrl } from '../util/acme-directory';
import { configureAcmeHttp, isAlreadyRevoked } from '../util/acme-http';
import { promises as dns } from 'dns';
import { MetricsService } from '../../../metrics/metrics.service';

/**
 * Throws unless acme-client reads exactly `names` from the CSR (compared
 * without case). The message is matched as a permanent failure by the
 * issuance processor.
 */
export function assertCsrNamesMatch(csrPem: string, names: string[]): void {
  if (names.length === 0) {
    throw new Error('CSR names do not match the authorized names: none given');
  }
  const csrData = acme.crypto.readCsrDomains(csrPem);
  const read = new Set(
    [csrData.commonName, ...(csrData.altNames || [])]
      .filter((v): v is string => !!v)
      .map((v) => v.toLowerCase()),
  );
  const expected = new Set(names.map((n) => n.toLowerCase()));
  const same =
    read.size === expected.size && [...read].every((n) => expected.has(n));
  if (!same) {
    throw new Error(
      `CSR names do not match the authorized names; refusing to order (authorized: ${[...expected].join(', ')})`,
    );
  }
}

/** After every value is visible: time for the zone's other name servers. */
const DNS_COOLDOWN_MS = 30_000;
const DNS_POLL_MS = 10_000;
const DNS_POLL_ATTEMPTS = 15;

/** A dns-01 challenge to answer, and the TXT value that answers it. */
interface PendingChallenge {
  domain: string;
  challenge: acme.Authorization['challenges'][number];
  recordName: string;
  value: string;
}

@Injectable()
export class AcmeIssuerStrategy implements CertIssuerStrategy {
  private readonly logger = new Logger(AcmeIssuerStrategy.name);
  private readonly authZoneDomain: string;
  private readonly dnsResolvers: string[];
  private readonly contactEmail: string;

  constructor(
    private readonly configService: ConfigService,
    private readonly metricsService: MetricsService,
  ) {
    this.authZoneDomain = this.configService.get<string>(
      'KK_ACME_AUTH_ZONE_DOMAIN',
    ) as string;

    const resolvers = this.configService.get<string>('KK_ACME_DNS_RESOLVERS');
    this.dnsResolvers = resolvers
      ? resolvers.split(',').map((s) => s.trim())
      : ['172.64.35.65', '108.162.195.65'];

    configureAcmeHttp();

    this.contactEmail = (
      this.configService.get<string>('KK_ACME_CONTACT_EMAIL') ?? ''
    ).trim();
  }
  /**
   * Initializes an ACME client with the configured account key and directory,
   * then creates or retrieves the ACME account.
   */
  private async createClient(): Promise<acme.Client> {
    const rawLetsEncryptAccountKey = this.configService.get(
      'KK_ACME_ACCOUNT_KEY',
    ) as string;

    if (!rawLetsEncryptAccountKey) {
      throw new Error('Missing KK_ACME_ACCOUNT_KEY in configuration');
    }

    if (!this.contactEmail) {
      throw new Error('Missing KK_ACME_CONTACT_EMAIL in configuration');
    }

    const letsEncryptAccountKey = this.normalizePrivateKeyPem(
      rawLetsEncryptAccountKey,
    );

    const { url: acmeDirectoryUrl, label } = resolveAcmeDirectoryUrl(
      this.configService,
    );
    this.logger.log(`Using ${label}`);

    const client = new acme.Client({
      directoryUrl: acmeDirectoryUrl,
      accountKey: letsEncryptAccountKey,
    });

    await client.createAccount({
      termsOfServiceAgreed: true,
      contact: [`mailto:${this.contactEmail}`],
    });

    return client;
  }

  /**
   * Issues a certificate for the CSR. `replaces` is the RFC 9773 identifier
   * of the certificate being renewed; the CA uses it to link the two (Let's
   * Encrypt exempts such orders from some rate limits). If the CA refuses it,
   * for example because that certificate was already replaced, the order is
   * retried without it.
   *
   * The order is for `names`, the names the caller authorized, never for
   * names parsed here: acme-client reads a CSR's last CN while KrakenKey
   * reads its first, so the two must not be allowed to disagree. If
   * acme-client's reading of the CSR differs from `names` in any way the
   * order is refused (CsrUtilService rejects such CSRs before they get
   * here; this is the backstop for any that were stored earlier).
   *
   * The TXT values of all names are published first and waited for together,
   * so an order takes about as long for a hundred names as for one. A name
   * the CA still holds a valid authorization for needs no challenge.
   */
  async issue(
    csrPem: string,
    names: string[],
    dnsProvider: DnsProvider,
    options: { replaces?: string | null } = {},
  ): Promise<string> {
    const endTimer = this.metricsService.acmeChallengeDuration.startTimer();
    // 1. The names to order: exactly the authorized ones
    const domains = [...new Set(names.map((n) => n.toLowerCase()))];
    assertCsrNamesMatch(csrPem, domains);

    // 2. Fail fast on a missing or misdirected CNAME, before creating an
    //    order that would burn CA validation attempts
    await this.assertChallengeDelegation(domains);

    // 3. Initialize ACME client
    const client = await this.createClient();
    this.logger.log(`Creating order for: ${domains.join(', ')}`);

    // Create the order
    const identifiers = domains.map((domain) => ({
      type: 'dns',
      value: domain,
    }));
    let order: acme.Order;
    if (options.replaces) {
      try {
        order = await client.createOrder({
          identifiers,
          replaces: options.replaces,
        } as Parameters<acme.Client['createOrder']>[0]);
      } catch (err) {
        this.logger.warn(
          `CA refused replaces=${options.replaces} (${err instanceof Error ? err.message : String(err)}); ordering without it`,
        );
        order = await client.createOrder({ identifiers });
      }
    } else {
      order = await client.createOrder({ identifiers });
    }

    const authorizations = await client.getAuthorizations(order);
    const challengeRecords: { recordName: string; value: string }[] = [];

    try {
      const pending = await this.pendingChallenges(client, authorizations);

      // 4. Publish the value of every challenge, then wait once for them all
      for (const { recordName, value } of pending) {
        // Noted before the call: a create that times out may have worked
        challengeRecords.push({ recordName, value });
        await dnsProvider.createRecord(recordName, value);
      }
      if (pending.length > 0) await this.waitForDns(pending);

      // 5. Tell the CA every challenge is ready, then wait for its checks
      for (const { challenge } of pending) {
        await client.completeChallenge(challenge);
      }
      for (const { domain, challenge } of pending) {
        await client.waitForValidStatus(challenge);
        this.logger.log(`Challenge for ${domain} is valid.`);
      }

      // 6. Finalize the order with the CSR
      this.logger.log('Finalizing order...');
      await client.finalizeOrder(order, csrPem);

      // 7. Wait for the CA to actually generate the certificate
      this.logger.log('Waiting for order to be fully processed by CA...');
      await client.waitForValidStatus(order);

      const finalizedOrder = await client.getOrder(order);
      // Handle the string | undefined type safety
      if (!finalizedOrder.certificate) {
        throw new Error('Order finalized but no certificate was returned');
      }

      this.logger.log('Order finalized and certificate obtained.');
      this.logger.log('Downloading certificate PEM...');

      // 8. finalizedOrder contains the URL, client.getCertificate downloads the content
      const certificatePem = await client.getCertificate(finalizedOrder);
      endTimer();
      return certificatePem;
    } finally {
      // 9. Cleanup
      for (const record of challengeRecords) {
        try {
          await dnsProvider.removeRecord(record.recordName, record.value);
        } catch {
          this.logger.warn(`Cleanup failed for ${record.recordName}`);
        }
      }
    }
  }

  /**
   * The challenges the order still needs, with the value to publish for
   * each. Reads and checks all of them before anything is published.
   */
  private async pendingChallenges(
    client: acme.Client,
    authorizations: acme.Authorization[],
  ): Promise<PendingChallenge[]> {
    const pending: PendingChallenge[] = [];
    for (const authz of authorizations) {
      const domain = authz.identifier.value;
      if (authz.status === 'valid') {
        this.logger.log(`${domain} is already validated by the CA.`);
        continue;
      }
      const challenge = authz.challenges.find((c) => c.type === 'dns-01');
      if (!challenge) throw new Error(`No DNS-01 challenge for ${domain}`);

      const value = await client.getChallengeKeyAuthorization(challenge);
      // For dns-01 this is always a base64url-encoded SHA-256 digest
      // (43 chars, RFC 8555 §8.4). Refuse to publish anything else to DNS —
      // defense in depth against a misbehaving ACME directory injecting
      // arbitrary content into our customers' TXT records.
      if (!/^[A-Za-z0-9_-]{43}$/.test(value)) {
        throw new Error(
          `Unexpected ACME keyAuthorization format for ${domain}; refusing to publish DNS record`,
        );
      }
      pending.push({
        domain,
        challenge,
        recordName: `_acme-challenge.${domain}`,
        value,
      });
    }
    return pending;
  }

  /**
   * Revokes a certificate at the CA. One that is already revoked there (an
   * earlier attempt was interrupted, or the CA revoked it itself) counts as
   * done.
   */
  async revoke(certPem: string, reason?: number): Promise<void> {
    const client = await this.createClient();
    this.logger.log(`Revoking certificate (reason: ${reason ?? 0})...`);
    try {
      await client.revokeCertificate(certPem, { reason: reason ?? 0 });
    } catch (err) {
      if (!isAlreadyRevoked(err)) throw err;
      this.logger.log('The CA had already revoked this certificate.');
      return;
    }
    this.logger.log('Certificate revoked successfully.');
  }

  /**
   * Verifies that `_acme-challenge.<domain>` is a CNAME (possibly via a chain)
   * to the record we publish in our auth zone. Without it the CA can never
   * see our TXT record and fails with an opaque NXDOMAIN after the retries.
   *
   * Only a missing or wrong CNAME fails; other resolver errors (timeouts,
   * SERVFAIL) are logged and issuance proceeds, so a flaky resolver never
   * blocks a correctly configured domain.
   *
   * Uses the system resolver: KK_ACME_DNS_RESOLVERS targets our own zone and
   * may not answer recursive queries for customer domains.
   */
  private async assertChallengeDelegation(domains: string[]): Promise<void> {
    const resolver = new dns.Resolver({ timeout: 5000, tries: 2 });
    const baseDomains = [
      ...new Set(domains.map((d) => d.replace(/^\*\./, '').toLowerCase())),
    ];

    for (const domain of baseDomains) {
      const recordName = `_acme-challenge.${domain}`;
      const expected =
        `${domain.replace(/\./g, '-')}.${this.authZoneDomain}`.toLowerCase();

      let target: string | null;
      try {
        target = await this.followCname(resolver, recordName, expected);
      } catch (err) {
        this.logger.warn(
          `Skipping delegation check for ${recordName}: ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }

      if (target === null) {
        throw new Error(
          `ACME challenge delegation missing: no CNAME found at ${recordName}. ` +
            `Create a CNAME record from ${recordName} to ${expected}, then request the certificate again ` +
            `(if you just created it, allow a few minutes for DNS to update).`,
        );
      }
      if (target !== expected) {
        throw new Error(
          `ACME challenge delegation mismatch: ${recordName} points to ${target}, expected ${expected}. ` +
            `Update the CNAME record, then request the certificate again.`,
        );
      }
    }
  }

  /**
   * Follows a CNAME chain from `name` for up to 5 hops. Returns `expected` as
   * soon as it is reached, otherwise the last target in the chain, or null
   * when `name` has no CNAME at all. Throws on resolver errors other than
   * "no such record".
   */
  private async followCname(
    resolver: InstanceType<typeof dns.Resolver>,
    name: string,
    expected: string,
  ): Promise<string | null> {
    let current = name;
    let last: string | null = null;

    for (let hop = 0; hop < 5; hop++) {
      let answers: string[];
      try {
        answers = await resolver.resolveCname(current);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENODATA' || code === 'ENOTFOUND') return last;
        throw err;
      }
      if (answers.length === 0) return last;

      last = answers[0].replace(/\.$/, '').toLowerCase();
      if (last === expected) return last;
      current = last;
    }
    return last;
  }

  /**
   * Waits until every published value is visible, then once more for
   * DNS_COOLDOWN_MS. Values already seen aren't looked up again.
   */
  private async waitForDns(
    records: { recordName: string; value: string }[],
  ): Promise<void> {
    const resolver = new dns.Resolver();
    resolver.setServers(this.dnsResolvers);

    let missing = records.map(({ recordName, value }) => {
      const hostname = recordName.replace(/^_acme-challenge\./, '');
      return {
        target: `${hostname.replace(/\./g, '-')}.${this.authZoneDomain}`,
        value,
      };
    });

    for (let i = 0; i < DNS_POLL_ATTEMPTS; i++) {
      const visible = await Promise.all(
        missing.map(({ target, value }) =>
          this.isPublished(resolver, target, value),
        ),
      );
      missing = missing.filter((_, index) => !visible[index]);
      if (missing.length === 0) {
        this.logger.log(
          `All ${records.length} DNS value(s) found. Cooldown ${DNS_COOLDOWN_MS / 1000}s...`,
        );
        await new Promise((res) => setTimeout(res, DNS_COOLDOWN_MS));
        return;
      }
      this.logger.log(
        `DNS propagation not yet detected for ${listed(missing)}. Retrying in ${DNS_POLL_MS / 1000}s...`,
      );
      await new Promise((res) => setTimeout(res, DNS_POLL_MS));
    }
    throw new Error(`DNS propagation failed for ${listed(missing)}`);
  }

  /** Whether the TXT record at `target` holds `value`; false on a lookup error. */
  private async isPublished(
    resolver: InstanceType<typeof dns.Resolver>,
    target: string,
    value: string,
  ): Promise<boolean> {
    try {
      return (await resolver.resolveTxt(target)).flat().includes(value);
    } catch (err) {
      this.logger.warn(
        `DNS lookup attempt failed for ${target}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /**
   * Normalizes a PEM-encoded private key from an environment variable.
   *
   * Handles common env var issues: literal \n escapes, surrounding quotes,
   * corrupted whitespace, and wrong line wrapping. Validates the key can be
   * parsed by Node.js crypto (OpenSSL 3.x) before returning.
   */
  private normalizePrivateKeyPem(input: string): string {
    let pem = input.trim();

    // Strip surrounding quotes (single or double) from env vars
    if (
      (pem.startsWith("'") && pem.endsWith("'")) ||
      (pem.startsWith('"') && pem.endsWith('"'))
    ) {
      pem = pem.slice(1, -1);
    }

    // Replace literal \n escape sequences with actual newlines
    pem = pem.replace(/\\n/g, '\n');

    // Extract PEM type and base64 body, re-wrap to standard 64-char lines
    const match = pem.match(
      /-----BEGIN\s+([\w\s]+?)-----\s*([\s\S]+?)\s*-----END\s+\1-----/,
    );
    if (!match) {
      throw new Error(
        'KK_ACME_ACCOUNT_KEY is not valid PEM (missing header/footer). ' +
          `Starts with: "${input.slice(0, 30)}..."`,
      );
    }

    const type = match[1].trim();
    const base64 = match[2].replace(/\s/g, '');
    const chunks = base64.match(/.{1,64}/g) || [];
    const normalized = `-----BEGIN ${type}-----\n${chunks.join('\n')}\n-----END ${type}-----`;

    // Validate the key is parseable by OpenSSL before passing to acme-client
    try {
      createPrivateKey(normalized);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `KK_ACME_ACCOUNT_KEY failed OpenSSL parsing after normalization: ${msg}. ` +
          `PEM type: "${type}", base64 length: ${base64.length}`,
      );
    }

    return normalized;
  }
}

/** The record names, at most five of them spelled out. */
function listed(records: { target: string }[]): string {
  const names = [...new Set(records.map((r) => r.target))];
  const more = names.length - 5;
  return names.slice(0, 5).join(', ') + (more > 0 ? ` and ${more} more` : '');
}
