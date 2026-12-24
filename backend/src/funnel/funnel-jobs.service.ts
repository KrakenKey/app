import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { MoreThanOrEqual, Repository } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { MetricsService } from '../metrics/metrics.service';
import { EmailService } from '../notifications/email.service';
import { ScheduledJobLock } from '../common/scheduling/scheduled-job-lock.service';
import { FunnelEventRecord } from './entities/funnel-event.entity';
import { FUNNEL_USER_SELECT, FunnelService } from './funnel.service';
import { FUNNEL_STAGES } from './funnel-events';

/** funnel_events rows older than this are deleted. */
export const FUNNEL_EVENT_RETENTION_DAYS = 400;

/** The weekly digest lists outside accounts created in this many days. */
export const DIGEST_WINDOW_DAYS = 14;

/** A digest entry is flagged when it is this old without a verified domain. */
export const STALLED_AFTER_DAYS = 3;

const DAY_MS = 86_400_000;

/**
 * Scheduled funnel work:
 *
 * - at startup, marks accounts matching KK_INTERNAL_USER_EMAILS internal
 *   (never clears the flag: that is a manual change);
 * - every 5 minutes in every API process, refreshes the funnel_users gauge
 *   (a gauge is per process, so each one keeps its own up to date);
 * - every 5 minutes, records the first paid plan of accounts that have one
 *   (read from subscriptions rather than hooked into each billing path:
 *   Stripe, Microsoft and AWS all end in an active row). Every process runs
 *   it: markFirst lets only one of them record an account, and
 *   ScheduledJobLock is only for jobs that run at most once an hour;
 * - daily at 04:45, deletes old funnel_events rows;
 * - Mondays at 07:30, emails the weekly digest to KK_OPS_NOTIFY_EMAIL.
 */
