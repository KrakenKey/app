import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsDateString,
  ArrayMaxSize,
  IsArray,
  ValidateNested,
  IsBoolean,
  IsInt,
  IsNumber,
  Matches,
  MaxLength,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * Key exchange group and key curve names: a letter or digit, then letters,
 * digits and `_ . ( ) -` only. That covers IANA group names
 * (`X25519MLKEM768`), curve names (`P-256`) and Go's fallback for unnamed
 * groups (`CurveID(4660)`), and keeps the value safe to put in CSV exports
 * as is (no leading `-` that a spreadsheet would read as a formula).
 */
const ALGORITHM_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.()-]*$/;
export const KEY_EXCHANGE_MAX_LENGTH = 64;
export const KEY_CURVE_MAX_LENGTH = 32;

export class EndpointDto {
  @ApiProperty({ example: 'example.com' })
  @IsString()
  @IsNotEmpty()
  host: string;

  @ApiProperty({ example: 443 })
  @IsInt()
  port: number;

  @ApiPropertyOptional({ example: 'example.com' })
  @IsOptional()
  @IsString()
  sni?: string;
}

export class ConnectionResultDto {
  @ApiProperty()
  @IsBoolean()
  success: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  error?: string;

  @ApiPropertyOptional({ example: 42 })
  @IsOptional()
  @IsNumber()
  latencyMs?: number;

  @ApiPropertyOptional({ example: 'TLS 1.3' })
  @IsOptional()
  @IsString()
  tlsVersion?: string;

  @ApiPropertyOptional({ example: 'TLS_AES_256_GCM_SHA384' })
  @IsOptional()
  @IsString()
  cipherSuite?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  ocspStapled?: boolean;

  /**
   * Negotiated key exchange group. Whether it is post-quantum is worked out
   * by the API from this name; a client-sent `postQuantum` flag is stripped.
   */
  @ApiPropertyOptional({
    example: 'X25519MLKEM768',
    maxLength: KEY_EXCHANGE_MAX_LENGTH,
    description:
      'Negotiated key exchange group, e.g. X25519MLKEM768, X25519 or P-256',
  })
  @IsOptional()
  @IsString()
  @MaxLength(KEY_EXCHANGE_MAX_LENGTH)
  @Matches(ALGORITHM_NAME_PATTERN, {
    message:
      'keyExchange must start with a letter or digit and contain only letters, digits and _ . ( ) -',
  })
  keyExchange?: string;
}

export class CertificateResultDto {
  @ApiPropertyOptional({ example: 'CN=example.com' })
  @IsOptional()
  @IsString()
  subject?: string;

  @ApiPropertyOptional({ example: ['example.com', 'www.example.com'] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  sans?: string[];

  @ApiPropertyOptional({ example: "CN=Let's Encrypt Authority X3" })
  @IsOptional()
  @IsString()
  issuer?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  serialNumber?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  notBefore?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  notAfter?: string;

  @ApiPropertyOptional({ example: 243 })
  @IsOptional()
  @IsInt()
  daysUntilExpiry?: number;

  @ApiPropertyOptional({ example: 'RSA' })
  @IsOptional()
  @IsString()
  keyType?: string;

  @ApiPropertyOptional({ example: 2048 })
  @IsOptional()
  @IsInt()
  keySize?: number;

  @ApiPropertyOptional({
    example: 'P-256',
    maxLength: KEY_CURVE_MAX_LENGTH,
    description: 'Curve of an ECDSA leaf key: P-256, P-384 or P-521',
  })
  @IsOptional()
  @IsString()
  @MaxLength(KEY_CURVE_MAX_LENGTH)
  @Matches(ALGORITHM_NAME_PATTERN, {
    message:
      'keyCurve must start with a letter or digit and contain only letters, digits and _ . ( ) -',
  })
  keyCurve?: string;

  @ApiPropertyOptional({ example: 'sha256WithRSAEncryption' })
  @IsOptional()
  @IsString()
  signatureAlgorithm?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  fingerprint?: string;

  @ApiPropertyOptional({ example: 3 })
  @IsOptional()
  @IsInt()
  chainDepth?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  chainComplete?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  trusted?: boolean;
}

export class ScanResultDto {
  @ApiProperty()
  @ValidateNested()
  @Type(() => EndpointDto)
  endpoint: EndpointDto;

  @ApiProperty()
  @ValidateNested()
  @Type(() => ConnectionResultDto)
  connection: ConnectionResultDto;

  @ApiPropertyOptional()
  @IsOptional()
  @ValidateNested()
  @Type(() => CertificateResultDto)
  certificate?: CertificateResultDto;
}

/** Most results one probe report may carry. */
export const MAX_REPORT_RESULTS = 1000;

export class SubmitReportDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  probeId: string;

  @ApiProperty({ enum: ['standalone', 'connected', 'hosted'] })
  @IsString()
  @IsNotEmpty()
  mode: string;

  @ApiPropertyOptional({ example: 'us-east-1' })
  @IsOptional()
  @IsString()
  region?: string;

  @ApiProperty()
  @IsDateString()
  timestamp: string;

  /**
   * At most MAX_REPORT_RESULTS per report. A connected probe scans at most
   * its owner's monitored endpoints (300 on Business), and the request body
   * limit (100 kB) already holds a report to roughly 100 to 150 results;
   * the bound stops a raised body limit from turning into unbounded work
   * per request.
   */
  @ApiProperty({ type: [ScanResultDto], maxItems: MAX_REPORT_RESULTS })
  @IsArray()
  @ArrayMaxSize(MAX_REPORT_RESULTS)
  @ValidateNested({ each: true })
  @Type(() => ScanResultDto)
  results: ScanResultDto[];
}
