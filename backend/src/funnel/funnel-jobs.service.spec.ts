import { FunnelJobsService, weeklyDigestText } from './funnel-jobs.service';
import { parseInternalAccounts } from './internal-accounts';
import type { User } from '../users/entities/user.entity';
import { inMemoryJobLock } from '../common/scheduling/scheduled-job-lock.testing';

describe('FunnelJobsService', () => {
  let userRepo: {
    query: jest.Mock;
    find: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let qb: Record<string, jest.Mock>;
  let eventRepo: { createQueryBuilder: jest.Mock };
  let funnel: {
    internalAccounts: ReturnType<typeof parseInternalAccounts>;
    opsNotifyEmail: string | null;
    markFirst: jest.Mock;
    record: jest.Mock;
  };
  let metrics: { funnelUsers: { set: jest.Mock } };
  let email: { sendOpsNotification: jest.Mock };
  let runOnce: jest.SpyInstance;
  let service: FunnelJobsService;

  beforeEach(() => {
    qb = {};
    for (const m of ['update', 'set', 'where', 'andWhere', 'delete']) {
      qb[m] = jest.fn(() => qb);
    }
    qb.execute = jest.fn().mockResolvedValue({ affected: 2 });
    userRepo = {
      query: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      createQueryBuilder: jest.fn(() => qb),
    };
    eventRepo = { createQueryBuilder: jest.fn(() => qb) };
    funnel = {
      internalAccounts: parseInternalAccounts('luke@example.com,@krakenkey.io'),
      opsNotifyEmail: 'ops@example.com',
      markFirst: jest.fn().mockResolvedValue(true),
      record: jest.fn().mockResolvedValue(undefined),
    };
    metrics = { funnelUsers: { set: jest.fn() } };
    email = { sendOpsNotification: jest.fn().mockResolvedValue(undefined) };
    // The real lock, on an in-memory store
    const { lock } = inMemoryJobLock();
    runOnce = jest.spyOn(lock, 'runOnce');
    service = new FunnelJobsService(
      userRepo as never,
      eventRepo as never,
      funnel as never,
      metrics as never,
      email as never,
      lock,
    );
  });

  describe('syncInternalAccounts', () => {
    it('marks matching accounts internal and never clears the flag', async () => {
      await expect(service.syncInternalAccounts()).resolves.toBe(2);
      expect(qb.set).toHaveBeenCalledWith({ isInternal: true });
      expect(qb.where).toHaveBeenCalledWith('"isInternal" = false');
      expect(qb.andWhere).toHaveBeenCalledWith(expect.any(String), {
        emails: ['luke@example.com'],
        domains: ['krakenkey.io'],
      });
      expect(qb.set).not.toHaveBeenCalledWith({ isInternal: false });
    });

    it('does nothing when no internal accounts are configured', async () => {
      funnel.internalAccounts = parseInternalAccounts('');
      await expect(service.syncInternalAccounts()).resolves.toBe(0);
      expect(userRepo.createQueryBuilder).not.toHaveBeenCalled();
    });
  });

  describe('refreshGauges', () => {
    it('counts outside accounts per stage', async () => {
      userRepo.query.mockResolvedValue([
        {
          signed_up: 5,
          domain_added: 3,
          domain_verified: 2,
          cert_issued: 1,
          cert_renewed: 0,
          paid: 0,
        },
      ]);
      await service.refreshGauges();
      expect(userRepo.query.mock.calls[0][0]).toContain(
        'WHERE "isInternal" = false',
      );
      expect(metrics.funnelUsers.set).toHaveBeenCalledWith(
        { stage: 'signed_up' },
        5,
      );
      expect(metrics.funnelUsers.set).toHaveBeenCalledWith(
        { stage: 'domain_verified' },
        2,
      );
      expect(metrics.funnelUsers.set).toHaveBeenCalledTimes(6);
    });

    it('logs instead of throwing when the query fails', async () => {
      userRepo.query.mockRejectedValue(new Error('db down'));
      await expect(service.refreshGauges()).resolves.toBeUndefined();
    });
  });

  describe('sweepFirstPayments', () => {
    it('records subscription.started once per account', async () => {
      userRepo.query.mockResolvedValue([
        { userId: 'u1', plan: 'pro', source: 'stripe' },
        { userId: 'u2', plan: 'business', source: 'aws_marketplace' },
      ]);
      funnel.markFirst.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      await expect(service.sweepFirstPayments()).resolves.toBe(1);
      expect(funnel.markFirst).toHaveBeenCalledWith('u1', 'firstPaidAt');
      expect(funnel.record).toHaveBeenCalledTimes(1);
      expect(funnel.record).toHaveBeenCalledWith('subscription.started', 'u1', {
        plan: 'pro',
        source: 'stripe',
      });
    });

    it('only looks at active paid subscriptions of accounts not yet marked', async () => {
      userRepo.query.mockResolvedValue([]);
      await service.sweepFirstPayments();
      const sql: string = userRepo.query.mock.calls[0][0];
      expect(sql).toContain('u."firstPaidAt" IS NULL');
      expect(sql).toContain(`s.status = 'active'`);
      expect(sql).toContain(`s.plan <> 'free'`);
      expect(sql).toContain(`u.role = 'owner'`);
    });
  });

  describe('recordFirstPayments', () => {
    it('sweeps on every tick, not once an hour', async () => {
      userRepo.query.mockResolvedValue([]);
      await service.recordFirstPayments();
      await service.recordFirstPayments();
      expect(userRepo.query).toHaveBeenCalledTimes(2);
    });

    it('logs instead of throwing when the query fails', async () => {
      userRepo.query.mockRejectedValue(new Error('db down'));
      await expect(service.recordFirstPayments()).resolves.toBeUndefined();
    });
  });

  describe('sendWeeklyDigest', () => {
    it('emails the digest of outside accounts', async () => {
      await service.sendWeeklyDigest();
      expect(userRepo.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ isInternal: false }),
          // Not selected by default
          select: expect.objectContaining({ firstDomainVerifiedAt: true }),
        }),
      );
      expect(email.sendOpsNotification).toHaveBeenCalledWith(
        'ops@example.com',
        expect.stringContaining('Weekly digest: 0 new account(s)'),
        expect.stringContaining('No new accounts.'),
      );
    });

    it('sends nothing when KK_OPS_NOTIFY_EMAIL is unset', async () => {
      funnel.opsNotifyEmail = null;
      await service.sendWeeklyDigest();
      expect(runOnce).not.toHaveBeenCalled();
      expect(email.sendOpsNotification).not.toHaveBeenCalled();
    });
  });

  it('deletes events past the retention period', async () => {
    await service.deleteOldEvents();
    expect(qb.delete).toHaveBeenCalled();
    expect(qb.where).toHaveBeenCalledWith('"occurredAt" < :cutoff', {
      cutoff: expect.any(Date),
    });
  });
});

