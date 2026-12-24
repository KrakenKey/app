import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Counts certificates that were issued and then deleted, per user and month,
 * so that deleting one doesn't free a place in the monthly limit. The other
 * certificates are still counted from "tls_crt", so there is nothing to
 * backfill, and the previous version can keep running next to this one: it
 * doesn't know the table, and only its own deletions go uncounted.
 */
export class AddCertificateUsage1792900000000 implements MigrationInterface {
  name = 'AddCertificateUsage1792900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(`
      CREATE TABLE "certificate_usage" (
        "userId" TEXT NOT NULL,
        "month" DATE NOT NULL,
        "deleted" INTEGER NOT NULL DEFAULT 0,
        CONSTRAINT "PK_certificate_usage" PRIMARY KEY ("userId", "month"),
        CONSTRAINT "FK_certificate_usage_userId" FOREIGN KEY ("userId")
          REFERENCES "user"("id") ON DELETE CASCADE
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "certificate_usage"`);
  }
}
