import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Funnel tracking (see src/funnel/):
 *
 * - "user": firstDomainVerifiedAt, firstCertRenewedAt, firstPaidAt and
 *   isInternal (internal accounts are left out of funnel counts);
 * - "domain".verifiedAt;
 * - funnel_events, an append-only event log. userId is set to NULL when
 *   the account is deleted.
 *
 * Backfill from existing data, so current accounts don't count as new
 * milestones once this ships:
 *
 * - verifiedAt and firstDomainVerifiedAt use the domain's createdAt, an
 *   approximation (verification came later) for rows that predate this;
 * - firstCertRenewedAt is the earliest lastRenewedAt of the user's certs;
 * - firstPaidAt is the earliest createdAt of an active paid subscription
 *   the user has, or has through an organization they own. Without it the
 *   first-payment sweep would report existing customers as new ones.
 *
 * Additive only (nullable columns, a boolean with a default, a new table),
 * so the previous release keeps working beside this one.
 */
export class AddFunnelMilestones1792500000000 implements MigrationInterface {
  name = 'AddFunnelMilestones1792500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(`
      ALTER TABLE "user"
        ADD COLUMN IF NOT EXISTS "firstDomainVerifiedAt" TIMESTAMP,
        ADD COLUMN IF NOT EXISTS "firstCertRenewedAt" TIMESTAMP,
        ADD COLUMN IF NOT EXISTS "firstPaidAt" TIMESTAMP,
        ADD COLUMN IF NOT EXISTS "isInternal" boolean NOT NULL DEFAULT false
    `);
    await queryRunner.query(`
      ALTER TABLE "domain"
        ADD COLUMN IF NOT EXISTS "verifiedAt" TIMESTAMP
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "funnel_events" (
        "id" BIGSERIAL PRIMARY KEY,
        "userId" text NULL REFERENCES "user"("id") ON DELETE SET NULL,
        "event" character varying(48) NOT NULL,
        "occurredAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "props" jsonb NOT NULL DEFAULT '{}'
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_funnel_events_event_occurredAt"
        ON "funnel_events" ("event", "occurredAt")
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_funnel_events_userId"
        ON "funnel_events" ("userId")
    `);

    // Backfill
    await queryRunner.query(`
      UPDATE "domain" SET "verifiedAt" = "createdAt"
       WHERE "isVerified" = true AND "verifiedAt" IS NULL
    `);
    await queryRunner.query(`
      UPDATE "user" u SET "firstDomainVerifiedAt" = d.first
        FROM (SELECT "userId", MIN("createdAt") AS first
                FROM "domain" WHERE "isVerified" = true GROUP BY "userId") d
       WHERE d."userId" = u.id AND u."firstDomainVerifiedAt" IS NULL
    `);
    await queryRunner.query(`
      UPDATE "user" u SET "firstCertRenewedAt" = c.first
        FROM (SELECT "userId", MIN("lastRenewedAt") AS first
                FROM "tls_crt" WHERE "lastRenewedAt" IS NOT NULL
               GROUP BY "userId") c
       WHERE c."userId" = u.id AND u."firstCertRenewedAt" IS NULL
    `);
    await queryRunner.query(`
      UPDATE "user" u SET "firstPaidAt" = p.first
        FROM (SELECT u2.id AS "userId", MIN(s."createdAt") AS first
                FROM "user" u2
                JOIN "subscription" s
                  ON s."userId" = u2.id
                  OR (u2."organizationId" IS NOT NULL
                      AND s."organizationId" = u2."organizationId"
                      AND u2.role = 'owner')
               WHERE s.status = 'active' AND s.plan <> 'free'
               GROUP BY u2.id) p
       WHERE p."userId" = u.id AND u."firstPaidAt" IS NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(`DROP TABLE IF EXISTS "funnel_events"`);
    await queryRunner.query(`
      ALTER TABLE "domain" DROP COLUMN IF EXISTS "verifiedAt"
    `);
    await queryRunner.query(`
      ALTER TABLE "user"
        DROP COLUMN IF EXISTS "firstDomainVerifiedAt",
        DROP COLUMN IF EXISTS "firstCertRenewedAt",
        DROP COLUMN IF EXISTS "firstPaidAt",
        DROP COLUMN IF EXISTS "isInternal"
    `);
  }
}
