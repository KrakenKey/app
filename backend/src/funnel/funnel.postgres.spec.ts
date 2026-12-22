import { DataSource, type QueryRunner } from 'typeorm';
import { AddFunnelMilestones1792500000000 } from '../migrations/1792500000000-AddFunnelMilestones';
import { ActivationReminderService } from '../notifications/activation-reminder.service';
import { inMemoryJobLock } from '../common/scheduling/scheduled-job-lock.testing';
import { User } from '../users/entities/user.entity';
import { FunnelEventRecord } from './entities/funnel-event.entity';
import { FunnelService } from './funnel.service';
import { FunnelJobsService } from './funnel-jobs.service';

/**
 * The backfill and the milestones against a real Postgres. Skipped unless
 * KK_TEST_DATABASE_URL points at a throwaway database:
 *
 *   KK_TEST_DATABASE_URL=postgres://user@localhost:5432/kk_test \
 *     yarn test funnel.postgres
 *
 * It runs all migrations there; each test runs in a transaction that is
 * rolled back.
 */
const url = process.env.KK_TEST_DATABASE_URL;
const describeWithPostgres = url ? describe : describe.skip;

const ORG = '00000000-0000-0000-0000-0000000000f0';
const day = (d: string) => new Date(`${d}T00:00:00`);

