import { IsString, MaxLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class InvitationTokenDto {
  @ApiProperty({
    description:
      'The token from the link in the invitation email (the part after `#token=`)',
  })
  @IsString()
  @MaxLength(128)
  token: string;
}
