import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';
import {
  certIssuedTemplate,
  certRenewedTemplate,
  certExpiryWarningTemplate,
  certFailedTemplate,
  certRenewalFailedTemplate,
  certRevokedTemplate,
  domainVerificationFailedTemplate,
  planLimitReachedTemplate,
  autoRenewalPausedTemplate,
  welcomeTemplate,
  activationReminderTemplate,
  apiKeyExpiredUseTemplate,
  deployFailedTemplate,
  connectorAccessLostTemplate,
  connectorStaleTemplate,
  paymentFailedTemplate,
  opsNotificationTemplate,
  orgInvitationTemplate,
} from './templates';
import type { EmailBranding, EmailContent } from './templates';
import { User } from '../users/entities/user.entity';
import { NotificationType } from '@krakenkey/shared';

/**
 * Who renews an expiring certificate: KrakenKey, a customer's connector, or
 * nobody, because auto-renewal is paused for the account (Starter owners
 * confirm it every six months) or off for the certificate.
 */
export type ExpiringCertRenewal = 'krakenkey' | 'connector' | 'paused' | 'off';

export interface CertEmailContext {
  userId?: string;
  username: string;
  email: string;
  certId: number;
  commonName: string;
  expiresAt?: Date;
  daysUntilExpiry?: number;
  errorMessage?: string;
  /** Expiry warnings: who renews the certificate. */
  renewal?: ExpiringCertRenewal;
  /** Renewal failures: the CA asked for early replacement (ARI). */
  replacementRequested?: boolean;
  /**
   * Renewal failures: who tries again, and the earliest time KrakenKey or
   * the connector does. 'manual': auto-renewal is off.
   */
  retryBy?: 'krakenkey' | 'connector' | 'manual';
  retryAt?: Date | null;
}

export interface DomainVerificationFailedContext {
  userId?: string;
  username: string;
  email: string;
  hostname: string;
  verificationCode: string;
  /**
   * Set when the record could not be checked at all (DNS lookups failed
   * without an answer on `failedChecks` daily runs in a row), as opposed to
   * DNS answering without it. The last DNS error code, e.g. `ESERVFAIL`.
   */
  dnsError?: string;
  failedChecks?: number;
  /**
   * Set when the domain has to be verified again, with this new code,
   * because its owner left the organization of this name.
   */
  leftOrganization?: string;
}

export interface PlanLimitReachedContext {
  userId?: string;
  username: string;
  email: string;
  plan: string;
  resourceType: string;
  current: number;
  limit: number;
}

export interface AutoRenewalPausedContext {
  userId?: string;
  username: string;
  email: string;
}

export interface WelcomeContext {
  userId?: string;
  username: string;
  email: string;
}

export interface ActivationReminderContext {
  userId: string;
  username: string;
  email: string;
}

export interface OrgInvitationContext {
  username: string;
  email: string;
  organizationName: string;
  inviterName: string;
  role: string;
  expiresAt: Date;
  /** Secret: goes into the emailed link only, never into a log line. */
  token: string;
}

export interface ApiKeyExpiredUseContext {
  userId?: string;
  username: string;
  email: string;
  keyId: string;
  keyName: string;
  ip?: string;
}

export interface DeployFailure {
  certificateId: number;
  /** Certificate common name, when known. */
  commonName?: string;
  label: string;
  state: string;
  error?: string | null;
  serial?: string | null;
}

export interface DeployFailedContext {
  userId?: string;
  username: string;
  email: string;
  connectorName: string;
  clientLabel?: string | null;
  /** The failures to show; may be fewer than total. */
  failures: DeployFailure[];
  /** Every target that failed in the report. */
  total: number;
  /** Failures since the last email that weren't emailed (one per hour). */
  heldBack?: number;
}

export interface StaleConnector {
  name: string;
  clientLabel?: string | null;
  lastSeenAt: Date | null;
  version?: string | null;
}

export interface ConnectorStaleContext {
  userId?: string;
  username: string;
  email: string;
  connectors: StaleConnector[];
}

