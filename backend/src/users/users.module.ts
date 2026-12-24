import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { registerQueue } from '../common/redis/fail-fast-queue';
import { UsersService } from './users.service';
import { UsersController } from './users.controller';
import { AccountDeletionService } from './services/account-deletion.service';
import {
  SIGN_IN_DELETION_QUEUE,
  SignInAccountService,
} from './services/sign-in-account.service';
import { SignInDeletionProcessor } from './processors/sign-in-deletion.processor';
import { User } from './entities/user.entity';
import { Domain } from '../domains/entities/domain.entity';
import { TlsCrt } from '../certs/tls/entities/tls-crt.entity';
import { UserApiKey } from '../auth/entities/user-api-key.entity';
import { Feedback } from '../feedback/entities/feedback.entity';
import { TlsModule } from '../certs/tls/tls.module';
import { BillingModule } from '../billing/billing.module';
import { Organization } from '../organizations/entities/organization.entity';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      User,
      Domain,
      TlsCrt,
      UserApiKey,
      Feedback,
      Organization,
    ]),
    registerQueue({ name: SIGN_IN_DELETION_QUEUE }),
    TlsModule,
    BillingModule,
  ],
  controllers: [UsersController],
  providers: [
    UsersService,
    AccountDeletionService,
    SignInAccountService,
    SignInDeletionProcessor,
  ],
  exports: [UsersService],
})
export class UsersModule {}
