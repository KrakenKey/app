import { ConflictException, NotFoundException } from '@nestjs/common';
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
import { DomainsService } from '../domains/domains.service';
import { Domain } from '../domains/entities/domain.entity';
import { TlsService } from '../certs/tls/tls.service';
import { EndpointProbeAssignment } from '../endpoints/entities/endpoint-probe-assignment.entity';
import { Endpoint } from '../endpoints/entities/endpoint.entity';
import { Probe } from '../probes/entities/probe.entity';
import { TlsCrt } from '../certs/tls/entities/tls-crt.entity';
import type { OrgChangeImpact } from '@krakenkey/shared';
import { ConnectorDeployment } from '../connectors/entities/connector-deployment.entity';
import { Connector } from '../connectors/entities/connector.entity';
import type { ConnectorAccessLostContext } from '../notifications/email.service';
import { OrganizationImpactService } from './organization-impact.service';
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
  let expireOpenCheckouts: jest.SpiedFunction<
    BillingService['expireOpenCheckouts']
  >;
  let orgs: OrganizationsService;
  let recovery: DissolutionRecoveryService;
  let jobs: Map<string, FakeJob>;
  let domains: DomainsService;
  let certs: TlsService;
  let email: {
    sendDomainVerificationFailed: jest.Mock;
    sendConnectorAccessLost: jest.Mock;
    sendCertRevoked: jest.Mock;
  };
  let alerts: { emit: jest.Mock };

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
    email = {
      sendDomainVerificationFailed: jest.fn(),
      sendConnectorAccessLost: jest.fn(),
      sendCertRevoked: jest.fn(),
    };
    alerts = { emit: jest.fn() };
    const queue = {
      getJobCounts: () => Promise.resolve({ active: 0 }),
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
      email as never,
    );
    // Would ask Stripe
    expireOpenCheckouts = jest
      .spyOn(billing, 'expireOpenCheckouts')
      .mockResolvedValue();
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
      email as never,
      {} as never,
      alerts as never,
      new OrganizationImpactService(ds),
    );
    domains = new DomainsService(
      repo(Domain),
      repo(User),
      { domainsVerifiedTotal: { inc: jest.fn() } } as never,
      billing,
      { markFirst: jest.fn(), record: jest.fn() } as never,
    );
    certs = new TlsService(
      repo(TlsCrt),
      repo(User),
      {} as never,
      {} as never,
      {} as never,
      domains,
      { revoke: jest.fn() } as never,
      email as never,
      billing,
      alerts as never,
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
    it("closes the owner's open checkouts once it is stored", async () => {
      await addUser('owner');
      await addPaidPlan('owner');
      const seen: (string | null)[] = [];
      expireOpenCheckouts.mockImplementation(async (userId) => {
        // On another connection, so only what is committed
        const user = await repo(User).findOneByOrFail({ id: userId });
        seen.push(user.organizationId);
      });

      const org = await orgs.create('owner', 'One');

      expect(seen).toEqual([org.id]);
    });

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

  const addCert = (userId: string, columns: Partial<TlsCrt> = {}) =>
    repo(TlsCrt).save({
      userId,
      status: 'issued',
      requestedNames: [`www.${userId}.example`],
      ...columns,
    } as TlsCrt);

  it('shows members only the fields of a member list', async () => {
    const org = await addOrg('owner', 'ann');

    const read = await orgs.findForMember(org.id, 'ann');
    const renamed = await orgs.update(org.id, 'owner', 'New name');

    for (const [result, name] of [
      [read, 'Org of owner'],
      [renamed, 'New name'],
    ] as const) {
      // As the client gets it
      const body = JSON.parse(JSON.stringify(result)) as Organization;
      body.members.sort((x, y) => x.id.localeCompare(y.id));
      expect(body).toEqual({
        id: org.id,
        name,
        ownerId: 'owner',
        status: 'active',
        createdAt: expect.any(String),
        members: [
          {
            id: 'ann',
            username: 'ann',
            email: 'ann@example.com',
            displayName: null,
            role: 'member',
          },
          {
            id: 'owner',
            username: 'owner',
            email: 'owner@example.com',
            displayName: null,
            role: 'owner',
          },
        ],
      });
    }
  });

  describe('a member leaving', () => {
    it('keeps their domains, which have to be verified again with a new code', async () => {
      const org = await addOrg('owner', 'ann');
      const domain = await addDomain('ann', 'a.example', { isVerified: true });
      const pending = await addDomain('ann', 'b.example');
      const other = await addDomain('owner', 'o.example', { isVerified: true });
      const cert = await addCert('ann');
      expect(await domains.findAllVerified('owner')).toHaveLength(2);

      await orgs.removeMember(org.id, 'owner', 'ann');
      await new Promise(setImmediate);

      expect(await domains.findAllVerified('ann')).toEqual([]);
      const after = await domains.findOne(domain.id, 'ann');
      expect(after.isVerified).toBe(false);
      expect(after.verificationCode).toMatch(/^krakenkey-site-verification=/);
      expect(
        (await domains.findOne(pending.id, 'ann')).verificationCode,
      ).toMatch(/^krakenkey-site-verification=/);
      // The certificate and everyone else's domains are as they were
      expect(await repo(TlsCrt).findOneBy({ id: cert.id })).toMatchObject({
        userId: 'ann',
        status: 'issued',
      });
      expect(await repo(Domain).findOneBy({ id: other.id })).toMatchObject({
        isVerified: true,
        verificationCode: 'code-owner',
      });
      // Told once, about the domain that was verified, with the new code
      expect(email.sendDomainVerificationFailed.mock.calls).toEqual([
        [
          expect.objectContaining({
            email: 'ann@example.com',
            hostname: 'a.example',
            verificationCode: after.verificationCode,
            leftOrganization: 'Org of owner',
          }),
        ],
      ]);
      expect(alerts.emit).toHaveBeenCalledTimes(1);
      expect(alerts.emit).toHaveBeenCalledWith(
        'ann',
        'domain.verification_failed',
        expect.objectContaining({ subject: 'a.example' }),
      );
    });

    it('does not verify a domain with a code that was replaced meanwhile', async () => {
      const org = await addOrg('owner', 'ann');
      const domain = await addDomain('ann', 'a.example');
      jest
        .spyOn(domains, 'checkVerificationRecord')
        .mockImplementation(async () => {
          await orgs.removeMember(org.id, 'ann', 'ann');
          return { status: 'verified' };
        });

      await expect(domains.verify('ann', domain.id)).rejects.toThrow(
        ConflictException,
      );

      expect(await domains.findAllVerified('ann')).toEqual([]);
    });

    it('can be described before it happens', async () => {
      const org = await addOrg('owner', 'ann', 'bob');
      await addDomain('ann', 'b.example');
      await addDomain('ann', 'a.example', { isVerified: true });
      await addDomain('bob', 'c.example');
      await addCert('ann');
      await addCert('ann', { status: 'revoked' } as Partial<TlsCrt>);
      await addCert('owner');

      await expect(
        orgs.changeImpact(org.id, 'owner', 'member_leaves', 'ann'),
      ).resolves.toEqual({
        change: 'member_leaves',
        domains: ['a.example', 'b.example'],
        certificates: 1,
        connectorCertificates: [],
      });
      await expect(
        orgs.changeImpact(org.id, 'owner', 'organization_deleted'),
      ).resolves.toEqual({
        change: 'organization_deleted',
        domains: ['a.example', 'b.example', 'c.example'],
        certificates: 1,
        connectorCertificates: [],
      });
    });
  });

  describe("revoking a colleague's certificate", () => {
    it.each(['owner', 'admin'] as const)('is open to an %s', async (role) => {
      const org = await addOrg('owner', 'ann', 'bob');
      await repo(User).update('bob', { role: 'admin' });
      const cert = await addCert('ann', { crtPem: 'PEM' });
      const actor = role === 'owner' ? 'owner' : 'bob';

      await certs.revoke(cert.id, actor, 1);

      expect(await repo(TlsCrt).findOneBy({ id: cert.id })).toMatchObject({
        userId: 'ann',
        status: 'revoked',
        revocationReason: 1,
      });
      expect(email.sendCertRevoked).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'ann@example.com' }),
      );
      expect(org.ownerId).toBe('owner');
    });

    it('is refused to members and outside the organization', async () => {
      await addOrg('owner', 'ann', 'bob');
      await addOrg('elsewhere');
      const cert = await addCert('ann', { crtPem: 'PEM' });

      for (const actor of ['bob', 'elsewhere']) {
        await expect(certs.revoke(cert.id, actor)).rejects.toThrow(
          NotFoundException,
        );
      }
      await expect(certs.revoke(cert.id, 'ann')).resolves.toMatchObject({
        status: 'revoked',
      });
    });
  });

  describe('probes shared between members', () => {
    const assign = async (endpointOwner: string, probeOwner: string | null) => {
      const probeId = `${probeOwner ?? 'hosted'}-probe`;
      await repo(Probe).save({
        id: probeId,
        name: probeId,
        version: '1',
        mode: probeOwner ? 'connected' : 'hosted',
        os: 'linux',
        arch: 'amd64',
        userId: probeOwner,
      });
      const endpoint = await repo(Endpoint).save({
        userId: endpointOwner,
        host: `${endpointOwner}-${probeId}.example`,
        port: 443,
      } as Endpoint);
      await repo(EndpointProbeAssignment).insert({
        endpointId: endpoint.id,
        probeId,
      });
    };
    const assigned = async () =>
      (
        await repo(EndpointProbeAssignment).find({
          relations: { endpoint: true },
        })
      )
        .map((a) => `${a.endpoint.userId} on ${a.probeId}`)
        .sort();
    const setUp = async () => {
      const org = await addOrg('owner', 'ann', 'bob');
      await assign('ann', 'ann');
      await assign('ann', 'bob');
      await assign('ann', null);
      await assign('owner', 'ann');
      await assign('owner', 'bob');
      return org;
    };

    it('are unassigned when one of them leaves', async () => {
      const org = await setUp();

      await orgs.removeMember(org.id, 'ann', 'ann');

      expect(await assigned()).toEqual([
        'ann on ann-probe',
        'ann on hosted-probe',
        'owner on bob-probe',
      ]);
    });

    it('are unassigned when the organization is deleted', async () => {
      const org = await setUp();

      await orgs.delete(org.id, 'owner');
      expect(await runJob(org.id)).toBe('completed');

      expect(await assigned()).toEqual([
        'ann on ann-probe',
        'ann on hosted-probe',
      ]);
    });
  });

  describe('certificates renewed by a connector', () => {
    /** A connector of the user that installs these certificates. */
    const addConnector = async (
      userId: string,
      certificates: TlsCrt[],
      columns: Partial<Connector> = {},
    ) => {
      const connector = await repo(Connector).save({
        userId,
        name: `${userId}-connector`,
        scopes: ['certs:read', 'certs:renew'],
        ...columns,
      } as Connector);
      for (const { id } of certificates) {
        for (const label of ['web', 'db']) {
          await repo(ConnectorDeployment).insert({
            connectorId: connector.id,
            certificateId: id,
            label,
            state: 'deployed' as ConnectorDeployment['state'],
            updatedAt: new Date(),
            reportedAt: new Date(),
          });
        }
      }
    };
    const managed = (userId: string, name: string) =>
      addCert(userId, { managedBy: 'connector', requestedNames: [name] });
    const names = (impact: OrgChangeImpact) =>
      impact.connectorCertificates.map((c) => [c.connectorName, c.name]);
    const emails = async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return email.sendConnectorAccessLost.mock.calls
        .map(
          ([ctx]: [ConnectorAccessLostContext]) =>
            [
              ctx.email,
              ctx.reason,
              ctx.certificates.map(
                (c) => `${c.certificateName}: ${c.connectors.join(', ')}`,
              ),
            ] as const,
        )
        .sort((a, b) => a[0].localeCompare(b[0]));
    };

    /** Ann's connector renews for Ann and the owner, Bob's for Ann. */
    const setUp = async () => {
      const org = await addOrg('owner', 'ann', 'bob');
      const anns = await managed('ann', 'ann.example');
      const owners = await managed('owner', 'owner.example');
      // Its connector can still request it again
      await repo(TlsCrt).update(owners.id, { status: 'failed' });
      const other = await addCert('owner', { requestedNames: ['x.example'] });
      await addConnector('ann', [anns, owners, other]);
      await addConnector('bob', [anns]);
      await addConnector('bob', [owners], { revokedAt: new Date() });
      return org;
    };

    it('names them and tells their owners when a member leaves', async () => {
      const org = await setUp();

      expect(
        names(await orgs.changeImpact(org.id, 'ann', 'member_leaves', 'ann')),
      ).toEqual([
        ['ann-connector', 'owner.example'],
        ['bob-connector', 'ann.example'],
      ]);
      await orgs.removeMember(org.id, 'ann', 'ann');

      expect(await emails()).toEqual([
        [
          'ann@example.com',
          'you are no longer a member of Org of owner',
          ['ann.example: bob-connector'],
        ],
        [
          'owner@example.com',
          'someone is no longer a member of Org of owner',
          ['owner.example: ann-connector'],
        ],
      ]);
    });

    it('does the same when a member becomes a viewer, once', async () => {
      const org = await setUp();

      expect(
        names(
          await orgs.changeImpact(
            org.id,
            'owner',
            'member_becomes_viewer',
            'ann',
          ),
        ),
      ).toEqual([
        ['ann-connector', 'ann.example'],
        ['ann-connector', 'owner.example'],
      ]);
      await orgs.updateMemberRole(org.id, 'owner', 'ann', 'admin');
      expect(await emails()).toEqual([]);
      await orgs.updateMemberRole(org.id, 'owner', 'ann', 'viewer');
      await orgs.updateMemberRole(org.id, 'owner', 'ann', 'viewer');

      expect((await emails()).map(([to, , certs]) => [to, certs])).toEqual([
        ['ann@example.com', ['ann.example: ann-connector']],
        ['owner@example.com', ['owner.example: ann-connector']],
      ]);
    });

    it('tells the owner, who gets every certificate, when the organization is deleted', async () => {
      const org = await setUp();

      expect(
        names(await orgs.changeImpact(org.id, 'owner', 'organization_deleted')),
      ).toEqual([
        ['ann-connector', 'ann.example'],
        ['ann-connector', 'owner.example'],
        ['bob-connector', 'ann.example'],
      ]);
      await orgs.delete(org.id, 'owner');
      expect(await runJob(org.id)).toBe('completed');

      expect(await emails()).toEqual([
        [
          'owner@example.com',
          'the organization Org of owner was deleted',
          [
            'ann.example: ann-connector, bob-connector',
            'owner.example: ann-connector',
          ],
        ],
      ]);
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
