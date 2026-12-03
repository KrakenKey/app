import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  API_KEY_RESTRICTION_LIMITS,
  CONNECTOR_KEY_ALGORITHMS,
  CONNECTOR_SCOPES,
  type ConnectorKeyAlgorithm,
  type ConnectorScope,
} from '@krakenkey/shared';
import {
  ANY_PUBLIC_KEY_PATTERN,
  ANY_SIGNATURE_PATTERN,
  NONCE_PATTERN,
  TIMESTAMP_PATTERN,
} from '../connector-crypto';

const PUBLIC_KEY_DESCRIPTION =
  'Ed25519: standard base64 (padded) of the raw 32-byte key. ECDSA P-384: standard base64 of the SubjectPublicKeyInfo DER (120 bytes, uncompressed point).';
const PUBLIC_KEY_MESSAGE = (field: string) =>
  `${field} must be an Ed25519 key (base64 of the raw 32 bytes) or an ECDSA P-384 key (base64 of its SPKI DER)`;
const SIGNATURE_MESSAGE = (field: string) =>
  `${field} must be the standard base64 of an Ed25519 signature (64 bytes) or an ECDSA P-384 signature (DER)`;

/** Printable ASCII without spaces, for version, os and arch. */
const AGENT_INFO_PATTERN = /^[\x21-\x7E]+$/;

/**
 * Names and labels: any printable text, but no control or invisible format
 * characters (newlines, bidi overrides), which could forge log lines or
 * disguise a name in emails and alerts.
 */
export const DISPLAY_TEXT_PATTERN = /^[^\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}]+$/u;
const DISPLAY_TEXT_MESSAGE = (field: string) =>
  `${field} must not contain control or invisible characters`;

/** Largest id Postgres INTEGER columns hold. */
export const MAX_INT4 = 2147483647;

