import { ConflictException } from '@nestjs/common';
import type { DataSource, EntityTarget, ObjectLiteral } from 'typeorm';
import {
  clearTestDatabase,
  openTestDatabase,
  testDatabaseUrl,
} from '../common/database/postgres.testing';
import { inMemoryJobLock } from '../common/scheduling/scheduled-job-lock.testing';
import { UserApiKey } from '../auth/entities/user-api-key.entity';
import { GithubOidcTrust } from '../auth/entities/github-oidc-trust.entity';
import { BillingService } from '../billing/billing.service';
import { DissolutionRecoveryService } from '../billing/dissolution/dissolution-recovery.service';
import { Subscription } from '../billing/entities/subscription.entity';
import { Connector } from '../connectors/entities/connector.entity';
import { Domain } from '../domains/entities/domain.entity';
import { User } from '../users/entities/user.entity';
import { Organization } from './entities/organization.entity';
import { OrganizationInvitation } from './entities/organization-invitation.entity';
import { OrganizationsService } from './organizations.service';

/**
 * Changes to organizations and their members against a real Postgres.
 * Skipped unless KK_TEST_DATABASE_URL points at a throwaway database: every
 * account in it is deleted.
 */
const describeWithPostgres = testDatabaseUrl ? describe : describe.skip;

interface FakeJob {
  data: { organizationId: string; cancelSubscription?: boolean };
  failed: boolean;
  finishedOn?: number;
  failedReason?: string;
}

