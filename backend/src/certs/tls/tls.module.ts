import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TlsService } from './tls.service';
import { TlsController } from './tls.controller';
import { CsrUtilService } from './util/csr-util.service';
import { CertUtilService } from './util/cert-util.service';
import { TlsCrt } from './entities/tls-crt.entity';
import { AcmeChallengeTxtSeen } from './entities/acme-challenge-txt-seen.entity';
import { User } from '../../users/entities/user.entity';
import { registerQueue } from '../../common/redis/fail-fast-queue';
import { CertIssuerConsumer } from './processors/tls-crt-issuer.processor';
import { AcmeIssuerStrategy } from './strategies/acme-issuer.strategy';
import { CloudflareDnsStrategy } from './strategies/cloudflare-dns.strategy';
import { Route53DnsStrategy } from './strategies/route53-dns.strategy';
import { ConfigService } from '@nestjs/config';
import { DnsProvider } from './interfaces/dns-provider.interface';
import { DomainsModule } from '../../domains/domains.module';
import { BillingModule } from '../../billing/billing.module';
import { AriService } from './services/ari.service';
import { AriMonitorService } from './services/ari-monitor.service';
import { CertMonitorService } from './services/cert-monitor.service';
import { RenewalQueueService } from './services/renewal-queue.service';
import { ChallengeRecordSweeperService } from './services/challenge-record-sweeper.service';
import { ChallengeTxtSeenService } from './services/challenge-txt-seen.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([TlsCrt, User, AcmeChallengeTxtSeen]),
    registerQueue({
      name: 'tlsCertIssuance',
    }),
    DomainsModule,
    BillingModule,
  ],
  controllers: [TlsController],
  providers: [
    TlsService,
    CertMonitorService,
    RenewalQueueService,
    ChallengeRecordSweeperService,
    ChallengeTxtSeenService,
    AriService,
    AriMonitorService,
    CsrUtilService,
    CertUtilService,
    CertIssuerConsumer,
    AcmeIssuerStrategy,
    CloudflareDnsStrategy,
    Route53DnsStrategy,
    {
      provide: 'DNS_PROVIDER',
      useFactory: (
        config: ConfigService,
        cf: CloudflareDnsStrategy,
        r53: Route53DnsStrategy,
      ): DnsProvider => {
        const provider = config.get<string>('KK_DNS_PROVIDER') || 'cloudflare';
        return provider === 'route53' ? r53 : cf;
      },
      inject: [ConfigService, CloudflareDnsStrategy, Route53DnsStrategy],
    },
  ],
  exports: [AcmeIssuerStrategy],
})
export class TlsModule {}
