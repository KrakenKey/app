import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { OrganizationsService } from './organizations.service';
import { OrganizationImpactService } from './organization-impact.service';
import { OrganizationsController } from './organizations.controller';
import { Organization } from './entities/organization.entity';
import { OrganizationInvitation } from './entities/organization-invitation.entity';
import { User } from '../users/entities/user.entity';
import { BillingModule } from '../billing/billing.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([Organization, OrganizationInvitation, User]),
    BillingModule,
  ],
  controllers: [OrganizationsController],
  providers: [OrganizationsService, OrganizationImpactService],
  exports: [OrganizationsService],
})
export class OrganizationsModule {}
