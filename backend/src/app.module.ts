import { Module } from '@nestjs/common';
import { readFileSync } from 'fs';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { CertsModule } from './certs/certs.module';
import { BullModule } from '@nestjs/bullmq';
import { redisServer } from './common/redis/redis-client';
import { ScheduleModule } from '@nestjs/schedule';
import { AuthModule } from './auth/auth.module';
import { ApiKeyAccessModule } from './auth/access/api-key-access.module';
import { UsersModule } from './users/users.module';
import { DomainsModule } from './domains/domains.module';
import { KKThrottlerModule } from './throttler/throttler.module';
import { HealthModule } from './health/health.module';
import { FeedbackModule } from './feedback/feedback.module';
import { MetricsModule } from './metrics/metrics.module';
import { NotificationsModule } from './notifications/notifications.module';
import { FunnelModule } from './funnel/funnel.module';
import { BillingModule } from './billing/billing.module';
import { OrganizationsModule } from './organizations/organizations.module';
import { ProbesModule } from './probes/probes.module';
import { EndpointsModule } from './endpoints/endpoints.module';
import { PublicScanModule } from './public-scan/public-scan.module';
import { ReportsModule } from './reports/reports.module';
import { ConnectorsModule } from './connectors/connectors.module';
import { ScheduledJobLockModule } from './common/scheduling/scheduled-job-lock.module';

/**
 * How long to wait for a database connection before giving up with a 503.
 * Also applies when every pooled connection is in use.
 */
const DB_CONNECTION_TIMEOUT_MS = 5_000;

@Module({
  imports: [
    CertsModule,
    HealthModule,
    ScheduleModule.forRoot(),
    ScheduledJobLockModule,
    ConfigModule.forRoot({ isGlobal: true }),
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      useFactory: (configService: ConfigService) => ({
        type: 'postgres',
        host: configService.get('KK_DB_HOST'),
        port: parseInt(configService.get('KK_DB_PORT', '5432')),
        username: configService.get('KK_DB_USERNAME'),
        password: configService.get('KK_DB_PASSWORD'),
        database: configService.get('KK_DB_DATABASE'),
        entities: [__dirname + '/**/*.entity{.ts,.js}'],
        migrations: [__dirname + '/migrations/*{.ts,.js}'],
        migrationsRun: true,
        ssl:
          configService.get('KK_DB_SSL') === 'true'
            ? {
                rejectUnauthorized: true,
                ca: readFileSync(
                  configService.get('KK_DB_SSL_CA', '/certs/postgres/ca.crt'),
                  'utf8',
                ),
              }
            : false,
        synchronize: false,
        // Without it, requests wait as long as Postgres doesn't answer
        extra: { connectionTimeoutMillis: DB_CONNECTION_TIMEOUT_MS },
      }),
      inject: [ConfigService],
    }),
    BullModule.forRootAsync({
      useFactory: (configService: ConfigService) => ({
        connection: redisServer(configService),
      }),
      imports: [ConfigModule],
      inject: [ConfigService],
    }),
    KKThrottlerModule,
    AuthModule,
    ApiKeyAccessModule,
    UsersModule,
    DomainsModule,
    BillingModule,
    FeedbackModule,
    MetricsModule,
    NotificationsModule,
    FunnelModule,
    OrganizationsModule,
    ProbesModule,
    EndpointsModule,
    PublicScanModule,
    ReportsModule,
    ConnectorsModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
