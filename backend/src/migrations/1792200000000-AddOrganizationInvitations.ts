import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Organization invitations: inviting a user creates a pending invitation,
 * and the user joins only by accepting it. Before this, an invitation
 * added the user to the organization at once, without their consent, and
 * the organization could then use their verified domains.
 *
 * Additive only (a new table), so the previous release keeps working
 * beside this one; it never reads the table.
 */
export class AddOrganizationInvitations1792200000000 implements MigrationInterface {
  name = 'AddOrganizationInvitations1792200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "organization_invitation" (
        "id"             UUID         NOT NULL DEFAULT uuid_generate_v4(),
        "organizationId" UUID         NOT NULL,
        "userId"         TEXT         NOT NULL,
        "role"           VARCHAR(16)  NOT NULL,
        "invitedById"    TEXT,
        "createdAt"      TIMESTAMP    NOT NULL DEFAULT now(),
        "expiresAt"      TIMESTAMP    NOT NULL,
        CONSTRAINT "PK_organization_invitation" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_organization_invitation_org_user"
          UNIQUE ("organizationId", "userId"),
        CONSTRAINT "FK_organization_invitation_organization"
          FOREIGN KEY ("organizationId")
          REFERENCES "organization"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_organization_invitation_user" FOREIGN KEY ("userId")
          REFERENCES "user"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_organization_invitation_invited_by"
          FOREIGN KEY ("invitedById")
          REFERENCES "user"("id") ON DELETE SET NULL
      )
    `);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_organization_invitation_userId" ON "organization_invitation" ("userId")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "organization_invitation"`);
  }
}
