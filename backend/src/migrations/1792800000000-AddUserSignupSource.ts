import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Where an account came from, recorded when it is created. Additive (one
 * nullable column). Existing accounts stay null: their source is not known.
 */
export class AddUserSignupSource1792800000000 implements MigrationInterface {
  name = 'AddUserSignupSource1792800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(
      `ALTER TABLE "user" ADD COLUMN "signupSource" VARCHAR(64)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(`ALTER TABLE "user" DROP COLUMN "signupSource"`);
  }
}