export interface ConnectorAccessLostContext {
  userId?: string;
  username: string;
  email: string;
  /** What happened, as in "Because <reason>, ...". */
  reason: string;
  certificates: { certificateName: string; connectors: string[] }[];
}

export interface PaymentFailedContext {
  userId?: string;
  username: string;
  email: string;
  plan: string;
  /** When the paid plan's limits stop applying if the payment isn't fixed. */
  graceEndsAt: Date;
  /** Set when the subscription belongs to an organization. */
  organizationName?: string;
}

/** How long an inviter waits for the mail server to take the invitation. */
const INVITATION_SEND_TIMEOUT_MS = 20_000;

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private transporter: Transporter | null = null;

  constructor(
    private readonly configService: ConfigService,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
  ) {
    const host = this.configService.get<string>('KK_SMTP_HOST');
    if (host) {
      this.transporter = nodemailer.createTransport({
        host,
        port: this.configService.get<number>('KK_SMTP_PORT', 587),
        secure: this.configService.get<number>('KK_SMTP_PORT', 587) === 465,
        auth: {
          user: this.configService.get<string>('KK_SMTP_USER'),
          pass: this.configService.get<string>('KK_SMTP_PASSWORD'),
        },
      });
      this.logger.log(`SMTP transport configured (host: ${host})`);
    } else {
      this.logger.warn(
        'KK_SMTP_HOST not configured — email notifications disabled',
      );
    }
  }

  /** Whether SMTP is set up; when it isn't, no email is sent. */
  get isConfigured(): boolean {
    return this.transporter !== null;
  }

  private get from(): string {
    return this.configService.get<string>(
      'KK_SMTP_FROM',
      'KrakenKey <noreply@krakenkey.io>',
    );
  }

  private get replyTo(): string | undefined {
    return this.configService.get<string>('KK_SMTP_REPLY_TO') || undefined;
  }

  private get brand(): EmailBranding {
    const appDomain = this.configService.get<string>(
      'KK_APP_DOMAIN',
      'app.krakenkey.io',
    );
    return {
      appUrl: `https://${appDomain}`,
      logoUrl: this.configService.get<string>(
        'KK_MAIL_LOGO_URL',
        'https://krakenkey.io/email/logo.png',
      ),
      postalAddress:
        this.configService.get<string>('KK_MAIL_POSTAL_ADDRESS') || undefined,
    };
  }

  private async shouldSend(
    userId: string | undefined,
    type: NotificationType,
  ): Promise<boolean> {
    if (!userId) return true;
    try {
      const user = await this.userRepo.findOne({
        where: { id: userId },
        select: ['id', 'notificationPreferences'],
      });
      if (!user) return true;
      const pref = user.notificationPreferences[type];
      // Undefined/missing means enabled (opt-out model)
      return pref !== false;
    } catch {
      // On error, default to sending
      return true;
    }
  }

  private async send(
    to: string,
    subject: string,
    content: EmailContent,
    /** How the recipient appears in the log. */
    recipient = to,
  ): Promise<void> {
    if (!this.transporter) {
      this.logger.debug(`Email skipped (no SMTP): "${subject}" → ${recipient}`);
      return;
    }

    try {
      await this.transporter.sendMail({
        from: this.from,
        to,
        subject,
        html: content.html,
        text: content.text,
        ...(this.replyTo && { replyTo: this.replyTo }),
      });
      this.logger.log(`Email sent: "${subject}" → ${recipient}`);
    } catch (err) {
      this.logger.error(
        `Failed to send email: "${subject}" → ${recipient}`,
        err instanceof Error ? err.stack : err,
      );
    }
  }

  /**
   * Operator notice to an address from configuration (KK_OPS_NOTIFY_EMAIL),
   * not to a user, so notification preferences don't apply. The subject is
   * logged, so it must not name an account; the address is not logged.
   */
  async sendOpsNotification(
    to: string,
    subject: string,
    text: string,
  ): Promise<void> {
    await this.send(to, subject, opsNotificationTemplate(text), 'ops');
  }

  async sendCertIssued(ctx: CertEmailContext): Promise<void> {
    if (!(await this.shouldSend(ctx.userId, NotificationType.CERT_ISSUED)))
      return;
    await this.send(
      ctx.email,
      `Certificate issued for ${ctx.commonName}`,
      certIssuedTemplate(ctx, this.brand),
    );
  }

  async sendCertRenewed(ctx: CertEmailContext): Promise<void> {
    if (!(await this.shouldSend(ctx.userId, NotificationType.CERT_RENEWED)))
      return;
    await this.send(
      ctx.email,
      `Certificate renewed for ${ctx.commonName}`,
      certRenewedTemplate(ctx, this.brand),
    );
  }

  async sendCertExpiryWarning(ctx: CertEmailContext): Promise<void> {
    if (
      !(await this.shouldSend(ctx.userId, NotificationType.CERT_EXPIRY_WARNING))
    )
      return;
    await this.send(
      ctx.email,
      `Certificate expiring soon: ${ctx.commonName}`,
      certExpiryWarningTemplate(ctx, this.brand),
    );
  }

  async sendCertFailed(ctx: CertEmailContext): Promise<void> {
    if (!(await this.shouldSend(ctx.userId, NotificationType.CERT_FAILED)))
      return;
    await this.send(
      ctx.email,
      `Certificate issuance failed for ${ctx.commonName}`,
      certFailedTemplate(ctx, this.brand),
    );
  }

  /**
   * A renewal failed, but the current certificate (valid until
   * ctx.expiresAt) stays in place. Same preference as sendCertFailed.
   */
  async sendCertRenewalFailed(ctx: CertEmailContext): Promise<void> {
    if (!(await this.shouldSend(ctx.userId, NotificationType.CERT_FAILED)))
      return;
    await this.send(
      ctx.email,
      `Certificate renewal failed for ${ctx.commonName}`,
      certRenewalFailedTemplate(ctx, this.brand),
    );
  }

  async sendCertRevoked(ctx: CertEmailContext): Promise<void> {
    if (!(await this.shouldSend(ctx.userId, NotificationType.CERT_REVOKED)))
      return;
    await this.send(
      ctx.email,
      `Certificate revoked: ${ctx.commonName}`,
      certRevokedTemplate(ctx, this.brand),
    );
  }

  async sendDomainVerificationFailed(
    ctx: DomainVerificationFailedContext,
  ): Promise<void> {
    if (
      !(await this.shouldSend(
        ctx.userId,
        NotificationType.DOMAIN_VERIFICATION_FAILED,
      ))
    )
      return;
    await this.send(
      ctx.email,
      ctx.leftOrganization
        ? `Verify your domain again: ${ctx.hostname}`
        : `Domain verification failed: ${ctx.hostname}`,
      domainVerificationFailedTemplate(ctx, this.brand),
    );
  }

  async sendAutoRenewalPaused(ctx: AutoRenewalPausedContext): Promise<void> {
    if (
      !(await this.shouldSend(ctx.userId, NotificationType.AUTO_RENEWAL_PAUSED))
    )
      return;
    await this.send(
      ctx.email,
      'Action required: KrakenKey auto-renewal is paused',
      autoRenewalPausedTemplate(ctx, this.brand),
    );
  }

  async sendWelcome(ctx: WelcomeContext): Promise<void> {
    if (!(await this.shouldSend(ctx.userId, NotificationType.WELCOME))) return;
    await this.send(
      ctx.email,
      'Welcome to KrakenKey',
      welcomeTemplate(ctx, this.brand),
    );
  }

  async sendActivationReminder(ctx: ActivationReminderContext): Promise<void> {
    if (
      !(await this.shouldSend(ctx.userId, NotificationType.ACTIVATION_REMINDER))
    )
      return;
    await this.send(
      ctx.email,
      'Your KrakenKey account is waiting',
      activationReminderTemplate(ctx, this.brand),
    );
  }

  async sendPlanLimitReached(ctx: PlanLimitReachedContext): Promise<void> {
    if (
      !(await this.shouldSend(ctx.userId, NotificationType.PLAN_LIMIT_REACHED))
    )
      return;
    await this.send(
      ctx.email,
      `Plan limit reached: ${ctx.resourceType}`,
      planLimitReachedTemplate(ctx, this.brand),
    );
  }

  async sendDeployFailed(ctx: DeployFailedContext): Promise<void> {
    if (!(await this.shouldSend(ctx.userId, NotificationType.DEPLOY_FAILED)))
      return;
    const first = ctx.failures[0];
    const subject =
      ctx.total === 1 && first
        ? `Deployment failed: ${first.commonName ?? `certificate #${first.certificateId}`} on ${ctx.connectorName}`
        : `Deployment failed on ${ctx.total} targets: ${ctx.connectorName}`;
    await this.send(ctx.email, subject, deployFailedTemplate(ctx, this.brand));
  }

  async sendConnectorStale(ctx: ConnectorStaleContext): Promise<void> {
    if (!(await this.shouldSend(ctx.userId, NotificationType.CONNECTOR_STALE)))
      return;
    const subject =
      ctx.connectors.length === 1
        ? `Connector not seen for 24 hours: ${ctx.connectors[0].name}`
        : `${ctx.connectors.length} connectors not seen for 24 hours`;
    await this.send(
      ctx.email,
      subject,
      connectorStaleTemplate(ctx, this.brand),
    );
  }

  /**
   * Certificates a connector stopped renewing because an organization
   * changed. Goes with the connector emails in the preferences.
   */
  async sendConnectorAccessLost(
    ctx: ConnectorAccessLostContext,
  ): Promise<void> {
    if (!(await this.shouldSend(ctx.userId, NotificationType.CONNECTOR_STALE)))
      return;
    const n = ctx.certificates.length;
    await this.send(
      ctx.email,
      n === 1
        ? `No longer renewed by a connector: ${ctx.certificates[0].certificateName}`
        : `${n} certificates are no longer renewed by a connector`,
      connectorAccessLostTemplate(ctx, this.brand),
    );
  }

  /**
   * Billing notice: not gated by notification preferences, since the
   * account loses its paid limits if nobody acts on it.
   */
  async sendPaymentFailed(ctx: PaymentFailedContext): Promise<void> {
    await this.send(
      ctx.email,
      'Action required: your KrakenKey payment failed',
      paymentFailedTemplate(ctx, this.brand),
    );
  }

  /**
   * An invitation to join an organization. Not gated by notification
   * preferences: nothing happens unless the user accepts, so they need to
   * hear about it, and an unexpected one is worth knowing about.
   *
   * Returns whether the mail server took it, because the invitation can't be
   * accepted without the link in it. Never throws. A failure is logged with
   * its codes only: a server's rejection text can quote the link.
   */
  async sendOrgInvitation(ctx: OrgInvitationContext): Promise<boolean> {
    if (!this.transporter) return false;
    const content = orgInvitationTemplate(ctx, this.brand);
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.transporter.sendMail({
          from: this.from,
          to: ctx.email,
          replyTo: this.replyTo,
          subject: `You're invited to join ${ctx.organizationName} on KrakenKey`,
          html: content.html,
          text: content.text,
        }),
        new Promise((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }),
              ),
            INVITATION_SEND_TIMEOUT_MS,
          );
        }),
      ]);
      return true;
    } catch (err) {
      const { code, responseCode } = err as {
        code?: string;
        responseCode?: number;
      };
      this.logger.error(
        `Failed to send an organization invitation email: code=${code ?? 'unknown'} smtp=${responseCode ?? 'none'}`,
      );
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Security notification — intentionally not gated by notification
   * preferences: owners should always learn their expired key is in use.
   */
  async sendApiKeyExpiredUse(ctx: ApiKeyExpiredUseContext): Promise<void> {
    await this.send(
      ctx.email,
      `Security notice: expired API key "${ctx.keyName}" was used`,
      apiKeyExpiredUseTemplate(ctx, this.brand),
    );
  }
}
