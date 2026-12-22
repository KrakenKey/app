import { ConfigService } from '@nestjs/config';
import { In, IsNull } from 'typeorm';
import { CertStatus, type ParsedCsr } from '@krakenkey/shared';
import {
  CHALLENGE_STALE_AFTER_MS,
  ChallengeRecordSweeperService,
  MAX_NAMES_PER_RUN,
  challengeRecordName,
} from './challenge-record-sweeper.service';
import {
  type ChallengeTxtSeenService,
  type SeenValue,
  seenKey,
} from './challenge-txt-seen.service';
import type { DnsProvider } from '../interfaces/dns-provider.interface';
import {
  AUTH_ZONE,
  fakeCloudflareStrategy,
  fakeRoute53Strategy,
} from '../strategies/dns-strategies.testing';
import {
  InMemoryLockStore,
  inMemoryJobLock,
} from '../../../common/scheduling/scheduled-job-lock.testing';

const MINUTE = 60_000;
const T0 = new Date('2026-12-20T10:50:00Z');
const later = (ms: number) => new Date(T0.getTime() + ms);

/** A value in the shape of a key authorization (43 base64url chars). */
const token = (label: string) => label.padEnd(43, 'A');

/** ChallengeTxtSeenService in memory, with the same semantics as its SQL. */
class InMemorySeen {
  rows = new Map<string, SeenValue & { firstSeenAt: Date; lastSeenAt: Date }>();

  touch(values: SeenValue[], now: Date): Promise<Map<string, Date>> {
    const result = new Map<string, Date>();
    for (const v of values) {
      const key = seenKey(v);
      const row = this.rows.get(key) ?? {
        ...v,
        firstSeenAt: now,
        lastSeenAt: now,
      };
      row.lastSeenAt = now;
      this.rows.set(key, row);
      result.set(key, row.firstSeenAt);
    }
    return Promise.resolve(result);
  }

  forgetUnseenSince(since: Date): Promise<void> {
    for (const [key, row] of this.rows) {
      if (row.lastSeenAt < since) this.rows.delete(key);
    }
    return Promise.resolve();
  }
}

interface CertRow {
  id: number;
  parsedCsr: ParsedCsr | null;
  requestedNames: string[] | null;
}

function sweeper(
  dns: DnsProvider,
  opts: {
    certs?: CertRow[];
    lockStore?: InMemoryLockStore;
    zone?: string;
  } = {},
) {
  const repo = { find: jest.fn().mockResolvedValue(opts.certs ?? []) };
  const seen = new InMemorySeen();
  const { lock } = inMemoryJobLock(opts.lockStore);
  const config = new ConfigService({
    KK_ACME_AUTH_ZONE_DOMAIN: opts.zone ?? AUTH_ZONE,
  });
  const svc = new ChallengeRecordSweeperService(
    dns,
    repo as any,
    seen as unknown as ChallengeTxtSeenService,
    lock,
    config,
  );
  return { svc, repo, seen };
}

