import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../users/entities/user.entity';
import { FunnelEventRecord } from './entities/funnel-event.entity';
import { FunnelService } from './funnel.service';
import { FunnelJobsService } from './funnel-jobs.service';

/**
 * Funnel events, account milestones and ops notifications. Global, like
 * MetricsModule and NotificationsModule, because the events are recorded
 * from most feature modules. It uses EmailService and MetricsService
 * through their global modules, so it imports neither (no cycles).
 */
@Global()
@Module({
  imports: [TypeOrmModule.forFeature([FunnelEventRecord, User])],
  providers: [FunnelService, FunnelJobsService],
  exports: [FunnelService],
})
export class FunnelModule {}
