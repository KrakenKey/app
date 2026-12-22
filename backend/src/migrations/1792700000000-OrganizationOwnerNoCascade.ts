import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Deleting a user deleted the organization they owned, and its subscription,
 * under its members. Account deletion now refuses that; this makes the
 * database refuse it too.
 */
export class OrganizationOwnerNoCascade1792700000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "organization"
        DROP CONSTRAINT IF EXISTS "FK_organization_ownerId",
        ADD CONSTRAINT "FK_organization_ownerId"
          FOREIGN KEY ("ownerId") REFERENCES "user"("id") ON DELETE NO ACTION
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "organization"
        DROP CONSTRAINT IF EXISTS "FK_organization_ownerId",
        ADD CONSTRAINT "FK_organization_ownerId"
          FOREIGN KEY ("ownerId") REFERENCES "user"("id") ON DELETE CASCADE
    `);
  }
}
