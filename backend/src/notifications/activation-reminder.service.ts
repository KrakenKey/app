import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, LessThan, Repository } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { EmailService } from './email.service';
import { ScheduledJobLock } from '../common/scheduling/scheduled-job-lock.service';

@Injectable()
export class ActivationReminderService {
  private readonly logger = new Logger(ActivationReminderService.name);

  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly emailService: EmailService,
    private readonly jobLock: ScheduledJobLock,
  ) {}

  /** Daily at 10:00; once across API processes (see ScheduledJobLock). */
  @Cron('0 10 * * *')
  async sendActivationReminders(): Promise<void> {
    await this.jobLock.runOnce('activation-reminder', () =>
      this.sendReminders(),
    );
  }

  private async sendReminders(): Promise<void> {
    const cutoff = new Date();
    cutoff.setHours(cutoff.getHours() - 24);

    const inactiveUsers = await this.userRepo.find({
      where: {
        firstDomainAddedAt: IsNull(),
        onboardingEmailSentAt: IsNull(),
        createdAt: LessThan(cutoff),
      },
    });

    if (inactiveUsers.length === 0) return;

    this.logger.log(
      `Sending activation reminders to ${inactiveUsers.length} user(s)`,
    );

    for (const user of inactiveUsers) {
      await this.emailService.sendActivationReminder({
        userId: user.id,
        username: user.username,
        email: user.email,
      });
      // Only this column: `user` was loaded before the whole batch was
      // emailed, and saving it would undo milestones set since then.
      await this.userRepo.update(user.id, {
        onboardingEmailSentAt: new Date(),
      });
    }
  }
}
