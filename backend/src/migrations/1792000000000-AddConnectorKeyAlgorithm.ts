import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `keyAlgorithm` records the algorithm of each connector's identity key
 * (`ed25519` or `ecdsa-p384`). The API verifies signed connector requests
 * with the algorithm stored here, never one named in the request.
 *
 * Every connector so far enrolled with Ed25519, so existing rows get
 * `ed25519`. Rows of connectors that have not enrolled get it too; the API
 * shows no algorithm until a key is stored.
 *
 * A constant default on a NOT NULL column is a metadata-only change in
 * Postgres 11 and later (no rewrite). The previous release keeps working
 * beside this one: it never writes the column, so its enrollments and
 * Ed25519 rotations keep the `ed25519` default, and it refuses the P-384
 * keys it cannot parse. lock_timeout keeps the ALTER from queueing the
 * previous release's writes behind a long wait.
 */
export class AddConnectorKeyAlgorithm1792000000000 implements MigrationInterface {
  name = 'AddConnectorKeyAlgorithm1792000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(`
      ALTER TABLE "connector"
        ADD COLUMN IF NOT EXISTS "keyAlgorithm" VARCHAR(32) NOT NULL DEFAULT 'ed25519'
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "connector"
        DROP COLUMN IF EXISTS "keyAlgorithm"
    `);
  }
}
