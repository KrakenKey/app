import { Module } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import Redis from 'ioredis';
import { TierAwareThrottlerGuard } from './guards/tier-aware-throttler.guard';
import { SubscriptionTierResolver } from '../billing/services/subscription-tier-resolver.service';
import { BillingModule } from '../billing/billing.module';
import { TIER_RESOLVER } from './interfaces/tier-resolver.interface';
import { API_KEY_USER_RESOLVER } from './interfaces/api-key-user-resolver.interface';
import { AuthModule } from '../auth/auth.module';
import { ApiKeyUserResolverService } from '../auth/services/api-key-user-resolver.service';
import { SESSION_USER_RESOLVER } from './interfaces/session-user-resolver.interface';
import { SessionUserResolverService } from '../auth/services/session-user-resolver.service';

@Module({
  imports: [
    BillingModule,
    AuthModule,
    ThrottlerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        throttlers: [
          {
            name: 'default',
            ttl: 60_000,
            limit: 30,
          },
        ],
        storage: new ThrottlerStorageRedisService(
          new Redis({
            host: configService.get<string>('KK_BULLMQ_HOST', 'localhost'),
            port: parseInt(configService.get('KK_BULLMQ_PORT', '6379')),
            password:
              configService.get<string>('KK_BULLMQ_PASSWORD', '') || undefined,
            keyPrefix: 'throttle:',
          }),
        ),
      }),
    }),
  ],
  providers: [
    {
      provide: TIER_RESOLVER,
      useClass: SubscriptionTierResolver,
    },
    {
      provide: API_KEY_USER_RESOLVER,
      useExisting: ApiKeyUserResolverService,
    },
    {
      provide: SESSION_USER_RESOLVER,
      useExisting: SessionUserResolverService,
    },
    {
      provide: APP_GUARD,
      useClass: TierAwareThrottlerGuard,
    },
  ],
  exports: [TIER_RESOLVER],
})
export class KKThrottlerModule {}
