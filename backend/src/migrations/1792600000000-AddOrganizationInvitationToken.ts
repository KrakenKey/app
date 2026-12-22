import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Invitations are accepted with the link in the invitation email. Each one
 * gets the hash of its link's token and an expiry of its own column.
 *
 * Pending invitations have no token, so they are expired: owners and admins
 * invite again to send a link.
 *
 * Additive (two nullable columns and an index). The previous release only
 * knows "expiresAt", which this release always writes in the past, so while
 * both run (or after a rollback) the previous release treats invitations
 * sent with a link as expired.
 */
export class AddOrganizationInvitationToken1792600000000 implements MigrationInterface {
  name = 'AddOrganizationInvitationToken1792600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "organization_invitation"
        ADD COLUMN "tokenHash" VARCHAR(64),
        ADD COLUMN "tokenExpiresAt" TIMESTAMP
    `);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_organization_invitation_tokenHash" ON "organization_invitation" ("tokenHash")`,
    );
    await queryRunner.query(
      `UPDATE "organization_invitation" SET "expiresAt" = '1970-01-01'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX "UQ_organization_invitation_tokenHash"`,
    );
    await queryRunner.query(`
      ALTER TABLE "organization_invitation"
        DROP COLUMN "tokenExpiresAt",
        DROP COLUMN "tokenHash"
    `);
  }
}
