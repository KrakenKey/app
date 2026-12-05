import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Domain } from '../entities/domain.entity';
import {
  DomainsService,
  type VerificationRecordCheck,
} from '../domains.service';
import { EmailService } from '../../notifications/email.service';
import { AlertsService } from '../../notifications/channels/alerts.service';
import { ScheduledJobLock } from '../../common/scheduling/scheduled-job-lock.service';

/**
 * Waits before each extra lookup when DNS gives no answer, so a domain gets
 * up to three lookups per run and waits at most 7 seconds.
 */
export const INCONCLUSIVE_RETRY_DELAYS_MS = [2_000, 5_000];

/**
 * Total time one run may spend waiting between retries. Once used up,
 * domains get a single lookup, so a resolver outage can't stretch the job
 * by seconds for every verified domain.
 */
export const RUN_RETRY_BUDGET_MS = 120_000;

/**
 * Consecutive daily runs in which a domain's lookup got no answer before it
 * is unverified. Below this the domain stays verified and nobody is told.
 */
export const MAX_INCONCLUSIVE_RUNS = 3;

/**
 * When more than half of at least this many lookups in a run got no answer,
 * the fault is most likely our resolver, not the domains: the run does not
 * count toward MAX_INCONCLUSIVE_RUNS for anyone.
 */
export const RESOLVER_OUTAGE_MIN_CHECKS = 10;

type MonitoredDomain = Pick<
  Domain,
  | 'id'
  | 'hostname'
  | 'verificationCode'
  | 'userId'
  | 'owner'
  | 'verificationCheckFailures'
>;

@Injectable()
export class DomainMonitorService {
  private readonly logger = new Logger(DomainMonitorService.name);

  constructor(
    @InjectRepository(Domain)
    private readonly domainsRepository: Repository<Domain>,
    private readonly domainsService: DomainsService,
    private readonly emailService: EmailService,
    private readonly alerts: AlertsService,
    private readonly jobLock: ScheduledJobLock,
  ) {}

  /**
   * Runs daily at 2 AM. Re-checks the TXT verification record for every
   * verified domain.
   *
   * - Record found: nothing changes (a previous run of failed lookups is
   *   forgotten).
   * - Record definitively gone (the name has no matching TXT record, or
   *   does not exist): the domain is marked as unverified, which blocks new
   *   certificate requests for it, and the owner gets an email and a
   *   `domain.verification_failed` alert.
   * - Lookup failed without an answer (SERVFAIL, timeout, refused, ...):
   *   retried a couple of times within the run. If it still fails the
   *   domain stays verified and only a warning is logged; after
   *   MAX_INCONCLUSIVE_RUNS such runs in a row it is unverified with a
   *   reason saying the record could not be checked.
   *
   * Note: In-flight cert issuance/renewal jobs that were already queued before
   * this check runs will complete — the authorization check happens at submission
   * time, not at job execution time. Only new cert submissions are blocked.
   *
   * Runs once across API processes (see ScheduledJobLock), so a failing
   * domain gets one email and one alert.
   */
  @Cron('0 2 * * *')
  async checkVerifiedDomains(): Promise<void> {
    await this.jobLock.runOnce('domain-monitor', () => this.recheckDomains());
  }

