import { IsNull } from 'typeorm';
import {
  FUNNEL_USER_SELECT,
  FunnelService,
  opsNotificationText,
  parseOpsNotifyEvents,
} from './funnel.service';
import type { User } from '../users/entities/user.entity';

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 'u1',
    username: 'alice',
    email: 'alice@example.com',
    createdAt: new Date('2027-01-05T10:00:00Z'),
    firstDomainAddedAt: null,
    firstDomainVerifiedAt: null,
    firstCertIssuedAt: null,
    firstCertRenewedAt: null,
    firstPaidAt: null,
    isInternal: false,
    ...overrides,
  } as User;
}

describe('FunnelService', () => {
  let eventRepo: { insert: jest.Mock };
  let userRepo: { findOne: jest.Mock; update: jest.Mock };
  let metrics: { funnelEventsTotal: { inc: jest.Mock } };
  let email: { sendOpsNotification: jest.Mock };

  function build(env: Record<string, string> = {}): FunnelService {
    const config = { get: jest.fn((key: string) => env[key]) };
    return new FunnelService(
      eventRepo as never,
      userRepo as never,
      metrics as never,
      email as never,
      config as never,
    );
  }

  beforeEach(() => {
    eventRepo = { insert: jest.fn().mockResolvedValue({}) };
    userRepo = {
      findOne: jest.fn().mockResolvedValue(makeUser()),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    metrics = { funnelEventsTotal: { inc: jest.fn() } };
    email = { sendOpsNotification: jest.fn().mockResolvedValue(undefined) };
  });

  describe('record', () => {
    it('stores the event with sanitized props and counts it', async () => {
      await build().record('domain.added', 'u1', {
        first: true,
        hostname: 'secret.example.com',
      });
      expect(eventRepo.insert).toHaveBeenCalledWith({
        event: 'domain.added',
        userId: 'u1',
        props: { first: true },
      });
      expect(metrics.funnelEventsTotal.inc).toHaveBeenCalledWith({
        event: 'domain.added',
      });
    });

    it('does nothing for internal accounts', async () => {
      userRepo.findOne.mockResolvedValue(makeUser({ isInternal: true }));
      await build({ KK_OPS_NOTIFY_EMAIL: 'ops@example.com' }).record(
        'account.signed_up',
        'u1',
      );
      expect(eventRepo.insert).not.toHaveBeenCalled();
      expect(metrics.funnelEventsTotal.inc).not.toHaveBeenCalled();
      expect(email.sendOpsNotification).not.toHaveBeenCalled();
    });

    it('uses a preloaded user without looking it up', async () => {
      await build().record('account.signed_up', 'u1', {}, { user: makeUser() });
      expect(userRepo.findOne).not.toHaveBeenCalled();
      expect(eventRepo.insert).toHaveBeenCalled();
    });

    it('stores account.deleted without a userId', async () => {
      await build().record('account.deleted', 'u1', {}, { user: makeUser() });
      expect(eventRepo.insert).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'account.deleted', userId: null }),
      );
    });

    it('loads the funnel columns, which are not selected by default', async () => {
      await build().record('domain.added', 'u1');
      expect(userRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'u1' },
        select: FUNNEL_USER_SELECT,
      });
      expect(FUNNEL_USER_SELECT.isInternal).toBe(true);
    });

    it('reports a deleted account without saying whose it was', async () => {
      await build({ KK_OPS_NOTIFY_EMAIL: 'ops@example.com' }).record(
        'account.deleted',
        'u1',
        {},
        { user: makeUser() },
      );
      expect(email.sendOpsNotification).toHaveBeenCalledTimes(1);
      const [, subject, text] = email.sendOpsNotification.mock.calls[0];
      expect(subject).toBe('[KK funnel] account.deleted');
      expect(text).toContain('event:            account.deleted');
      expect(text).not.toMatch(/alice|u1|user|signed up/);
    });

    it('never throws', async () => {
      eventRepo.insert.mockRejectedValue(new Error('db down'));
      await expect(
        build().record('domain.added', 'u1', { first: true }),
      ).resolves.toBeUndefined();
      userRepo.findOne.mockRejectedValue(new Error('db down'));
      await expect(
        build().record('domain.added', 'u1'),
      ).resolves.toBeUndefined();
    });

    it('sends no ops email when KK_OPS_NOTIFY_EMAIL is unset', async () => {
      await build().record('account.signed_up', 'u1');
      expect(email.sendOpsNotification).not.toHaveBeenCalled();
    });

    it('emails ops for default events, :first only for the first one', async () => {
      const service = build({ KK_OPS_NOTIFY_EMAIL: 'ops@example.com' });

      await service.record('account.signed_up', 'u1');
      expect(email.sendOpsNotification).toHaveBeenCalledWith(
        'ops@example.com',
        // Subjects are logged, so they don't name the account
        '[KK funnel] account.signed_up',
        expect.stringContaining('alice <alice@example.com>'),
      );

      email.sendOpsNotification.mockClear();
      await service.record('domain.verified', 'u1', { first: false });
      expect(email.sendOpsNotification).not.toHaveBeenCalled();
      await service.record('domain.verified', 'u1', { first: true });
      expect(email.sendOpsNotification).toHaveBeenCalledTimes(1);

      email.sendOpsNotification.mockClear();
      await service.record('domain.added', 'u1', { first: true });
      expect(email.sendOpsNotification).not.toHaveBeenCalled();
    });

    it('follows KK_OPS_NOTIFY_EVENTS when set', async () => {
      const service = build({
        KK_OPS_NOTIFY_EMAIL: 'ops@example.com',
        KK_OPS_NOTIFY_EVENTS: 'domain.added',
      });
      await service.record('account.signed_up', 'u1');
      expect(email.sendOpsNotification).not.toHaveBeenCalled();
      await service.record('domain.added', 'u1', { first: false });
      expect(email.sendOpsNotification).toHaveBeenCalledTimes(1);
    });

    it('uses the default events when KK_OPS_NOTIFY_EVENTS is empty', async () => {
      // An optional <<?KEY>> placeholder in the deploy template renders as ''.
      const service = build({
        KK_OPS_NOTIFY_EMAIL: 'ops@example.com',
        KK_OPS_NOTIFY_EVENTS: ' ',
      });
      await service.record('account.signed_up', 'u1');
      expect(email.sendOpsNotification).toHaveBeenCalledTimes(1);
    });
  });

  describe('markFirst', () => {
    it('sets the column only while it is null', async () => {
      await expect(build().markFirst('u1', 'firstPaidAt')).resolves.toBe(true);
      expect(userRepo.update).toHaveBeenCalledWith(
        { id: 'u1', firstPaidAt: IsNull() },
        { firstPaidAt: expect.any(Date) },
      );
    });

    it('returns false when another call already set it', async () => {
      userRepo.update.mockResolvedValue({ affected: 0 });
      await expect(build().markFirst('u1', 'firstPaidAt')).resolves.toBe(false);
    });

    it('returns false without a user or on error', async () => {
      await expect(build().markFirst(null, 'firstPaidAt')).resolves.toBe(false);
      userRepo.update.mockRejectedValue(new Error('db down'));
      await expect(build().markFirst('u1', 'firstPaidAt')).resolves.toBe(false);
    });

    it('lets exactly one of two concurrent calls win', async () => {
      let set = false;
      userRepo.update.mockImplementation(async () => {
        await Promise.resolve();
        if (set) return { affected: 0 };
        set = true;
        return { affected: 1 };
      });
      const service = build();
      const results = await Promise.all([
        service.markFirst('u1', 'firstCertIssuedAt'),
        service.markFirst('u1', 'firstCertIssuedAt'),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
    });
  });

  describe('carryFirstPaid', () => {
    it("gives the new owner the previous owner's date unless they have one", async () => {
      const firstPaidAt = new Date('2027-01-01T00:00:00Z');
      userRepo.findOne.mockResolvedValue({ id: 'old', firstPaidAt });
      await build().carryFirstPaid('old', 'new');
      expect(userRepo.update).toHaveBeenCalledWith(
        { id: 'new', firstPaidAt: IsNull() },
        { firstPaidAt },
      );
    });

    it('does nothing when the previous owner never had a paid plan', async () => {
      userRepo.findOne.mockResolvedValue({ id: 'old', firstPaidAt: null });
      await build().carryFirstPaid('old', 'new');
      expect(userRepo.update).not.toHaveBeenCalled();
    });

    it('never throws', async () => {
      userRepo.findOne.mockRejectedValue(new Error('db down'));
      await expect(
        build().carryFirstPaid('old', 'new'),
      ).resolves.toBeUndefined();
    });
  });

  it('matches internal emails from KK_INTERNAL_USER_EMAILS', () => {
    const service = build({ KK_INTERNAL_USER_EMAILS: '@krakenkey.io' });
    expect(service.isInternalEmail('luke@krakenkey.io')).toBe(true);
    expect(service.isInternalEmail('someone@example.com')).toBe(false);
  });
});

describe('parseOpsNotifyEvents', () => {
  it('reads events and :first, ignoring unknown names', () => {
    expect(
      parseOpsNotifyEvents(' account.signed_up , cert.issued:first, bogus '),
    ).toEqual([
      { event: 'account.signed_up', firstOnly: false },
      { event: 'cert.issued', firstOnly: true },
    ]);
  });
});

describe('opsNotificationText', () => {
  it('lists the event, the user and their milestones', () => {
    const text = opsNotificationText(
      'cert.issued',
      { first: true },
      makeUser({ firstDomainAddedAt: new Date('2027-01-05T11:00:00Z') }),
      new Date('2027-01-06T00:00:00Z'),
    );
    expect(text).toContain('event:            cert.issued (first=true)');
    expect(text).toContain('user id:          u1');
    expect(text).toContain('domain added:     2027-01-05T11:00:00.000Z');
    expect(text).toContain('domain verified:  no');
    expect(text).toContain('source:           unknown');
    expect(
      opsNotificationText(
        'account.signed_up',
        {},
        makeUser({ signupSource: 'reddit/my-post' }),
      ),
    ).toContain('source:           reddit/my-post');
  });
});