describe('ChallengeRecordSweeperService on Route53', () => {
  const name = `example-com.${AUTH_ZONE}`;

  it('removes a leaked value an hour after it first saw it', async () => {
    const { strategy, fake } = fakeRoute53Strategy();
    fake.put(name, [token('leaked')]);
    const { svc } = sweeper(strategy);

    expect(await svc.sweep(T0)).toBe(0);
    expect(await svc.sweep(later(CHALLENGE_STALE_AFTER_MS - MINUTE))).toBe(0);
    expect(fake.values(`${name}.`)).toEqual([`"${token('leaked')}"`]);

    expect(await svc.sweep(later(CHALLENGE_STALE_AFTER_MS))).toBe(1);
    expect(fake.sets.has(`${name}.`)).toBe(false);
  });

  it('keeps a younger value at the same name', async () => {
    const { strategy, fake } = fakeRoute53Strategy();
    fake.put(name, [token('leaked')]);
    const { svc } = sweeper(strategy);

    await svc.sweep(T0);
    // An order publishes its challenge at the same name half an hour later
    await strategy.createRecord('_acme-challenge.example.com', token('live'));
    await svc.sweep(later(30 * MINUTE));

    await svc.sweep(later(CHALLENGE_STALE_AFTER_MS));
    expect(fake.values(`${name}.`)).toEqual([`"${token('live')}"`]);
  });

  it('never touches values that are not key authorizations', async () => {
    const { strategy, fake } = fakeRoute53Strategy();
    fake.put(`mail.${AUTH_ZONE}`, ['v=spf1 -all']);
    fake.put(name, [token('short').slice(0, 42), `${token('x')}=`]);
    const { svc, seen } = sweeper(strategy);

    await svc.sweep(T0);
    await svc.sweep(later(3 * CHALLENGE_STALE_AFTER_MS));

    expect(fake.values(`mail.${AUTH_ZONE}.`)).toEqual(['"v=spf1 -all"']);
    expect(fake.values(`${name}.`)).toHaveLength(2);
    expect(seen.rows.size).toBe(0);
    expect(fake.changeCalls).toBe(0);
  });

  it('keeps values at the record of a certificate in flight', async () => {
    const { strategy, fake } = fakeRoute53Strategy();
    fake.put(name, [token('old')]);
    fake.put(`other-com.${AUTH_ZONE}`, [token('old')]);
    // The wildcard's challenge is published at the apex's record
    const { svc, repo } = sweeper(strategy, {
      certs: [{ id: 1, parsedCsr: null, requestedNames: ['*.Example.com'] }],
    });

    await svc.sweep(T0);
    await svc.sweep(later(2 * CHALLENGE_STALE_AFTER_MS));

    expect(fake.values(`${name}.`)).toEqual([`"${token('old')}"`]);
    expect(fake.sets.has(`other-com.${AUTH_ZONE}.`)).toBe(false);
    // Pending, issuing and started renewals; a queued renewal has no order
    expect(repo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: In([
            CertStatus.PENDING,
            CertStatus.ISSUING,
            CertStatus.RENEWING,
          ]),
          renewalQueuedAt: IsNull(),
        },
      }),
    );
  });

  it('finds the names in flight from the CSR, loading it from the database', async () => {
    const { strategy, fake } = fakeRoute53Strategy();
    fake.put(name, [token('old')]);
    const { svc, repo } = sweeper(strategy);
    const row: CertRow = {
      id: 1,
      parsedCsr: {
        subject: [{ shortName: 'CN', value: 'example.com' }],
        extensions: [],
      } as unknown as ParsedCsr,
      requestedNames: null,
    };
    // Like the database, return only the selected columns
    repo.find.mockImplementation(
      ({ select }: { select: Record<string, boolean> }) =>
        Promise.resolve([
          Object.fromEntries(Object.entries(row).filter(([k]) => select[k])),
        ]),
    );

    await svc.sweep(T0);
    expect(await svc.sweep(later(2 * CHALLENGE_STALE_AFTER_MS))).toBe(0);
    expect(fake.values(`${name}.`)).toEqual([`"${token('old')}"`]);
  });

  it('keeps an old value whose certificate is retried during the sweep', async () => {
    const { strategy, fake } = fakeRoute53Strategy();
    fake.put(name, [token('old')]);
    fake.put(`other-com.${AUTH_ZONE}`, [token('old')]);
    const { svc, repo } = sweeper(strategy);
    await svc.sweep(T0);

    // The retry starts after the first look at the certificates. The CA can
    // return the same pending order, which needs the same value again
    repo.find
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        { id: 1, parsedCsr: null, requestedNames: ['example.com'] },
      ]);

    expect(await svc.sweep(later(2 * CHALLENGE_STALE_AFTER_MS))).toBe(1);
    expect(fake.values(`${name}.`)).toEqual([`"${token('old')}"`]);
    expect(fake.sets.has(`other-com.${AUTH_ZONE}.`)).toBe(false);
  });

  it('forgets values that are no longer in the zone', async () => {
    const { strategy, fake } = fakeRoute53Strategy();
    fake.put(name, [token('a')]);
    const { svc, seen } = sweeper(strategy);

    await svc.sweep(T0);
    expect([...seen.rows.values()].map((r) => r.value)).toEqual([token('a')]);

    // Its order cleaned it up after all
    await strategy.removeRecord('_acme-challenge.example.com', token('a'));
    await svc.sweep(later(MINUTE));
    expect(seen.rows.size).toBe(0);
  });

  it('starts the hour again for a value that left and came back', async () => {
    const { strategy, fake } = fakeRoute53Strategy();
    fake.put(name, [token('a')]);
    const { svc } = sweeper(strategy);

    await svc.sweep(T0);
    fake.sets.clear();
    await svc.sweep(later(30 * MINUTE));
    fake.put(name, [token('a')]);
    await svc.sweep(later(40 * MINUTE));

    expect(await svc.sweep(later(CHALLENGE_STALE_AFTER_MS))).toBe(0);
    expect(await svc.sweep(later(100 * MINUTE))).toBe(1);
  });
});

