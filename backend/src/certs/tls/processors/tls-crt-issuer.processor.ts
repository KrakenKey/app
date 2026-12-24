import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { DelayedError, Job, UnrecoverableError } from 'bullmq';
import { TlsService, hasValidCert, restoredCsr } from '../tls.service';
import { TlsCrt } from '../entities/tls-crt.entity';
import { InternalUpdateTlsCrtDto } from '../dto/update-tls-crt.dto';
import { CsrUtilService } from '../util/csr-util.service';
import { CertUtilService } from '../util/cert-util.service';
import { AcmeIssuerStrategy } from '../strategies/acme-issuer.strategy';
import type { DnsProvider } from '../interfaces/dns-provider.interface';
import { Inject, Logger } from '@nestjs/common';
import { CertStatus } from '@krakenkey/shared';
import type { TlsCertJobPayload } from '@krakenkey/shared';
import { FunnelService } from '../../../funnel/funnel.service';
import { MetricsService } from '../../../metrics/metrics.service';
import { EmailService } from '../../../notifications/email.service';
import { AlertsService } from '../../../notifications/channels/alerts.service';
import type { CertEmailContext } from '../../../notifications/email.service';
import { ariCertId } from '../util/ari';
import { certDisplayName } from '../util/cert-names';

const MAX_FAILURE_REASON_LENGTH = 2000;
/** RFC 5280 cessationOfOperation: the certificate is no longer used. */
const REASON_CESSATION_OF_OPERATION = 5;

/**
 * How many jobs one API process runs at once.
 *
 * A job takes about a minute and spends nearly all of it waiting for DNS and
 * the CA, so the limit isn't CPU or memory, even on a small two-core host:
 * it is what the CA accepts. Every order uses KrakenKey's one ACME account,
 * and Let's Encrypt allows that 300 new orders per 3 hours, refilled at 100
 * an hour (renewals that name the certificate they replace don't count).
 * Five jobs are at most about 300 orders an hour, so a burst of 300 fits,
 * and past it the CA's short `Retry-After` slows the jobs down. During a
 * deploy two processes run side by side: ten jobs, for about a minute.
 */
export const ISSUANCE_CONCURRENCY = 5;
/** How long a job that has to wait for another one stays off its slot. */
export const RECHECK_AFTER_MS = 10_000;

/**
 * Error detail patterns that indicate a permanent failure — retrying cannot
 * succeed (or, for CA rate limits, cannot succeed within the seconds-scale
 * retry backoff). Anything not matched is treated as transient and retried.
 *
 * acme-client surfaces the ACME problem document's `detail` string as the
 * Error message, so these match detail phrasing, not problem-type URNs.
 */
const PERMANENT_FAILURE_PATTERNS: RegExp[] = [
  // Our own pre-flight validation
  /CSR appears to be invalid/i,
  /Invalid CSR/i,
  /CSR signature verification failed/i,
  /CSR must /i,
  /CSR subjectAltName must/i,
  /CSR names do not match the authorized names/i,
  /must be at least 2048 bits/i,
  /Unsupported (ECDSA curve|key type)/i,
  // The owner may no longer request these names (checked at issuance)
  /CSR contains unauthorized domains/i,
  /No verified domains found/i,
  /Unexpected ACME keyAuthorization format/i,
  /Unable to produce key authorization/i,
  // Missing or wrong _acme-challenge CNAME; only the customer can fix it
  /ACME challenge delegation/i,
  // ACME policy/authorization rejections (Let's Encrypt detail phrasing)
  /refuses to issue/i,
  /Cannot issue for/i,
  /policy forbids issuing/i,
  /CAA record/i,
  /account.+deactivated/i,
  // CA rate limits last hours-to-days; the 5-20s job backoff cannot outwait
  // them, so fail fast and let the user retry deliberately later.
  /too many certificates/i,
  /rate ?limited/i,
];