describeWithPostgres('funnel on Postgres', () => {
  let ds: DataSource;
  let qr: QueryRunner;
  let funnel: FunnelService;
  let jobs: FunnelJobsService;
  const metrics = { funnelEventsTotal: { inc: jest.fn() } };
  const migration = new AddFunnelMilestones1792500000000();

  beforeAll(async () => {
    ds = new DataSource({
      type: 'postgres',
      url,
      entities: [__dirname + '/../**/*.entity.ts'],
      migrations: [__dirname + '/../migrations/*.ts'],
    });
    await ds.initialize();
    await ds.runMigrations();
  }, 60_000);

  afterAll(() => ds?.destroy());

  beforeEach(async () => {
    qr = ds.createQueryRunner();
    await qr.startTransaction();
    funnel = new FunnelService(
      qr.manager.getRepository(FunnelEventRecord),
      qr.manager.getRepository(User),
      metrics as never,
      {} as never,
      { get: () => undefined } as never,
    );
    jobs = new FunnelJobsService(
      qr.manager.getRepository(User),
      qr.manager.getRepository(FunnelEventRecord),
      funnel,
      metrics as never,
      {} as never,
      inMemoryJobLock().lock,
    );
  });

  afterEach(async () => {
    await qr.rollbackTransaction();
    await qr.release();
  });

  const addUser = (id: string, columns: Record<string, unknown> = {}) =>
    qr.manager.getRepository(User).insert({
      id,
      username: id,
      email: `${id}@example.com`,
      createdAt: day('2026-03-01'),
      ...columns,
    });
  const addDomain = (userId: string, at: string, isVerified = true) =>
    qr.query(
      `INSERT INTO "domain" (hostname, "verificationCode", "isVerified", "userId", "createdAt")
       VALUES ($1, 'v', $2, $3, $4)`,
      [`${userId}-${at}.example.com`, isVerified, userId, day(at)],
    );
  const addCert = (userId: string, at: string, renewedAt?: string) =>
    qr.query(
      `INSERT INTO "tls_crt" ("rawCsr", "parsedCsr", "crtPem", status, "userId", "createdAt", "lastRenewedAt")
       VALUES ('x', '{}', 'pem', 'issued', $1, $2, $3)`,
      [userId, day(at), renewedAt ? day(renewedAt) : null],
    );
  const addSubscription = (
    owner: { userId?: string; organizationId?: string },
    plan: string,
    status: string,
  ) =>
    qr.query(
      `INSERT INTO "subscription" ("userId", "organizationId", plan, status, "createdAt")
       VALUES ($1, $2, $3, $4, $5)`,
      [
        owner.userId ?? null,
        owner.organizationId ?? null,
        plan,
        status,
        day('2026-07-01'),
      ],
    );
  const addOrg = async (ownerId: string, memberId: string) => {
    await qr.query(
      `INSERT INTO "organization" (id, name, "ownerId") VALUES ($1, 'Org', $2)`,
      [ORG, ownerId],
    );
    await qr.query(
      `UPDATE "user" SET "organizationId" = $1,
              role = CASE id WHEN $2 THEN 'owner' ELSE 'member' END
        WHERE id IN ($2, $3)`,
      [ORG, ownerId, memberId],
    );
  };
  const milestones = async (id: string) => {
    const [row] = (await qr.query(
      `SELECT "firstDomainAddedAt" AS added, "firstDomainVerifiedAt" AS verified,
              "firstCertIssuedAt" AS issued, "firstCertRenewedAt" AS renewed,
              "firstPaidAt" AS paid
         FROM "user" WHERE id = $1`,
      [id],
    )) as Record<string, Date | null>[];
    return row;
  };

  describe('migration backfill', () => {
    beforeEach(() => migration.down(qr));
    // Entities name the new columns, so users are inserted in plain SQL
    const oldUser = (id: string) =>
      qr.query(
        `INSERT INTO "user" (id, username, email, "createdAt") VALUES ($1, $2, $3, $4)`,
        [id, id, `${id}@example.com`, day('2026-03-01')],
      );

    it('fills every milestone an account reached before', async () => {
      await oldUser('a');
      await addDomain('a', '2026-03-02');
      await addDomain('a', '2026-03-09');
      await addCert('a', '2026-03-03', '2026-06-01');
      await addCert('a', '2026-03-04', '2026-05-20');
      await addSubscription({ userId: 'a' }, 'pro', 'active');

      await migration.up(qr);
      const expected = {
        added: day('2026-03-02'),
        verified: day('2026-03-02'),
        issued: day('2026-03-03'),
        renewed: day('2026-05-20'),
        paid: day('2026-07-01'),
      };
      expect(await milestones('a')).toEqual(expected);

      // Running it again changes nothing
      await migration.up(qr);
      expect(await milestones('a')).toEqual(expected);
    });

    it('counts a certificate as proof of a domain that is gone or unverified', async () => {
      await oldUser('gone');
      await addCert('gone', '2026-03-03');
      await oldUser('unverified');
      await addDomain('unverified', '2026-03-02', false);
      await addCert('unverified', '2026-03-03');

      await migration.up(qr);
      expect(await milestones('gone')).toMatchObject({
        added: day('2026-03-03'),
        verified: day('2026-03-03'),
      });
      expect(await milestones('unverified')).toMatchObject({
        added: day('2026-03-02'),
        verified: day('2026-03-03'),
      });
    });

    it("does not credit an organization member with another member's domain", async () => {
      await oldUser('owner');
      await oldUser('member');
      await addOrg('owner', 'member');
      await addDomain('owner', '2026-03-02');
      await addCert('member', '2026-03-03');

      await migration.up(qr);
      expect(await milestones('member')).toMatchObject({
        added: null,
        verified: null,
        issued: day('2026-03-03'),
      });
    });

    it('leaves milestones an account never reached empty', async () => {
      await oldUser('idle');
      await addDomain('idle', '2026-03-02', false);
      await addSubscription({ userId: 'idle' }, 'free', 'active');

      await migration.up(qr);
      expect(await milestones('idle')).toEqual({
        added: day('2026-03-02'),
        verified: null,
        issued: null,
        renewed: null,
        paid: null,
      });
    });

    it.each(['past_due', 'unpaid'])(
      'does not report a %s customer as new once they pay',
      async (status) => {
        await oldUser('late');
        await addSubscription({ userId: 'late' }, 'pro', status);

        await migration.up(qr);
        await qr.query(`UPDATE "subscription" SET status = 'active'`);
        await expect(jobs.sweepFirstPayments()).resolves.toBe(0);
      },
    );
  });

  it("does not report an organization's subscription again for its new owner", async () => {
    await addUser('old');
    await addUser('new');
    await addOrg('old', 'new');
    await addSubscription({ organizationId: ORG }, 'business', 'active');
    await expect(jobs.sweepFirstPayments()).resolves.toBe(1);

    await funnel.carryFirstPaid('old', 'new');
    await qr.query(
      `UPDATE "user" SET role = CASE id WHEN 'new' THEN 'owner' ELSE 'admin' END`,
    );
    await expect(jobs.sweepFirstPayments()).resolves.toBe(0);
  });

  it('keeps a milestone set while the activation reminders are sent', async () => {
    await addUser('u');
    const repo = qr.manager.getRepository(User);
    const email = {
      // The user adds a domain while the batch is being emailed
      sendActivationReminder: () => funnel.markFirst('u', 'firstDomainAddedAt'),
    };
    await new ActivationReminderService(
      repo,
      email as never,
      inMemoryJobLock().lock,
    ).sendActivationReminders();

    const user = await repo.findOneByOrFail({ id: 'u' });
    expect(user.onboardingEmailSentAt).toBeInstanceOf(Date);
    expect(user.firstDomainAddedAt).toBeInstanceOf(Date);
    await expect(funnel.markFirst('u', 'firstDomainAddedAt')).resolves.toBe(
      false,
    );
  });

  it('leaves internal accounts out, though isInternal is not selected by default', async () => {
    await addUser('team', { isInternal: true });
    await funnel.record('domain.added', 'team', { first: true });
    await expect(
      qr.manager.getRepository(FunnelEventRecord).count(),
    ).resolves.toBe(0);
  });
});
