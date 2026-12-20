import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * GitHub OIDC trust policies can limit the workflow event (`event_name`)
 * and the workflow file (`workflow_ref`) that may exchange a token. Both
 * columns are null for existing policies: null events means any event
 * except the ones outsiders can start in the base repository's context
 * (pull_request_target, workflow_run, issue_comment, ...), null workflows
 * means any workflow.
 *
 * Additive only (nullable columns, no default, no rewrite), so the
 * previous release keeps working beside this one. lock_timeout keeps the
 * ALTER from queueing writes behind a long wait.
 */
export class AddGithubOidcTrustEventsAndWorkflows1792300000000 implements MigrationInterface {
  name = 'AddGithubOidcTrustEventsAndWorkflows1792300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(`
      ALTER TABLE "github_oidc_trust"
        ADD COLUMN IF NOT EXISTS "allowedEvents" TEXT[],
        ADD COLUMN IF NOT EXISTS "allowedWorkflows" TEXT[]
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(`
      ALTER TABLE "github_oidc_trust"
        DROP COLUMN IF EXISTS "allowedEvents",
        DROP COLUMN IF EXISTS "allowedWorkflows"
    `);
  }
}