@Injectable()
export class FunnelJobsService implements OnApplicationBootstrap {
  private readonly logger = new Logger(FunnelJobsService.name);

  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(FunnelEventRecord)
    private readonly eventRepo: Repository<FunnelEventRecord>,
    private readonly funnel: FunnelService,
    private readonly metrics: MetricsService,
    private readonly emailService: EmailService,
    private readonly jobLock: ScheduledJobLock,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.syncInternalAccounts();
    await this.refreshGauges();
  }

  /** Marks existing accounts that match KK_INTERNAL_USER_EMAILS. */
  async syncInternalAccounts(): Promise<number> {
    const { emails, domains } = this.funnel.internalAccounts;
    if (emails.length === 0 && domains.length === 0) return 0;
    try {
      const result = await this.userRepo
        .createQueryBuilder()
        .update(User)
        .set({ isInternal: true })
        .where('"isInternal" = false')
        .andWhere(
          `(lower(email) = ANY(:emails) OR lower(split_part(email, '@', 2)) = ANY(:domains))`,
          { emails, domains },
        )
        .execute();
      const marked = result.affected ?? 0;
      if (marked > 0) {
        this.logger.log(`Marked ${marked} account(s) internal`);
      }
      return marked;
    } catch (err) {
      this.logger.error(
        'Failed to sync internal accounts',
        err instanceof Error ? err.stack : err,
      );
      return 0;
    }
  }

  @Cron('*/5 * * * *')
  async refreshGauges(): Promise<void> {
    try {
      const select = FUNNEL_STAGES.map(
        ({ stage, column }) => `COUNT("${column}")::int AS "${stage}"`,
      ).join(', ');
      const rows: Record<string, number>[] = await this.userRepo.query(
        `SELECT ${select} FROM "user" WHERE "isInternal" = false`,
      );
      const counts = rows[0] ?? {};
      for (const { stage } of FUNNEL_STAGES) {
        this.metrics.funnelUsers.set({ stage }, Number(counts[stage] ?? 0));
      }
    } catch (err) {
      this.logger.error(
        'Failed to refresh funnel gauges',
        err instanceof Error ? err.stack : err,
      );
    }
  }

  @Cron('*/5 * * * *')
  async recordFirstPayments(): Promise<void> {
    try {
      await this.sweepFirstPayments();
    } catch (err) {
      this.logger.error(
        'Failed to record first payments',
        err instanceof Error ? err.stack : err,
      );
    }
  }

  /**
   * Accounts without firstPaidAt that have an active paid subscription of
   * their own, or own an organization that has one.
   */
  async sweepFirstPayments(): Promise<number> {
    const rows: { userId: string; plan: string; source: string }[] =
      await this.userRepo.query(
        `SELECT DISTINCT ON (u.id) u.id AS "userId", s.plan, s.source
           FROM "user" u
           JOIN "subscription" s
             ON s."userId" = u.id
             OR (u."organizationId" IS NOT NULL
                 AND s."organizationId" = u."organizationId"
                 AND u.role = 'owner')
          WHERE u."firstPaidAt" IS NULL
            AND s.status = 'active'
            AND s.plan <> 'free'
          ORDER BY u.id, s."createdAt"`,
      );
    let recorded = 0;
    for (const row of rows) {
      if (await this.funnel.markFirst(row.userId, 'firstPaidAt')) {
        await this.funnel.record('subscription.started', row.userId, {
          plan: row.plan,
          source: row.source,
        });
        recorded++;
      }
    }
    return recorded;
  }

  @Cron('45 4 * * *')
  async deleteOldEvents(): Promise<void> {
    await this.jobLock.runOnce('funnel-event-retention', async () => {
      const cutoff = new Date(
        Date.now() - FUNNEL_EVENT_RETENTION_DAYS * DAY_MS,
      );
      const result = await this.eventRepo
        .createQueryBuilder()
        .delete()
        .where('"occurredAt" < :cutoff', { cutoff })
        .execute();
      if (result.affected) {
        this.logger.log(`Deleted ${result.affected} old funnel event(s)`);
      }
    });
  }

  @Cron('30 7 * * 1')
  async sendWeeklyDigest(): Promise<void> {
    const to = this.funnel.opsNotifyEmail;
    if (!to) return;
    await this.jobLock.runOnce('funnel-weekly-digest', async () => {
      const now = new Date();
      const users = await this.userRepo.find({
        select: FUNNEL_USER_SELECT,
        where: {
          isInternal: false,
          createdAt: MoreThanOrEqual(
            new Date(now.getTime() - DIGEST_WINDOW_DAYS * DAY_MS),
          ),
        },
        order: { createdAt: 'ASC' },
      });
      await this.emailService.sendOpsNotification(
        to,
        `[KK funnel] Weekly digest: ${users.length} new account(s) in ${DIGEST_WINDOW_DAYS} days`,
        weeklyDigestText(users, now),
      );
    });
  }
}

function stamp(date: Date | null | undefined): string {
  return date ? date.toISOString().slice(0, 10) : '-';
}

export function weeklyDigestText(users: User[], now: Date): string {
  const header = [
    `Outside accounts created in the last ${DIGEST_WINDOW_DAYS} days (to ${now.toISOString().slice(0, 10)}).`,
    `STALLED: older than ${STALLED_AFTER_DAYS} days without a verified domain.`,
    '',
  ];
  if (users.length === 0) {
    return [...header, 'No new accounts.'].join('\n');
  }
  const lines = users.map((u) => {
    const stalled =
      !u.firstDomainVerifiedAt &&
      now.getTime() - u.createdAt.getTime() > STALLED_AFTER_DAYS * DAY_MS;
    return [
      `${stalled ? 'STALLED ' : ''}${u.username} <${u.email}> (id ${u.id})`,
      `  signed up ${stamp(u.createdAt)} | source ${u.signupSource ?? 'unknown'} | domain added ${stamp(u.firstDomainAddedAt)} | verified ${stamp(u.firstDomainVerifiedAt)} | cert ${stamp(u.firstCertIssuedAt)} | renewed ${stamp(u.firstCertRenewedAt)} | paid ${stamp(u.firstPaidAt)}`,
    ].join('\n');
  });
  return [...header, ...lines].join('\n');
}
