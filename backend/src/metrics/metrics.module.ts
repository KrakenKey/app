import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { registerQueue } from '../common/redis/fail-fast-queue';
import { MetricsService } from './metrics.service';
import { MetricsController } from './metrics.controller';
import { MetricsInterceptor } from './metrics.interceptor';
import { QueueMetricsService } from './queue-metrics.service';

@Global()
@Module({
  imports: [
    registerQueue(
      { name: 'tlsCertIssuance' },
      { name: 'orgDissolution' },
      { name: 'notifications' },
      { name: 'reportScan' },
      { name: 'signInDeletion' },
    ),
  ],
  controllers: [MetricsController],
  providers: [
    MetricsService,
    QueueMetricsService,
    {
      provide: APP_INTERCEPTOR,
      useClass: MetricsInterceptor,
    },
  ],
  exports: [MetricsService],
})
export class MetricsModule {}