/**
 * Background job processor for certificate issuance and renewal.
 *
 * Handles both 'tlsCertIssuance' (new certificates) and 'tlsCertRenewal' jobs.
 * Processes ACME DNS-01 challenges using the configured DNS provider.
 *
 * Job retries are configured in tls.service.ts (3 attempts, exponential
 * backoff). Only transient errors (DNS propagation, network, ACME 5xx) are
 * retried; permanent errors abort retries via UnrecoverableError. The
 * failure is recorded and the user emailed once, when no retry will
 * follow, instead of on every attempt.
 *
 * A renewal never removes the current certificate: it is replaced only when
 * the new one is issued. If the renewal fails for good while the current
 * certificate is still valid, the certificate goes back to 'issued' with
 * renewalFailedAt and failureReason set, so it stays downloadable, keeps
 * its expiry alerts, and is renewed again later. Only a new certificate,
 * or a renewal whose certificate has already expired, ends 'failed'.
 *
 * Several jobs run at once (ISSUANCE_CONCURRENCY). One that shares a name
 * with a running job, or whose account has enough running already, gives
 * its slot back and is looked at again after RECHECK_AFTER_MS; that uses
 * none of its attempts (see TlsService.reasonToWait).
 */
@Processor('tlsCertIssuance', { concurrency: ISSUANCE_CONCURRENCY })
export class CertIssuerConsumer extends WorkerHost {
  private readonly logger = new Logger(CertIssuerConsumer.name);

  constructor(
    private readonly tlsService: TlsService,
    private readonly acmeStrategy: AcmeIssuerStrategy,
    @Inject('DNS_PROVIDER') private readonly dnsStrategy: DnsProvider,
    private readonly csrUtilService: CsrUtilService,
    private readonly certUtilService: CertUtilService,
    private readonly metricsService: MetricsService,
    private readonly emailService: EmailService,
    private readonly alerts: AlertsService,
    private readonly funnel: FunnelService,
  ) {
    super();
  }

