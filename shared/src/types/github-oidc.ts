import type { ApiKeyScope } from './api-key';

/** Issuer of GitHub Actions OIDC tokens. */
export const GITHUB_OIDC_ISSUER = 'https://token.actions.githubusercontent.com';

/** Lifetime of a key minted by a GitHub OIDC exchange, in seconds. */
export const GITHUB_OIDC_KEY_TTL_SECONDS = 15 * 60;

/**
 * Workflow events a policy refuses unless it lists them in `allowedEvents`.
 * People outside the repository can start these (a pull request from a fork,
 * a comment, a new issue, a star), yet the run uses the base repository's
 * workflow, permissions and default branch ref, so its OIDC token looks like
 * one from a trusted branch. `workflow_run`, `check_run`, `check_suite` and
 * `status` usually follow CI on a fork's pull request and carry its commit.
 */
export const GITHUB_OIDC_UNTRUSTED_EVENTS = [
  'pull_request_target',
  'workflow_run',
  'check_run',
  'check_suite',
  'status',
  'issue_comment',
  'issues',
  'discussion',
  'discussion_comment',
  'fork',
  'watch',
  'gollum',
] as const;

/** Most entries in `allowedEvents` or `allowedWorkflows`. */
export const GITHUB_OIDC_MAX_LIST_ENTRIES = 20;

export interface GithubOidcTrust {
  id: string;
  name: string;
  /** `owner/name`. */
  repository: string;
  /** Pinned from the first token; null until then. */
  repositoryId: string | null;
  allowedRefs: string[] | null;
  environment: string | null;
  /**
   * Workflow events (`event_name`) that match. null = any event except
   * GITHUB_OIDC_UNTRUSTED_EVENTS.
   */
  allowedEvents: string[] | null;
  /**
   * Workflow files that may start the run (the token's `workflow_ref`
   * without its `@ref`), as `.github/workflows/<file>` in this repository.
   * null = any workflow.
   */
  allowedWorkflows: string[] | null;
  scopes: ApiKeyScope[] | null;
  allowedDomainIds: string[] | null;
  allowedCertIds: number[] | null;
  lastUsedAt: string | null;
  lastUsedRef: string | null;
  createdAt: string;
}

export interface CreateGithubOidcTrustRequest {
  name: string;
  repository: string;
  /** Pins the policy up front; public repositories are looked up when omitted. */
  repositoryId?: string;
  allowedRefs?: string[];
  environment?: string;
  /** Omit to allow any event except GITHUB_OIDC_UNTRUSTED_EVENTS. */
  allowedEvents?: string[];
  /** e.g. `.github/workflows/deploy.yml`; omit for any workflow. */
  allowedWorkflows?: string[];
  scopes?: ApiKeyScope[];
  allowedDomainIds?: string[];
  allowedCertIds?: number[];
}

export interface GithubOidcExchangeRequest {
  /** The GitHub Actions OIDC JWT. */
  token: string;
  /** Needed only when more than one trust policy matches the repository. */
  trustId?: string;
}

export interface GithubOidcExchangeResponse {
  apiKey: string;
  expiresAt: string;
  trustId: string;
  scopes: ApiKeyScope[] | null;
}