  private async recheckDomains(): Promise<void> {
    const verifiedDomains: MonitoredDomain[] =
      await this.domainsRepository.find({
        where: { isVerified: true },
        relations: { owner: true },
        select: {
          id: true,
          hostname: true,
          verificationCode: true,
          userId: true,
          verificationCheckFailures: true,
          owner: { id: true, username: true, email: true },
        },
      });

    this.logger.log(
      `Domain verification check: ${verifiedDomains.length} verified domain(s) to check`,
    );

    let retryBudgetMs = RUN_RETRY_BUDGET_MS;
    let checked = 0;
    const inconclusive: { domain: MonitoredDomain; errorCode: string }[] = [];

    for (const domain of verifiedDomains) {
      try {
        const { check, attempts, waitedMs } = await this.checkWithRetries(
          domain,
          retryBudgetMs,
        );
        retryBudgetMs -= waitedMs;
        checked++;

        if (check.status === 'verified') {
          if ((domain.verificationCheckFailures ?? 0) > 0) {
            await this.domainsRepository.update(domain.id, {
              verificationCheckFailures: 0,
            });
          }
        } else if (check.status === 'missing') {
          this.logger.warn(
            `Domain ${domain.hostname} (id: ${domain.id}) failed re-verification: TXT record not found${check.errorCode ? ` (${check.errorCode})` : ''}, marking as unverified`,
          );
          await this.unverify(domain, { kind: 'missing' });
        } else {
          const errorCode = check.errorCode ?? 'UNKNOWN';
          this.logger.warn(
            `Domain ${domain.hostname} (id: ${domain.id}) re-verification inconclusive: DNS lookup failed (${errorCode}) on ${attempts} attempt(s); left verified`,
          );
          inconclusive.push({ domain, errorCode });
        }
      } catch (err) {
        this.logger.error(
          `Error re-verifying domain ${domain.hostname} (id: ${domain.id}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (inconclusive.length === 0) return;

    if (
      checked >= RESOLVER_OUTAGE_MIN_CHECKS &&
      inconclusive.length * 2 > checked
    ) {
      this.logger.warn(
        `Domain verification check: ${inconclusive.length} of ${checked} DNS lookups failed without an answer; assuming a resolver problem and not counting this run against any domain`,
      );
      return;
    }

    for (const { domain, errorCode } of inconclusive) {
      try {
        const failures = (domain.verificationCheckFailures ?? 0) + 1;
        if (failures >= MAX_INCONCLUSIVE_RUNS) {
          this.logger.warn(
            `Domain ${domain.hostname} (id: ${domain.id}) could not be checked on ${failures} consecutive daily runs (last error ${errorCode}), marking as unverified`,
          );
          await this.unverify(domain, {
            kind: 'unresolvable',
            errorCode,
            failedChecks: failures,
          });
        } else {
          await this.domainsRepository.update(domain.id, {
            verificationCheckFailures: failures,
          });
        }
      } catch (err) {
        this.logger.error(
          `Error recording failed DNS check for domain ${domain.hostname} (id: ${domain.id}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /**
   * Looks the record up, retrying while DNS gives no answer, as long as the
   * run's retry budget allows.
   */
  private async checkWithRetries(
    domain: MonitoredDomain,
    budgetMs: number,
  ): Promise<{
    check: VerificationRecordCheck;
    attempts: number;
    waitedMs: number;
  }> {
    let attempts = 1;
    let waitedMs = 0;
    let check = await this.domainsService.checkVerificationRecord(domain);
    for (const delay of INCONCLUSIVE_RETRY_DELAYS_MS) {
      if (check.status !== 'inconclusive' || waitedMs + delay > budgetMs) {
        break;
      }
      await this.sleep(delay);
      waitedMs += delay;
      attempts++;
      check = await this.domainsService.checkVerificationRecord(domain);
    }
    return { check, attempts, waitedMs };
  }

  private async unverify(
    domain: MonitoredDomain,
    cause:
      | { kind: 'missing' }
      | { kind: 'unresolvable'; errorCode: string; failedChecks: number },
  ): Promise<void> {
    await this.domainsRepository.update(domain.id, {
      isVerified: false,
      verificationCheckFailures: 0,
    });

    const unresolvable = cause.kind === 'unresolvable' ? cause : undefined;

    if (domain.owner?.email) {
      await this.emailService.sendDomainVerificationFailed({
        userId: domain.owner.id,
        username: domain.owner.username,
        email: domain.owner.email,
        hostname: domain.hostname,
        verificationCode: domain.verificationCode,
        ...(unresolvable && {
          dnsError: unresolvable.errorCode,
          failedChecks: unresolvable.failedChecks,
        }),
      });
    }
    await this.alerts.emit(
      domain.owner?.id ?? domain.userId,
      'domain.verification_failed',
      {
        subject: domain.hostname,
        resource: { type: 'domain', id: domain.id },
        details: unresolvable
          ? {
              reason: `TXT verification record could not be checked: DNS lookups failed on ${unresolvable.failedChecks} daily checks in a row`,
              dnsError: unresolvable.errorCode,
            }
          : { reason: 'TXT verification record not found' },
      },
    );
  }

  /** Overridden in tests. */
  protected sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
