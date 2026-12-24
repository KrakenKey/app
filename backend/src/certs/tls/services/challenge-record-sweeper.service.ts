import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { CertStatus } from '@krakenkey/shared';
import { TlsCrt } from '../entities/tls-crt.entity';
import type { DnsProvider } from '../interfaces/dns-provider.interface';
import { certNames } from '../util/cert-names';
import { ScheduledJobLock } from '../../../common/scheduling/scheduled-job-lock.service';
import { ChallengeTxtSeenService, seenKey } from './challenge-txt-seen.service';

/** A challenge value is left alone until it is at least this old. */
export const CHALLENGE_STALE_AFTER_MS = 60 * 60_000;
/**
 * Record names cleaned per run, to stay well under the DNS providers' API
 * rate limits after a large leak; the rest wait for the next hour.
 */
export const MAX_NAMES_PER_RUN = 100;
/**
 * What AcmeIssuerStrategy publishes: a base64url SHA-256 digest (RFC 8555
 * §8.4). Anything else in the auth zone was not put there by an order and
 * is never touched.
 */
const KEY_AUTHORIZATION = /^[A-Za-z0-9_-]{43}$/;
/** Requests that may have an order publishing challenges right now. */
const IN_FLIGHT: CertStatus[] = [
  CertStatus.PENDING,
  CertStatus.ISSUING,
  CertStatus.RENEWING,
];

/**
 * Removes ACME challenge TXT values that their order never cleaned up.
 *
 * An order removes only its own values when it finishes (see DnsProvider),
 * so a value stays behind when the worker dies between publishing it and
 * the cleanup (a crash or a redeploy; stuck-job recovery then starts a new
 * order with new values), or when the cleanup itself fails. Left alone,
 * they pile up: Route53 record sets grow, making DNS answers larger, and
 * Cloudflare's per-zone record limit gets used up.
 *
 * Hourly, once across API processes, this removes the values in the auth
 * zone that are
 * - in the shape of a key authorization (anything else is never touched),
 * - at least an hour old: Cloudflare's `created_on`, or for Route53 the
 *   first time this job saw the value (AcmeChallengeTxtSeen), and
 * - not at the record of a certificate that is in flight (pending, issuing
 *   or a started renewal), whose order could still need it.
 *
 * Both of the last two are needed. A live order publishes the values of all
 * its names at once and needs them until the CA has checked them, normally
 * within a few minutes. But the CA can hand a retry the same pending order
 * again, which needs the same, by then old, values. So age alone proves
 * nothing, and the in-flight check is repeated right before each removal.
 *
 * Removal goes through the provider, so on Route53 it is the same
 * compare-and-swap batch an order uses, and a value an order adds to the
 * record meanwhile is kept.
 */
@Injectable()
export class ChallengeRecordSweeperService {
  private readonly logger = new Logger(ChallengeRecordSweeperService.name);
  private readonly authZoneDomain: string;
  /** A slow run must not overlap the next one in the same process. */
  private running = false;

  constructor(
    @Inject('DNS_PROVIDER') private readonly dns: DnsProvider,
    @InjectRepository(TlsCrt)
    private readonly tlsCrtRepository: Repository<TlsCrt>,
    private readonly seen: ChallengeTxtSeenService,
    private readonly jobLock: ScheduledJobLock,
    config: ConfigService,
  ) {
    this.authZoneDomain = (
      config.get<string>('KK_ACME_AUTH_ZONE_DOMAIN') ?? ''
    ).toLowerCase();
  }

  /** Hourly at :50; once across API processes (see ScheduledJobLock). */
  @Cron('50 * * * *')
  async sweepStaleChallenges(now = new Date()): Promise<void> {
    if (!this.authZoneDomain) return;
    if (this.running) {
      this.logger.warn(
        'Previous challenge sweep still running; skipping this one',
      );
      return;
    }
    this.running = true;
    try {
      await this.jobLock.runOnce(
        'acme-challenge-sweep',
        () => this.sweep(now),
        { now },
      );
    } catch (err) {
      this.logger.warn(
        `ACME challenge sweep failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.running = false;
    }
  }

  /** One run. Returns how many values were removed. */
  async sweep(now: Date): Promise<number> {
    // The zone is read before the certificates in flight: a value in this
    // listing was published by an order whose certificate was already in
    // flight, so if that order is still running, the query below sees it
    const published = (await this.dns.listChallengeValues()).filter((v) =>
      KEY_AUTHORIZATION.test(v.value),
    );

    const firstSeen = await this.seen.touch(
      published.filter((v) => v.createdAt === null),
      now,
    );
    await this.seen.forgetUnseenSince(now);

    const busy = await this.recordNamesInFlight();

    const stale = new Map<string, Set<string>>();
    for (const v of published) {
      if (busy.has(v.recordName)) continue;
      const since = v.createdAt ?? firstSeen.get(seenKey(v));
      if (!since || now.getTime() - since.getTime() < CHALLENGE_STALE_AFTER_MS)
        continue;
      const values = stale.get(v.recordName) ?? new Set<string>();
      values.add(v.value);
      stale.set(v.recordName, values);
    }

    let removed = 0;
    let failed = 0;
    for (const [recordName, values] of [...stale].slice(0, MAX_NAMES_PER_RUN)) {
      try {
        // A retry or a queued renewal may have started since the first check
        if ((await this.recordNamesInFlight()).has(recordName)) continue;
        await this.dns.removeChallengeValues(recordName, [...values]);
        removed += values.size;
      } catch (err) {
        failed++;
        this.logger.warn(
          `Could not remove ${values.size} stale challenge value(s) at ${recordName}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const left = Math.max(0, stale.size - MAX_NAMES_PER_RUN);
    if (removed > 0 || failed > 0 || left > 0) {
      this.logger.log(
        `ACME challenge sweep: removed ${removed} stale value(s)` +
          (failed ? `, ${failed} record(s) failed` : '') +
          (left ? `, ${left} record(s) left for the next run` : ''),
      );
    }
    return removed;
  }

  /**
   * The auth zone records of certificates that may have an order running.
   * A renewal still waiting for a slot (renewalQueuedAt set) has no order.
   */
  private async recordNamesInFlight(): Promise<Set<string>> {
    const certs = await this.tlsCrtRepository.find({
      select: { id: true, parsedCsr: true, requestedNames: true },
      where: { status: In(IN_FLIGHT), renewalQueuedAt: IsNull() },
    });
    const names = new Set<string>();
    for (const cert of certs) {
      for (const name of certNames(cert)) {
        names.add(challengeRecordName(name, this.authZoneDomain));
      }
    }
    return names;
  }
}

/**
 * Where a challenge for `domain` is published, as the DNS strategies name
 * it: `*.sub.example.com` and `sub.example.com` both use
 * `sub-example-com.<auth zone>` (lowercased, as listChallengeValues
 * returns it).
 */
export function challengeRecordName(
  domain: string,
  authZoneDomain: string,
): string {
  const hostname = domain.replace(/^\*\./, '').toLowerCase();
  return `${hostname.replace(/\./g, '-')}.${authZoneDomain}`.toLowerCase();
}
