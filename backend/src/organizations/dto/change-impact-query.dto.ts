import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsNotEmpty, IsString, ValidateIf } from 'class-validator';
import { ORG_CHANGES, type OrgChange } from '@krakenkey/shared';

export class ChangeImpactQueryDto {
  @ApiProperty({ enum: ORG_CHANGES, description: 'The change to describe' })
  @IsIn(ORG_CHANGES)
  change: OrgChange;

  @ApiPropertyOptional({
    description:
      'The member it is about. Required unless the organization is deleted.',
  })
  @ValidateIf((q: ChangeImpactQueryDto) => q.change !== 'organization_deleted')
  @IsString()
  @IsNotEmpty()
  userId?: string;
}
