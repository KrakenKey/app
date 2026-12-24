import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Job } from 'bullmq';
import { Repository } from 'typeorm';
import { EmailService } from '../../notifications/email.service';
import { User } from '../entities/user.entity';
import {
  SIGN_IN_DELETION_QUEUE,
  SignInAccountService,
  type SignInDeletionJob,
} from '../services/sign-in-account.service';

@Processor(SIGN_IN_DELETION_QUEUE)
export class SignInDeletionProcessor extends WorkerHost {
  private readonly logger = new Logger(SignInDeletionProcessor.name);

  constructor(
    @InjectRepository(User)
    private readonly usersRepo: Repository<User>,
    private readonly signInAccounts: SignInAccountService,
    private readonly emailService: EmailService,
    private readonly config: ConfigService,
  ) {
    super();
  }

  async process(job: Job<SignInDeletionJob>): Promise<void> {
    const { userId } = job.data;
    // The deletion failed after this was queued, or the person signed in
    // again and has a new account.
    if (await this.usersRepo.existsBy({ id: userId })) {
      this.logger.warn(`Sign-in account kept, still in use: user=${userId}`);
      return;
    }
    await this.signInAccounts.delete(job.data);
    this.logger.log(`Sign-in account deleted: user=${userId}`);
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<SignInDeletionJob> | undefined, err: Error) {
    if (!job?.finishedOn) return; // a retry follows
    const { userId, email } = job.data;
    this.logger.error(
      `Sign-in account not deleted, delete it in Authentik: user=${userId}: ${err.message}`,
    );
    const to = this.config.get<string>('KK_OPS_NOTIFY_EMAIL')?.trim();
    if (!to) return;
    try {
      await this.emailService.sendOpsNotification(
        to,
        '[KK accounts] A sign-in account could not be deleted',
        [
          'Someone deleted their KrakenKey account, but their sign-in account is still in Authentik.',
          'Delete it there, unless it belongs to staff.',
          '',
          `Email: ${email}`,
          `Authentik uid: ${userId}`,
          `Reason: ${err.message}`,
        ].join('\n'),
      );
    } catch (e) {
      this.logger.error(
        `Could not send the notice: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}
