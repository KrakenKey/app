import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository, type FindOptionsSelect } from 'typeorm';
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

/**
 * The user fields funnel code reads. The funnel columns are not selected by
 * default (see the User entity), so they have to be named.
 */
export const FUNNEL_USER_SELECT = {
  id: true,
  username: true,
  email: true,
  createdAt: true,
  firstDomainAddedAt: true,
  firstDomainVerifiedAt: true,
  firstCertIssuedAt: true,
  firstCertRenewedAt: true,
  firstPaidAt: true,
  isInternal: true,
  signupSource: true,
} as const satisfies FindOptionsSelect<User>;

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
   * Copies firstPaidAt from an organization's previous owner to its new one,
   * so the first-payment sweep doesn't report the organization's existing
   * subscription as a new one. Never throws.
   */
  async carryFirstPaid(fromUserId: string, toUserId: string): Promise<void> {
    try {
      const from = await this.userRepo.findOne({
        where: { id: fromUserId },
        select: { id: true, firstPaidAt: true },
      });
      if (!from?.firstPaidAt) return;
      await this.userRepo.update(
        { id: toUserId, firstPaidAt: IsNull() },
        { firstPaidAt: from.firstPaidAt },
      );
    } catch (err) {
      this.logger.error(
        'Failed to carry firstPaidAt over to the new organization owner',
        err instanceof Error ? err.stack : err,
      );
    }
  }

  /**
   * Records one event. Never throws.
   *
   * Pass `user` when it is already loaded (with isInternal), and always for
   * account.deleted, whose user row is already gone. account.deleted rows
   * are stored without a userId and the notice doesn't say whose account it
   * was, so nothing about a deleted account is kept.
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
        (userId
          ? await this.userRepo.findOne({
              where: { id: userId },
              select: FUNNEL_USER_SELECT,
            })
          : null);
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
          // No account details in the subject: it is also logged
          `[KK funnel] ${event}`,
          opsNotificationText(
            event,
            clean,
            event === 'account.deleted' ? null : user,
          ),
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

/** `user` is null when the notice must not say whose account it is. */
export function opsNotificationText(
  event: FunnelEvent,
  props: FunnelProps,
  user: User | null,
  now: Date = new Date(),
): string {
  const details = Object.entries(props)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(' ');
  return [
    `event:            ${event}${details ? ` (${details})` : ''}`,
    `at:               ${now.toISOString()}`,
    ...(user
      ? [
          `user:             ${user.username} <${user.email}>`,
          `user id:          ${user.id}`,
          `signed up:        ${yesNo(user.createdAt)}`,
          `source:           ${user.signupSource ?? 'unknown'}`,
          `domain added:     ${yesNo(user.firstDomainAddedAt)}`,
          `domain verified:  ${yesNo(user.firstDomainVerifiedAt)}`,
          `cert issued:      ${yesNo(user.firstCertIssuedAt)}`,
          `cert renewed:     ${yesNo(user.firstCertRenewedAt)}`,
          `paid:             ${yesNo(user.firstPaidAt)}`,
        ]
      : []),
    '',
    'Sent because KK_OPS_NOTIFY_EMAIL is set. Internal accounts (KK_INTERNAL_USER_EMAILS) are never reported.',
  ].join('\n');
}
