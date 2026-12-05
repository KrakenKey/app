import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `verificationCheckFailures` counts consecutive daily re-verification runs
 * whose DNS TXT lookup failed without an answer (SERVFAIL, timeout,
 * refused, ...). Such a failure no longer unverifies the domain at once;
 * the monitor only does so after several nights in a row.
 *
 * Additive only (a column with a constant default, which Postgres adds
 * without rewriting the table), so the previous release keeps working
 * beside this one. lock_timeout keeps the ALTER from queueing the previous
 * release's writes behind a long wait.
 */
export class AddDomainVerificationCheckFailures1791900000000 implements MigrationInterface {
  name = 'AddDomainVerificationCheckFailures1791900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(`
      ALTER TABLE "domain"
        ADD COLUMN IF NOT EXISTS "verificationCheckFailures" integer NOT NULL DEFAULT 0
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "domain" DROP COLUMN IF EXISTS "verificationCheckFailures"
    `);
  }
}
