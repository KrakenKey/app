import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import { Cron } from '@nestjs/schedule';
import { Queue } from 'bullmq';
import { Repository } from 'typeorm';
import { ScheduledJobLock } from '../../common/scheduling/scheduled-job-lock.service';
import { Organization } from '../../organizations/entities/organization.entity';
import { BillingService } from '../billing.service';
import type { OrgDissolutionJobPayload } from '../processors/org-dissolution.processor';

/** How long after a job's last failed attempt the dissolution is queued again. */
export const DISSOLUTION_RETRY_AFTER_MS = 60 * 60 * 1000;

/**
 * Hourly: queues the dissolution again for organizations still being
 * dissolved whose job failed on every attempt an hour or more ago, or whose
 * job is gone (Redis was unreachable or lost it). Runs once across API
 * processes (see ScheduledJobLock).
 */
@Injectable()
export class DissolutionRecoveryService {
  private readonly logger = new Logger(DissolutionRecoveryService.name);

  constructor(
    @InjectRepository(Organization)
    private readonly orgs: Repository<Organization>,
    @InjectQueue('orgDissolution')
    private readonly queue: Queue<OrgDissolutionJobPayload>,
    private readonly billing: BillingService,
    private readonly jobLock: ScheduledJobLock,
  ) {}

  @Cron('35 * * * *')
  async recover(): Promise<void> {
    await this.jobLock.runOnce('dissolution-recovery', () =>
      this.requeueStuck(),
    );
  }

  /** Returns the ids of the organizations queued again. */
  async requeueStuck(): Promise<string[]> {
    const dissolving = await this.orgs.find({
      where: { status: 'dissolving' },
      select: { id: true },
    });
    const requeued: string[] = [];
    for (const { id } of dissolving) {
      try {
        const job = await this.queue.getJob(`dissolve-${id}`);
        if (job) {
          if (!(await job.isFailed())) continue;
          const failedAt = job.finishedOn ?? 0;
          if (Date.now() - failedAt < DISSOLUTION_RETRY_AFTER_MS) continue;
        }
        this.logger.warn(
          `Organization ${id} is still being dissolved; queueing it again${job ? ` (last error: ${job.failedReason})` : ' (no job)'}`,
        );
        // Keeps cancelSubscription of the failed job it replaces
        await this.billing.queueDissolution(id);
        requeued.push(id);
      } catch (err) {
        this.logger.error(
          `Could not queue the dissolution of ${id} again: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return requeued;
  }
}
