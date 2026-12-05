import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Probes report the negotiated TLS key exchange group (`keyExchange`, for
 * example `X25519MLKEM768` or `X25519`) and the curve of an ECDSA leaf key
 * (`certKeyCurve`, for example `P-256`). Whether a group is post-quantum
 * is worked out by the API when results are read, so it has no column.
 *
 * Additive only (nullable columns, no default, no rewrite), so the
 * previous release keeps working beside this one: it never writes the new
 * columns. lock_timeout keeps the ALTER from queueing the previous
 * release's writes behind a long wait.
 */
export class AddScanResultKeyExchange1792100000000 implements MigrationInterface {
  name = 'AddScanResultKeyExchange1792100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(`
      ALTER TABLE "probe_scan_result"
        ADD COLUMN IF NOT EXISTS "keyExchange" character varying(64),
        ADD COLUMN IF NOT EXISTS "certKeyCurve" character varying(32)
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(`
      ALTER TABLE "probe_scan_result"
        DROP COLUMN IF EXISTS "keyExchange",
        DROP COLUMN IF EXISTS "certKeyCurve"
    `);
  }
}
