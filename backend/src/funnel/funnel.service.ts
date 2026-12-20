import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { MetricsService } from '../metrics/metrics.service';
import { EmailService } from '../notifications/email.service';
import { FunnelEventRecord } from './entities/funnel-event.entity';
import {
  DEFAULT_OPS_NOTIFY_EVENTS,
  FUNNEL_EVENTS,
  sanitizeFunnelProps,
} from './funnel-events';
import type {
  FirstMilestoneColumn,
  FunnelEvent,
  FunnelProps,
} from './funnel-events';
import {
  isInternalEmail,
  parseInternalAccounts,
  type InternalAccountMatcher,
} from './internal-accounts';

interface OpsNotifyRule {
  event: FunnelEvent;
  firstOnly: boolean;
}

/**
 * Records funnel events (see funnel-events.ts) and account milestones.
 *
 * Nothing here may break the action being recorded: record() and
 * markFirst() catch and log their own errors, and callers don't need to
 * wait for record() (`void this.funnel.record(...)`).
 *
 * Internal accounts (KK_INTERNAL_USER_EMAILS) get their milestone columns
 * set like any other account, but no event rows, no metric increments and
 * no ops notifications.
 */
@Injectable()
export class FunnelService {
  private readonly logger = new Logger(FunnelService.name);
  private readonly internal: InternalAccountMatcher;
  private readonly opsEmail: string | null;
  private readonly opsRules: OpsNotifyRule[];

  constructor(
    @InjectRepository(FunnelEventRecord)
    private readonly eventRepo: Repository<FunnelEventRecord>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly metrics: MetricsService,
    private readonly emailService: EmailService,
    config: ConfigService,
  ) {
    this.internal = parseInternalAccounts(
      config.get<string>('KK_INTERNAL_USER_EMAILS'),
    );
    this.opsEmail = config.get<string>('KK_OPS_NOTIFY_EMAIL')?.trim() || null;
    this.opsRules = parseOpsNotifyEvents(
      config.get<string>('KK_OPS_NOTIFY_EVENTS')?.trim() ||
        DEFAULT_OPS_NOTIFY_EVENTS,
    );
  }

  get internalAccounts(): InternalAccountMatcher {
    return this.internal;
  }

  /** Whether a new account with this email is internal. */
  isInternalEmail(email: string | null | undefined): boolean {
    return isInternalEmail(this.internal, email);
  }

  /** The configured ops notification address, or null when it is off. */
  get opsNotifyEmail(): string | null {
    return this.opsEmail;
  }

  /**
   * Sets a user's first-milestone column to now if it is still null.
   * Returns true only for the call that set it, so concurrent jobs can't
   * both treat the milestone as their first. False on any error.
   */
  async markFirst(
    userId: string | null | undefined,
    column: FirstMilestoneColumn,
  ): Promise<boolean> {
    if (!userId) return false;
    try {
      const result = await this.userRepo.update(
        { id: userId, [column]: IsNull() },
        { [column]: new Date() },
      );
      return (result.affected ?? 0) > 0;
    } catch (err) {
      this.logger.error(
        `Failed to set ${column} for user ${userId}`,
        err instanceof Error ? err.stack : err,
      );
      return false;
    }
  }

  /**
   * Records one event. Never throws.
   *
   * Pass `user` when it is already loaded, and always for account.deleted:
   * the row is gone by the time a lookup would run. account.deleted rows
   * are stored without a userId, since the user row is about to go.
   */
  async record(
    event: FunnelEvent,
    userId: string | null | undefined,
    props?: Record<string, unknown>,
    options: { user?: User | null } = {},
  ): Promise<void> {
    try {
      const user =
        options.user ??
        (userId ? await this.userRepo.findOneBy({ id: userId }) : null);
      if (user?.isInternal) return;

      const clean = sanitizeFunnelProps(event, props);
      await this.eventRepo.insert({
        event,
        userId: event === 'account.deleted' ? null : (user?.id ?? null),
        props: clean,
      });
      this.metrics.funnelEventsTotal.inc({ event });

      if (user && this.shouldNotify(event, clean)) {
        await this.emailService.sendOpsNotification(
          this.opsEmail!,
          `[KK funnel] ${event}: ${user.username}`,
          opsNotificationText(event, clean, user),
        );
      }
    } catch (err) {
      this.logger.error(
        `Failed to record funnel event ${event}`,
        err instanceof Error ? err.stack : err,
      );
    }
  }

  private shouldNotify(event: FunnelEvent, props: FunnelProps): boolean {
    if (!this.opsEmail) return false;
    return this.opsRules.some(
      (rule) =>
        rule.event === event && (!rule.firstOnly || props.first === true),
    );
  }
}

/**
 * Parses KK_OPS_NOTIFY_EVENTS: comma-separated event names, each
 * optionally followed by `:first`. Unknown names are ignored.
 */
export function parseOpsNotifyEvents(value: string): OpsNotifyRule[] {
  const rules: OpsNotifyRule[] = [];
  for (const raw of value.split(',')) {
    const [name, modifier] = raw.trim().split(':');
    if (!FUNNEL_EVENTS.includes(name as FunnelEvent)) continue;
    rules.push({ event: name as FunnelEvent, firstOnly: modifier === 'first' });
  }
  return rules;
}

function yesNo(date: Date | null | undefined): string {
  return date ? date.toISOString() : 'no';
}

export function opsNotificationText(
  event: FunnelEvent,
  props: FunnelProps,
  user: User,
  now: Date = new Date(),
): string {
  const details = Object.entries(props)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(' ');
  return [
    `event:            ${event}${details ? ` (${details})` : ''}`,
    `at:               ${now.toISOString()}`,
    `user:             ${user.username} <${user.email}>`,
    `user id:          ${user.id}`,
    `signed up:        ${yesNo(user.createdAt)}`,
    `domain added:     ${yesNo(user.firstDomainAddedAt)}`,
    `domain verified:  ${yesNo(user.firstDomainVerifiedAt)}`,
    `cert issued:      ${yesNo(user.firstCertIssuedAt)}`,
    `cert renewed:     ${yesNo(user.firstCertRenewedAt)}`,
    `paid:             ${yesNo(user.firstPaidAt)}`,
    '',
    'Sent because KK_OPS_NOTIFY_EMAIL is set. Internal accounts (KK_INTERNAL_USER_EMAILS) are never reported.',
  ].join('\n');
}