describe('weeklyDigestText', () => {
  const now = new Date('2027-01-11T07:30:00Z');
  const user = (overrides: Partial<User>): User =>
    ({
      id: 'u1',
      username: 'alice',
      email: 'alice@example.com',
      createdAt: new Date('2027-01-02T00:00:00Z'),
      firstDomainAddedAt: null,
      firstDomainVerifiedAt: null,
      firstCertIssuedAt: null,
      firstCertRenewedAt: null,
      firstPaidAt: null,
      ...overrides,
    }) as User;

  it('flags accounts stalled before verifying a domain', () => {
    const text = weeklyDigestText(
      [
        user({}),
        user({
          id: 'u2',
          username: 'bob',
          signupSource: 'cli',
          email: 'bob@example.com',
          firstDomainVerifiedAt: new Date('2027-01-03T00:00:00Z'),
        }),
        user({
          id: 'u3',
          username: 'carol',
          email: 'carol@example.com',
          createdAt: new Date('2027-01-10T00:00:00Z'),
        }),
      ],
      now,
    );
    expect(text).toContain('STALLED alice <alice@example.com>');
    expect(text).toContain('\nbob <bob@example.com>');
    expect(text).toContain('\ncarol <carol@example.com>');
    expect(text).toContain('verified 2027-01-03');
    expect(text).toContain('signed up 2027-01-02 | source cli |');
    expect(text).toContain('signed up 2027-01-10 | source unknown |');
  });
});
