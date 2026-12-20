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
  MaxLength,
  Min,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  API_KEY_RESTRICTION_LIMITS,
  API_KEY_SCOPES,
  GITHUB_OIDC_MAX_LIST_ENTRIES,
  type ApiKeyScope,
} from '@krakenkey/shared';

/** `owner/name`, GitHub's character rules. */
export const REPOSITORY_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
/** GitHub's numeric repository id, as a string. */
export const REPOSITORY_ID_PATTERN = /^[1-9][0-9]{0,19}$/;
/** A full ref, optionally ending in `*` for a prefix match. */
export const REF_PATTERN = /^refs\/[A-Za-z0-9._/-]+\*?$|^refs\/\*$/;
/** A GitHub Actions event name, e.g. `push` or `workflow_dispatch`. */
export const EVENT_PATTERN = /^[a-z][a-z_]{0,63}$/;
/**
 * A workflow file in the policy's repository. GitHub only runs files directly
 * in .github/workflows, so subfolders are refused.
 */
export const WORKFLOW_PATTERN =
  /^\.github\/workflows\/[A-Za-z0-9._-]{1,200}\.ya?ml$/;

export class GithubOidcExchangeDto {
  @ApiProperty({ description: 'GitHub Actions OIDC token (JWT)' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(8192)
  token: string;

  @ApiPropertyOptional({
    description:
      'Trust policy id; needed only when several policies match the repository',
  })
  @IsOptional()
  @IsUUID()
  trustId?: string;
}

export class CreateGithubOidcTrustDto {
  @ApiProperty({ example: 'pfe renewal' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name: string;

  @ApiProperty({ example: 'krakenkey/website' })
  @Matches(REPOSITORY_PATTERN, { message: 'repository must be owner/name' })
  repository: string;

  @ApiPropertyOptional({
    description:
      "GitHub's numeric repository id, to pin the policy before its first run. Find it with `gh api repos/OWNER/NAME --jq .id`. Public repositories are looked up automatically when omitted.",
    example: '123456789',
  })
  @IsOptional()
  @Matches(REPOSITORY_ID_PATTERN, {
    message: 'repositoryId must be a positive number',
  })
  repositoryId?: string;

  @ApiPropertyOptional({
    description:
      'Refs allowed to exchange tokens, e.g. refs/heads/main or refs/tags/v*. Omit for any ref.',
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(20)
  @ArrayUnique()
  @Matches(REF_PATTERN, {
    each: true,
    message: 'each ref must start with refs/ and may only end in *',
  })
  allowedRefs?: string[];

  @ApiPropertyOptional({
    description: 'Only jobs in this GitHub environment match',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  environment?: string;

  @ApiPropertyOptional({
    description:
      'Workflow events allowed to exchange tokens, e.g. push or workflow_dispatch. Omit for any event except the ones outsiders can start (pull_request_target, workflow_run, check_run, check_suite, status, issue_comment, issues, discussion, discussion_comment, fork, watch, gollum); list one of those to allow it.',
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(GITHUB_OIDC_MAX_LIST_ENTRIES)
  @ArrayUnique()
  @Matches(EVENT_PATTERN, {
    each: true,
    message: 'each event must be a GitHub event name such as push',
  })
  allowedEvents?: string[];

  @ApiPropertyOptional({
    description:
      'Workflow files allowed to start the run, e.g. .github/workflows/deploy.yml. Omit for any workflow.',
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(GITHUB_OIDC_MAX_LIST_ENTRIES)
  @ArrayUnique()
  @Matches(WORKFLOW_PATTERN, {
    each: true,
    message:
      'each workflow must be a file directly in .github/workflows, like .github/workflows/deploy.yml',
  })
  allowedWorkflows?: string[];

  @ApiPropertyOptional({ enum: API_KEY_SCOPES, isArray: true })
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @IsIn(API_KEY_SCOPES, { each: true })
  scopes?: ApiKeyScope[];

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(API_KEY_RESTRICTION_LIMITS.domains)
  @IsUUID('all', { each: true })
  allowedDomainIds?: string[];

  @ApiPropertyOptional({ type: [Number] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(API_KEY_RESTRICTION_LIMITS.certs)
  @IsInt({ each: true })
  @Min(1, { each: true })
  allowedCertIds?: number[];
}
