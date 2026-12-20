import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `acme_challenge_txt_seen` records when the hourly challenge sweeper
 * first saw each TXT value in the auth zone, for DNS providers that keep
 * no creation time (Route53). See ChallengeRecordSweeperService.
 *
 * A new table only, so the previous release keeps working beside this
 * one: it never reads or writes it.
 */
export class AddAcmeChallengeTxtSeen1792400000000 implements MigrationInterface {
  name = 'AddAcmeChallengeTxtSeen1792400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "acme_challenge_txt_seen" (
        "recordName" character varying NOT NULL,
        "value" character varying NOT NULL,
        "firstSeenAt" TIMESTAMP NOT NULL,
        "lastSeenAt" TIMESTAMP NOT NULL,
        CONSTRAINT "PK_acme_challenge_txt_seen" PRIMARY KEY ("recordName", "value")
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_acme_challenge_txt_seen_lastSeenAt"
        ON "acme_challenge_txt_seen" ("lastSeenAt")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "acme_challenge_txt_seen"`);
  }
}