export class CreateConnectorDto {
  @ApiProperty({ example: 'web-01', minLength: 1, maxLength: 64 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  @Matches(DISPLAY_TEXT_PATTERN, { message: DISPLAY_TEXT_MESSAGE('name') })
  name: string;

  @ApiPropertyOptional({
    description: 'Customer or site the connector runs for',
    example: 'Acme Corp',
    minLength: 1,
    maxLength: 64,
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  @Matches(DISPLAY_TEXT_PATTERN, {
    message: DISPLAY_TEXT_MESSAGE('clientLabel'),
  })
  clientLabel?: string;

  @ApiProperty({
    enum: CONNECTOR_SCOPES,
    isArray: true,
    description:
      'Scopes of the keys the connector gets. Must include certs:read.',
  })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @IsIn(CONNECTOR_SCOPES, { each: true })
  scopes: ConnectorScope[];

  @ApiPropertyOptional({
    type: [Number],
    description:
      'Certificates the connector may use. At least one of allowedCertIds and allowedDomainIds is required.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(API_KEY_RESTRICTION_LIMITS.certs)
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(MAX_INT4, { each: true })
  allowedCertIds?: number[];

  @ApiPropertyOptional({
    type: [String],
    description:
      'Domains the connector may use certificates for. At least one of allowedCertIds and allowedDomainIds is required.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(API_KEY_RESTRICTION_LIMITS.domains)
  @IsUUID('all', { each: true })
  allowedDomainIds?: string[];
}

export class UpdateConnectorDto {
  @ApiPropertyOptional({ minLength: 1, maxLength: 64 })
  @ValidateIf((o: UpdateConnectorDto) => o.name !== undefined)
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  @Matches(DISPLAY_TEXT_PATTERN, { message: DISPLAY_TEXT_MESSAGE('name') })
  name?: string;

  @ApiPropertyOptional({
    nullable: true,
    maxLength: 64,
    description: 'null clears it',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  @Matches(DISPLAY_TEXT_PATTERN, {
    message: DISPLAY_TEXT_MESSAGE('clientLabel'),
  })
  clientLabel?: string | null;

  @ApiPropertyOptional({
    enum: CONNECTOR_SCOPES,
    isArray: true,
    description:
      'Replaces the scopes. Must include certs:read. Changing it revokes live keys.',
  })
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @IsIn(CONNECTOR_SCOPES, { each: true })
  scopes?: ConnectorScope[];

  @ApiPropertyOptional({
    type: [Number],
    nullable: true,
    description:
      'Replaces the certificate restriction; [] or null clears it. At least one restriction must remain. Changing it revokes live keys.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(API_KEY_RESTRICTION_LIMITS.certs)
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(MAX_INT4, { each: true })
  allowedCertIds?: number[] | null;

  @ApiPropertyOptional({
    type: [String],
    nullable: true,
    description:
      'Replaces the domain restriction; [] or null clears it. At least one restriction must remain. Changing it revokes live keys.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(API_KEY_RESTRICTION_LIMITS.domains)
  @IsUUID('all', { each: true })
  allowedDomainIds?: string[] | null;
}

export class ConnectorEnrollDto {
  @ApiProperty({
    description: 'Enrollment token from the dashboard (kkce_...)',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  token: string;

  @ApiPropertyOptional({
    enum: CONNECTOR_KEY_ALGORITHMS,
    default: 'ed25519',
    description:
      'Algorithm of publicKey. Left out, the key is Ed25519 (connectors from before P-384).',
  })
  @IsOptional()
  @IsIn(CONNECTOR_KEY_ALGORITHMS)
  keyAlgorithm?: ConnectorKeyAlgorithm;

  @ApiProperty({ description: PUBLIC_KEY_DESCRIPTION })
  @IsString()
  @Matches(ANY_PUBLIC_KEY_PATTERN, { message: PUBLIC_KEY_MESSAGE('publicKey') })
  publicKey: string;

  @ApiProperty({ example: '0.2.0', maxLength: 64 })
  @IsString()
  @Matches(AGENT_INFO_PATTERN, { message: 'version must be printable ASCII' })
  @MaxLength(64)
  version: string;

  @ApiProperty({ example: 'linux', maxLength: 32 })
  @IsString()
  @Matches(AGENT_INFO_PATTERN, { message: 'os must be printable ASCII' })
  @MaxLength(32)
  os: string;

  @ApiProperty({ example: 'amd64', maxLength: 32 })
  @IsString()
  @Matches(AGENT_INFO_PATTERN, { message: 'arch must be printable ASCII' })
  @MaxLength(32)
  arch: string;
}

class SignedConnectorRequestDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  connectorId: string;

  @ApiProperty({
    description: 'RFC 3339 UTC with second precision',
    example: '2026-10-10T14:00:00Z',
  })
  @Matches(TIMESTAMP_PATTERN, {
    message: 'timestamp must be RFC 3339 UTC with second precision',
  })
  timestamp: string;

  @ApiProperty({
    description:
      'base64url (no padding) of at least 16 random bytes, at most 64 characters',
  })
  @Matches(NONCE_PATTERN, {
    message: 'nonce must be base64url without padding, 22 to 64 characters',
  })
  nonce: string;

  @ApiProperty({
    description:
      'Standard base64 of the signature by the current key: 64 bytes for Ed25519, ASN.1 DER for ECDSA P-384 (SHA-384). Verified with the algorithm stored for the connector.',
  })
  @IsString()
  @Matches(ANY_SIGNATURE_PATTERN, { message: SIGNATURE_MESSAGE('signature') })
  signature: string;
}

export class ConnectorTokenDto extends SignedConnectorRequestDto {}

export class ConnectorRotateDto extends SignedConnectorRequestDto {
  @ApiPropertyOptional({
    enum: CONNECTOR_KEY_ALGORITHMS,
    default: 'ed25519',
    description:
      'Algorithm of newPublicKey. Left out, the new key is Ed25519. A rotation to a weaker algorithm is refused.',
  })
  @IsOptional()
  @IsIn(CONNECTOR_KEY_ALGORITHMS)
  newKeyAlgorithm?: ConnectorKeyAlgorithm;

  @ApiProperty({ description: `The new key. ${PUBLIC_KEY_DESCRIPTION}` })
  @IsString()
  @Matches(ANY_PUBLIC_KEY_PATTERN, {
    message: PUBLIC_KEY_MESSAGE('newPublicKey'),
  })
  newPublicKey: string;

  @ApiPropertyOptional({
    description:
      'Signature by the new key over the same message (V2), proving the connector holds it. Required unless both keys are Ed25519.',
  })
  @IsOptional()
  @IsString()
  @Matches(ANY_SIGNATURE_PATTERN, {
    message: SIGNATURE_MESSAGE('newKeySignature'),
  })
  newKeySignature?: string;
}