  /**
   * Processes certificate issuance or renewal job.
   *
   * Flow:
   * 1. Fetch CSR from database
   * 2. Validate CSR PEM format
   * 3. Issue certificate via ACME (DNS-01 challenge)
   * 4. Parse expiration date from issued certificate
   * 5. Update database with certificate and status
   *
   * Transient failures are retried by BullMQ. On the final failure a new
   * certificate goes to 'failed'; a renewal keeps the current certificate
   * (see the class comment).
   */
  async process(
    job: Job<TlsCertJobPayload>,
    token?: string,
  ): Promise<{ success: boolean }> {
    const isRenewal = job.name === 'tlsCertRenewal';

    const { certId } = job.data;
    const csrRecord = (await this.tlsService.findOneInternal(certId, {
      relations: ['user'],
    })) as TlsCrt;
    if (!csrRecord) {
      throw new Error(`CSR with ID ${certId} not found`);
    }

    // Still waiting for a connector's CSR: nothing to issue. Leave it as it
    // is rather than marking it failed (a job should never be queued for it).
    if (csrRecord.status === CertStatus.AWAITING_CSR) {
      this.logger.warn(
        `Skipping ${job.name} for cert #${certId}: still awaiting a CSR`,
      );
      return { success: false };
    }

    const wait = await this.tlsService.reasonToWait(job.id ?? '', certId);
    if (wait) {
      this.logger.debug(`${job.name} for cert #${certId} waits: ${wait}`);
      await job.moveToDelayed(Date.now() + RECHECK_AFTER_MS, token);
      throw new DelayedError();
    }

    const commonName = certDisplayName(csrRecord);

    // Only act on the certificate this job was queued for, in the state it
    // was queued in. A duplicate job, one whose queuing was rolled back, or
    // one for a request already recovered is dropped here.
    const statusDuringProcess = isRenewal
      ? CertStatus.RENEWING
      : CertStatus.ISSUING;
    const guard = {
      status: statusDuringProcess,
      token: job.data.inFlightSince,
    };
    const current = await this.tlsService.beginProcessing(certId, {
      renewal: isRenewal,
      token: guard.token,
      status: statusDuringProcess,
    });
    if (!current) {
      this.logger.warn(
        `Dropping ${job.name} job for cert #${certId}: the certificate is no longer waiting for it (status ${csrRecord.status})`,
      );
      return { success: false };
    }

    try {
      // Validate CSR format before attempting ACME
      const raw = csrRecord.rawCsr ?? '';
      this.logger.debug(`Validating CSR format for cert #${certId}`);
      if (!raw.includes('-----BEGIN') || !raw.includes('-----END')) {
        throw new Error(
          'CSR appears to be invalid or empty (missing PEM delimiters)',
        );
      }

      this.logger.log(
        `Processing certificate ${certId} with status: ${statusDuringProcess}`,
      );

      // A renewal tells the CA which certificate it replaces (RFC 9773)
      const replaces = isRenewal
        ? (csrRecord.ariCertId ?? safeAriCertId(csrRecord.crtPem))
        : null;

      // Every issuance, renewals and retries included, checks again that the
      // owner may get these names: request-time checks can be stale (a
      // domain lost its verification, the owner left the organization that
      // has it), and a CSR stored before the strict CSR checks may hold
      // names a different parser reads differently. The order is then for
      // exactly the names authorized here.
      const names = await this.tlsService.assertCsrAuthorized(
        csrRecord.userId,
        raw,
      );

      // ACME issuance handles DNS-01 challenge creation, validation, and cert retrieval
      const fullChainPem = await this.acmeStrategy.issue(
        this.csrUtilService.formatPem(raw),
        names,
        this.dnsStrategy,
        { replaces },
      );

      const { leaf: crtPem, intermediates: chainPem } =
        this.certUtilService.splitChain(fullChainPem);

      const expiresAt = this.certUtilService.getExpirationDate(crtPem);

      const updateData: InternalUpdateTlsCrtDto & {
        expiresAt: Date;
        lastRenewedAt?: Date;
      } = {
        crtPem,
        chainPem,
        expiresAt,
        // New leaf: new ARI identifier, and the old window no longer applies
        ariCertId: safeAriCertId(crtPem),
        ariWindowStart: null,
        ariWindowEnd: null,
        ariExplanationUrl: null,
        ariNextCheckAt: null,
        ariReplacementRequestedAt: null,
        // A new certificate: no failure to report any more
        failureReason: null,
        renewalFailedAt: null,
        // The new CSR is now the certificate's
        previousRawCsr: null,
        previousParsedCsr: null,
        inFlightSince: null,
      };
      if (isRenewal) {
        updateData.lastRenewedAt = new Date();
      }

      // Only while the certificate is still this job's (see finishProcessing)
      const recorded = await this.tlsService.finishProcessing(
        csrRecord.id,
        guard,
        { ...updateData, recoveryCount: 0 },
        CertStatus.ISSUED,
      );
      if (!recorded) {
        this.logger.warn(
          `Not recording ${job.name} result for cert #${certId}: the certificate was taken over meanwhile`,
        );
        await this.revokeIfDeleted(certId, crtPem);
        return { success: false };
      }
      await this.startWaitingRenewals(csrRecord);

      this.logger.log(
        `Certificate ${isRenewal ? 'renewed' : 'issued'} for ID: ${certId}, expires: ${expiresAt.toISOString()}`,
      );

      this.metricsService.certIssuanceTotal.inc({ status: 'issued' });

      const ownerId = csrRecord.user?.id ?? csrRecord.userId;
      const first = await this.funnel.markFirst(
        ownerId,
        isRenewal ? 'firstCertRenewedAt' : 'firstCertIssuedAt',
      );
      void this.funnel.record(
        isRenewal ? 'cert.renewed' : 'cert.issued',
        ownerId,
        {
          first,
        },
      );

      if (csrRecord.user) {
        const ctx: CertEmailContext = {
          userId: csrRecord.user.id,
          username: csrRecord.user.username,
          email: csrRecord.user.email,
          certId,
          commonName,
          expiresAt,
        };
        if (isRenewal) {
          await this.emailService.sendCertRenewed(ctx);
        } else {
          await this.emailService.sendCertIssued(ctx);
        }
      }
      await this.alerts.emit(
        csrRecord.user?.id ?? csrRecord.userId,
        isRenewal ? 'cert.renewed' : 'cert.issued',
        {
          subject: commonName,
          resource: { type: 'certificate', id: certId },
          details: {
            certificateId: certId,
            expiresAt: expiresAt.toISOString(),
          },
        },
      );

      return { success: true };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const permanent = this.isPermanentFailure(message);
      const attemptsAllowed = job.opts?.attempts ?? 1;
      // attemptsMade is incremented after the attempt finishes, so during
      // processing it equals the number of *previous* attempts.
      const attemptNumber = (job.attemptsMade ?? 0) + 1;
      const willRetry = !permanent && attemptNumber < attemptsAllowed;

      this.logger.error(
        `Error ${isRenewal ? 'renewing' : 'issuing'} certificate #${certId} ` +
          `(attempt ${attemptNumber}/${attemptsAllowed}, ` +
          `${permanent ? 'permanent' : 'transient'}${willRetry ? ', will retry' : ''}): ${message}`,
      );

      if (willRetry) {
        // Keep the in-progress status; BullMQ retries with backoff. Failure
        // bookkeeping and the owner email happen only on the final attempt.
        throw err instanceof Error ? err : new Error(message);
      }

      // No retry will follow: record the failure and notify the owner once,
      // unless the certificate was taken over meanwhile (this job stalled
      // and was replaced), so a stale failure can't overwrite a new result.
      // A renewal keeps the current certificate while it is still valid.
      const failureReason = message.slice(0, MAX_FAILURE_REASON_LENGTH);
      const keepsCert = isRenewal && hasValidCert(csrRecord);
      const failedAt = new Date();
      const recorded = keepsCert
        ? await this.tlsService.finishProcessing(
            csrRecord.id,
            guard,
            {
              failureReason,
              renewalFailedAt: failedAt,
              inFlightSince: null,
              // Back to the CSR the kept certificate was issued with
              ...restoredCsr(csrRecord),
            },
            CertStatus.ISSUED,
          )
        : await this.tlsService.finishProcessing(
            csrRecord.id,
            guard,
            {
              crtPem: null,
              chainPem: null,
              failureReason,
              inFlightSince: null,
              previousRawCsr: null,
              previousParsedCsr: null,
            },
            CertStatus.FAILED,
          );
      if (!recorded) {
        this.logger.warn(
          `Not recording ${job.name} failure for cert #${certId}: the certificate was taken over meanwhile`,
        );
        throw permanent
          ? new UnrecoverableError(message)
          : err instanceof Error
            ? err
            : new Error(message);
      }
      if (keepsCert) {
        this.logger.warn(
          `Renewal of cert #${certId} failed; keeping the current certificate (valid until ${csrRecord.expiresAt!.toISOString()})`,
        );
      }
      this.metricsService.certIssuanceTotal.inc({ status: 'failed' });
      void this.funnel.record(
        'cert.failed',
        csrRecord.user?.id ?? csrRecord.userId,
        { renewal: isRenewal, permanent },
      );
      await this.startWaitingRenewals(csrRecord);
      await this.tlsService.notifyFailure(csrRecord, {
        renewal: isRenewal,
        error: failureReason,
        currentExpiresAt: keepsCert ? csrRecord.expiresAt : null,
        failedAt,
      });

      if (permanent) {
        // UnrecoverableError stops BullMQ from consuming remaining attempts.
        throw new UnrecoverableError(message);
      }
      throw err instanceof Error ? err : new Error(message);
    }
  }