describe('ChallengeRecordSweeperService on Cloudflare', () => {
  const name = `example-com.${AUTH_ZONE}`;

  it('removes values over an hour old by created_on, on the first run', async () => {
    const { strategy, fake } = fakeCloudflareStrategy();
    fake.add(name, token('old'), CHALLENGE_STALE_AFTER_MS + MINUTE);
    fake.add(name, `"${token('quoted')}"`, 5 * CHALLENGE_STALE_AFTER_MS);
    fake.add(name, token('young'), 10 * MINUTE);
    const { svc, seen } = sweeper(strategy);

    expect(await svc.sweep(fake.now)).toBe(2);

    expect(fake.records.map((r) => r.content)).toEqual([token('young')]);
    // created_on is enough; nothing is tracked
    expect(seen.rows.size).toBe(0);
  });

  it('keeps old values at the record of a certificate in flight', async () => {
    const { strategy, fake } = fakeCloudflareStrategy();
    fake.add(
      `sub-example-com.${AUTH_ZONE}`,
      token('old'),
      3 * CHALLENGE_STALE_AFTER_MS,
    );
    const { svc } = sweeper(strategy, {
      certs: [{ id: 1, parsedCsr: null, requestedNames: ['sub.example.com'] }],
    });

    expect(await svc.sweep(fake.now)).toBe(0);
    expect(fake.records).toHaveLength(1);
  });

  it(`cleans at most ${MAX_NAMES_PER_RUN} records a run and leaves the rest for the next`, async () => {
    const { strategy, fake } = fakeCloudflareStrategy();
    for (let i = 0; i <= MAX_NAMES_PER_RUN; i++) {
      fake.add(
        `host-${i}.${AUTH_ZONE}`,
        token(`t${i}`),
        2 * CHALLENGE_STALE_AFTER_MS,
      );
    }
    const { svc } = sweeper(strategy);

    expect(await svc.sweep(fake.now)).toBe(MAX_NAMES_PER_RUN);
    expect(fake.records).toHaveLength(1);
    expect(await svc.sweep(fake.now)).toBe(1);
    expect(fake.records).toHaveLength(0);
  });

  it('goes on with the other records when one fails', async () => {
    const { strategy, fake } = fakeCloudflareStrategy();
    fake.add(`a-com.${AUTH_ZONE}`, token('a'), 2 * CHALLENGE_STALE_AFTER_MS);
    fake.add(`b-com.${AUTH_ZONE}`, token('b'), 2 * CHALLENGE_STALE_AFTER_MS);
    const remove = strategy.removeChallengeValues.bind(strategy);
    jest
      .spyOn(strategy, 'removeChallengeValues')
      .mockImplementation((recordName, values) =>
        recordName.startsWith('a-com.')
          ? Promise.reject(new Error('rate limited'))
          : remove(recordName, values),
      );
    const { svc } = sweeper(strategy);

    expect(await svc.sweep(fake.now)).toBe(1);
    expect(fake.records.map((r) => r.content)).toEqual([token('a')]);
  });
});

describe('ChallengeRecordSweeperService schedule', () => {
  it('runs once an hour across API processes', async () => {
    const { strategy, fake } = fakeCloudflareStrategy();
    fake.add(`a-com.${AUTH_ZONE}`, token('a'), 2 * CHALLENGE_STALE_AFTER_MS);
    const lockStore = new InMemoryLockStore();
    const first = sweeper(strategy, { lockStore });
    const second = sweeper(strategy, { lockStore });
    const list = jest.spyOn(strategy, 'listChallengeValues');

    await first.svc.sweepStaleChallenges(fake.now);
    await second.svc.sweepStaleChallenges(fake.now);

    expect(list).toHaveBeenCalledTimes(1);
    expect(fake.records).toHaveLength(0);
  });

  it('logs a failed run instead of throwing', async () => {
    const { strategy } = fakeRoute53Strategy();
    jest
      .spyOn(strategy, 'listChallengeValues')
      .mockRejectedValue(new Error('AccessDenied'));
    const { svc } = sweeper(strategy);

    await expect(svc.sweepStaleChallenges(T0)).resolves.toBeUndefined();
  });

  it('does nothing without an auth zone', async () => {
    const { strategy } = fakeRoute53Strategy();
    const list = jest.spyOn(strategy, 'listChallengeValues');
    const { svc } = sweeper(strategy, { zone: '' });

    await svc.sweepStaleChallenges(T0);

    expect(list).not.toHaveBeenCalled();
  });
});

describe('challengeRecordName', () => {
  it('names the record the DNS strategies publish at', () => {
    expect(challengeRecordName('*.Sub.Example.com', 'Acme.Example.net')).toBe(
      'sub-example-com.acme.example.net',
    );
    expect(challengeRecordName('a.b-example.com', AUTH_ZONE)).toBe(
      challengeRecordName('a-b.example.com', AUTH_ZONE),
    );
  });
});
