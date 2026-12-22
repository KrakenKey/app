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
 * - verifiedAt uses the domain's createdAt, an approximation (verification
 *   came later) for rows that predate this;
 * - firstDomainAddedAt and firstCertIssuedAt exist since
 *   AddActivationTracking1776000000000, which left them empty for the
 *   accounts of the time: filled here from their domains and certificates;
 * - firstDomainVerifiedAt is the earliest createdAt of the user's verified
 *   domains. A certificate also proves a verified domain, even one that is
 *   unverified or deleted by now, except in an organization, where it may
 *   have been another member's;
 * - firstCertRenewedAt is the earliest lastRenewedAt of the user's certs;
 * - firstPaidAt is the earliest createdAt of a paid subscription the user
 *   has, or has through an organization they own. past_due and unpaid ones
 *   count too: they were paid before, and become active again once the
 *   payment succeeds. Customers who canceled earlier can't be told apart (a
 *   canceled subscription goes back to the free plan).
 *
 * "domain" is altered before "user" because that is the order live queries
 * lock them in (an insert into "domain" checks its foreign key to "user"
 * last). The other way round deadlocks with them.
 *
 * Additive only (nullable columns, a boolean with a default, a new table),
 * so the previous release keeps working beside this one. down() drops the
 * columns, so running up() again replaces real verification times with the
 * approximations above.
 */
export class AddFunnelMilestones1792500000000 implements MigrationInterface {
  name = 'AddFunnelMilestones1792500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(`
      ALTER TABLE "domain"
        ADD COLUMN IF NOT EXISTS "verifiedAt" TIMESTAMP
    `);
    await queryRunner.query(`
      ALTER TABLE "user"
        ADD COLUMN IF NOT EXISTS "firstDomainVerifiedAt" TIMESTAMP,
        ADD COLUMN IF NOT EXISTS "firstCertRenewedAt" TIMESTAMP,
        ADD COLUMN IF NOT EXISTS "firstPaidAt" TIMESTAMP,
        ADD COLUMN IF NOT EXISTS "isInternal" boolean NOT NULL DEFAULT false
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
      UPDATE "user" u SET "firstCertIssuedAt" = c.first
        FROM (SELECT "userId", MIN("createdAt") AS first
                FROM "tls_crt"
               WHERE "crtPem" IS NOT NULL OR "lastRenewedAt" IS NOT NULL
               GROUP BY "userId") c
       WHERE c."userId" = u.id AND u."firstCertIssuedAt" IS NULL
    `);
    // After firstCertIssuedAt, which both use. LEAST ignores NULLs.
    await queryRunner.query(`
      UPDATE "user" u SET "firstDomainAddedAt" = m.first
        FROM (SELECT u2.id,
                     LEAST(MIN(d."createdAt"),
                           CASE WHEN u2."organizationId" IS NULL
                                THEN u2."firstCertIssuedAt" END) AS first
                FROM "user" u2
                LEFT JOIN "domain" d ON d."userId" = u2.id
               WHERE u2."firstDomainAddedAt" IS NULL
               GROUP BY u2.id) m
       WHERE m.id = u.id AND m.first IS NOT NULL
    `);
    await queryRunner.query(`
      UPDATE "user" u SET "firstDomainVerifiedAt" = m.first
        FROM (SELECT u2.id,
                     LEAST(MIN(d."createdAt"),
                           CASE WHEN u2."organizationId" IS NULL
                                THEN u2."firstCertIssuedAt" END) AS first
                FROM "user" u2
                LEFT JOIN "domain" d
                  ON d."userId" = u2.id AND d."isVerified" = true
               WHERE u2."firstDomainVerifiedAt" IS NULL
               GROUP BY u2.id) m
       WHERE m.id = u.id AND m.first IS NOT NULL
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
               WHERE s.status IN ('active', 'past_due', 'unpaid')
                 AND s.plan <> 'free'
               GROUP BY u2.id) p
       WHERE p."userId" = u.id AND u."firstPaidAt" IS NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    // "domain" first here too: dropping funnel_events locks "user"
    await queryRunner.query(`
      ALTER TABLE "domain" DROP COLUMN IF EXISTS "verifiedAt"
    `);
    await queryRunner.query(`DROP TABLE IF EXISTS "funnel_events"`);
    await queryRunner.query(`
      ALTER TABLE "user"
        DROP COLUMN IF EXISTS "firstDomainVerifiedAt",
        DROP COLUMN IF EXISTS "firstCertRenewedAt",
        DROP COLUMN IF EXISTS "firstPaidAt",
        DROP COLUMN IF EXISTS "isInternal"
    `);
  }
}