  /**
   * A job that won't be retried. process() normally marked the certificate
   * failed already; when it couldn't (for example the database was down),
   * this puts the certificate back in a usable state.
   */
  @OnWorkerEvent('failed')
  async onFailed(job: Job<TlsCertJobPayload> | undefined, err: Error) {
    if (!job?.finishedOn) return; // a retry follows
    try {
      await this.tlsService.recoverAfterFailedJob(
        job.data.certId,
        job.data.inFlightSince,
        err?.message ?? 'unknown error',
      );
    } catch (e) {
      this.logger.error(
        `Could not clean up after failed job for cert #${job.data.certId}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  /**
   * This job's slot under the owner's concurrent pending limit just freed
   * up: start the next queued renewal, if any. Never fails the job.
   */
  private async startWaitingRenewals(cert: TlsCrt): Promise<void> {
    await this.tlsService.startQueuedRenewalsSafely(
      cert.user?.id ?? cert.userId,
    );
  }

  /**
   * The account was deleted while this job ran, which revokes its
   * certificates. This one arrived too late for that.
   */
  private async revokeIfDeleted(certId: number, crtPem: string) {
    try {
      if (await this.tlsService.findOneInternal(certId)) return;
      await this.acmeStrategy.revoke(crtPem, REASON_CESSATION_OF_OPERATION);
      this.logger.log(`Revoked the certificate issued for deleted #${certId}`);
    } catch (err) {
      this.logger.warn(
        `Could not revoke the certificate issued for deleted #${certId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private isPermanentFailure(message: string): boolean {
    return PERMANENT_FAILURE_PATTERNS.some((p) => p.test(message));
  }
}

/** RFC 9773 identifier of a leaf PEM, or null if it can't be computed. */
function safeAriCertId(pem: string | null | undefined): string | null {
  if (!pem) return null;
  try {
    return ariCertId(pem);
  } catch {
    return null;
  }
}
