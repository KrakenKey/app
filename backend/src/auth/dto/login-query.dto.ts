import { Transform } from 'class-transformer';
import { IsIn, IsOptional } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { normalizeSignupSource } from '@krakenkey/shared';
import { LOGIN_SOURCES, type LoginSource } from '../login-sources';

export class RegisterQueryDto {
  @ApiPropertyOptional({
    description:
      'Where the visitor came from, for example "reddit/my-post". Kept with the account if this sign-in creates one. Lowercased and cut to 64 characters; never refused.',
    type: String,
    maxLength: 64,
  })
  @IsOptional()
  @Transform(({ value }) => normalizeSignupSource(value) ?? undefined)
  ref?: string;
}

export class LoginQueryDto extends RegisterQueryDto {
  @ApiPropertyOptional({
    description:
      'Sign in with an external account instead of showing the login page. "microsoft" accepts work, school and personal Microsoft accounts and creates a KrakenKey account on first sign-in.',
    enum: LOGIN_SOURCES,
  })
  @IsOptional()
  @IsIn(LOGIN_SOURCES)
  source?: LoginSource;
}

export class ConnectQueryDto {
  @ApiProperty({
    description: 'External account to connect to the signed-in account',
    enum: LOGIN_SOURCES,
  })
  @IsIn(LOGIN_SOURCES)
  source: LoginSource;
}