describeWithPostgres('organization changes on Postgres', () => {
  let ds: DataSource;
  let billing: BillingService;
  let orgs: OrganizationsService;
  let recovery: DissolutionRecoveryService;
  let jobs: Map<string, FakeJob>;

  const repo = <T extends ObjectLiteral>(entity: EntityTarget<T>) =>
    ds.getRepository(entity);

  beforeAll(async () => {
    ds = await openTestDatabase();
  }, 60_000);
  afterAll(() => ds?.destroy());
  afterEach(() => clearTestDatabase(ds));

  beforeEach(() => {
    // Like BullMQ: add() is ignored while a job with the id exists
    jobs = new Map();
    const queue = {
      getJob: (id: string) => {
        const job = jobs.get(id);
        return Promise.resolve(
          job && {
            ...job,
            isFailed: () => Promise.resolve(job.failed),
            remove: () => Promise.resolve(jobs.delete(id)),
          },
        );
      },
      add: (_: string, data: FakeJob['data'], opts: { jobId: string }) => {
        if (!jobs.has(opts.jobId)) {
          jobs.set(opts.jobId, { data, failed: false });
        }
        return Promise.resolve();
      },
    };
    billing = new BillingService(
      repo(Subscription),
      repo(User),
      repo(Organization),
      queue as never,
      { get: (_: string, fallback?: string) => fallback } as never,
      {} as never,
    );
    recovery = new DissolutionRecoveryService(
      repo(Organization),
      queue as never,
      billing,
      inMemoryJobLock().lock,
    );
    orgs = new OrganizationsService(
      repo(Organization),
      repo(User),
      repo(OrganizationInvitation),
      billing,
      {} as never,
      {} as never,
      {} as never,
    );
  });

  /** Runs the waiting job as the worker would. */
  async function runJob(orgId: string): Promise<'completed' | 'failed'> {
    const job = jobs.get(`dissolve-${orgId}`)!;
    try {
      await billing.dissolveOrganization(
        job.data.organizationId,
        job.data.cancelSubscription,
      );
      return 'completed';
    } catch (err) {
      job.failed = true;
      job.finishedOn = Date.now();
      job.failedReason = (err as Error).message;
      return 'failed';
    }
  }

  const addUser = (id: string) =>
    repo(User).insert({ id, username: id, email: `${id}@example.com` });
  const addPaidPlan = (userId: string, plan = 'business') =>
    repo(Subscription).insert({
      userId,
      plan,
      status: 'active',
      stripeCustomerId: `cus_${userId}`,
      stripeSubscriptionId: `sub_${userId}`,
    });
  const addDomain = async (
    userId: string,
    hostname: string,
    columns: Partial<Domain> = {},
  ) =>
    repo(Domain).save({
      userId,
      hostname,
      verificationCode: `code-${userId}`,
      isVerified: false,
      ...columns,
    });
  const joinOrg = (
    userId: string,
    organizationId: string,
    role: User['role'] = 'member',
  ) => repo(User).update(userId, { organizationId, role });
  /** An organization on a paid plan with an owner and members. */
  const addOrg = async (ownerId: string, ...memberIds: string[]) => {
    await addUser(ownerId);
    await addPaidPlan(ownerId);
    const org = await orgs.create(ownerId, `Org of ${ownerId}`);
    for (const id of memberIds) {
      await addUser(id);
      await joinOrg(id, org.id);
    }
    return org;
  };
  const stripeEnds = (ownerId: string) =>
    billing.handleWebhookEvent({
      type: 'customer.subscription.deleted',
      data: { object: { id: `sub_${ownerId}` } },
    } as never);

  describe('creating an organization', () => {
    it('lets one of several requests at the same time through', async () => {
      await addUser('owner');
      await addPaidPlan('owner');

      const results = await Promise.allSettled([
        orgs.create('owner', 'One'),
        orgs.create('owner', 'Two'),
        orgs.create('owner', 'Three'),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      for (const r of results) {
        if (r.status === 'rejected') {
          expect(r.reason).toBeInstanceOf(ConflictException);
        }
      }
      expect(await repo(Organization).countBy({ ownerId: 'owner' })).toBe(1);
      expect(await billing.resolveUserTier('owner')).toBe('business');
    });
  });

  describe('dissolution', () => {
    it('merges a hostname that the owner and members both added', async () => {
      const org = await addOrg('owner', 'ann', 'bob');
      const mine = await addDomain('owner', 'a.example');
      const verified = await addDomain('ann', 'a.example', {
        isVerified: true,
      });
      const other = await addDomain('bob', 'a.example');
      await addDomain('bob', 'b.example');
      const limits = {
        name: 'x',
        allowedDomainIds: [mine.id, other.id],
      };
      const key = await repo(UserApiKey).save({
        ...limits,
        userId: 'bob',
        hash: 'h',
      });
      const connector = await repo(Connector).save({
        ...limits,
        userId: 'owner',
        scopes: ['certs:read'],
        allowedDomainIds: [mine.id],
      });
      const trust = await repo(GithubOidcTrust).save({
        ...limits,
        userId: 'owner',
        repository: 'acme/site',
      });

      await orgs.delete(org.id, 'owner');
      expect(await runJob(org.id)).toBe('completed');

      const domains = await repo(Domain).find({ order: { hostname: 'ASC' } });
      expect(domains.map((d) => [d.hostname, d.userId, d.isVerified])).toEqual([
        ['a.example', 'owner', true],
        ['b.example', 'owner', false],
      ]);
      expect(domains[0].id).toBe(verified.id);
      const limitsOf = async (
        entity: EntityTarget<{
          id: string;
          allowedDomainIds?: string[] | null;
        }>,
        id: string,
      ) => (await repo(entity).findOneByOrFail({ id })).allowedDomainIds;
      expect(await limitsOf(UserApiKey, key.id)).toEqual([verified.id]);
      expect(await limitsOf(Connector, connector.id)).toEqual([verified.id]);
      expect(await limitsOf(GithubOidcTrust, trust.id)).toEqual([verified.id]);
      expect(await repo(Organization).count()).toBe(0);
    });

    it('ends the paid plan when Stripe ends the subscription, before the job runs', async () => {
      const org = await addOrg('owner', 'ann');
      expect(await billing.resolveUserTier('ann')).toBe('business');

      await stripeEnds('owner');

      expect(await billing.resolveUserTier('owner')).toBe('free');
      expect(await billing.resolveUserTier('ann')).toBe('free');
      expect(await runJob(org.id)).toBe('completed');
      const sub = await repo(Subscription).findOneByOrFail({ userId: 'owner' });
      expect(sub).toMatchObject({
        plan: 'free',
        status: 'canceled',
        stripeSubscriptionId: null,
      });
    });

    it('ends the paid plan when a job queued earlier is still waiting', async () => {
      const org = await addOrg('owner', 'ann');
      await orgs.delete(org.id, 'owner');

      // The second job is ignored: the first one, without cancelSubscription, runs
      await stripeEnds('owner');
      expect(jobs.get(`dissolve-${org.id}`)!.data.cancelSubscription).toBe(
        false,
      );
      expect(await runJob(org.id)).toBe('completed');

      expect(await billing.resolveUserTier('owner')).toBe('free');
    });

    it('keeps a live personal plan when the organization plan ended meanwhile', async () => {
      const org = await addOrg('owner');
      await orgs.delete(org.id, 'owner');
      await repo(Subscription).insert({
        userId: 'owner',
        plan: 'pro',
        status: 'active',
        stripeSubscriptionId: 'sub_own',
      });
      await stripeEnds('owner');

      expect(await runJob(org.id)).toBe('completed');

      const subs = await repo(Subscription).find();
      expect(subs.map((s) => s.stripeSubscriptionId)).toEqual(['sub_own']);
    });

    it('is queued again an hour after its last failed attempt, with its cancellation', async () => {
      const org = await addOrg('owner', 'ann');
      // As queued by a release that left the row to the job
      await billing.queueDissolution(org.id, true);
      const job = jobs.get(`dissolve-${org.id}`)!;
      expect(await recovery.requeueStuck()).toEqual([]); // still waiting

      Object.assign(job, { failed: true, finishedOn: Date.now() });
      expect(await recovery.requeueStuck()).toEqual([]); // just failed

      job.finishedOn = Date.now() - 61 * 60 * 1000;
      expect(await recovery.requeueStuck()).toEqual([org.id]);
      expect(await runJob(org.id)).toBe('completed');
      expect(await repo(Organization).count()).toBe(0);
      expect(await billing.resolveUserTier('owner')).toBe('free');
    });

    it('is queued again when its job is gone, and only then', async () => {
      const org = await addOrg('owner');
      await addOrg('other');
      await billing.queueDissolution(org.id);
      jobs.clear();

      expect(await recovery.requeueStuck()).toEqual([org.id]);
      expect(await recovery.requeueStuck()).toEqual([]);
    });
  });
});
