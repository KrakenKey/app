import { ListResourceRecordSetsCommand } from '@aws-sdk/client-route-53';
import { Route53DnsStrategy } from './route53-dns.strategy';
import { CloudflareDnsStrategy } from './cloudflare-dns.strategy';
import {
  AUTH_ZONE,
  FakeCloudflare,
  FakeRoute53,
  fakeCloudflareStrategy,
  fakeRoute53Strategy,
} from './dns-strategies.testing';

describe('Route53DnsStrategy', () => {
  let strategy: Route53DnsStrategy;
  let fake: FakeRoute53;
  const name = 'a-b-example-com.acme.example.net.';

  beforeEach(() => {
    ({ strategy, fake } = fakeRoute53Strategy());
  });

  it('keeps both values when two challenges share a record name', async () => {
    // a-b.example.com and a.b-example.com flatten to the same label
    await strategy.createRecord('_acme-challenge.a-b.example.com', 'token-1');
    await strategy.createRecord('_acme-challenge.a.b-example.com', 'token-2');

    expect(fake.values(name)).toEqual(['"token-1"', '"token-2"']);
  });

  it('removes only its own value', async () => {
    await strategy.createRecord('_acme-challenge.a-b.example.com', 'token-1');
    await strategy.createRecord('_acme-challenge.a.b-example.com', 'token-2');

    await strategy.removeRecord('_acme-challenge.a.b-example.com', 'token-2');
    expect(fake.values(name)).toEqual(['"token-1"']);

    await strategy.removeRecord('_acme-challenge.a-b.example.com', 'token-1');
    expect(fake.sets.has(name)).toBe(false);
  });

  it('loses no value when changes to the same name race', async () => {
    await Promise.all([
      strategy.createRecord('_acme-challenge.a-b.example.com', 'token-1'),
      strategy.createRecord('_acme-challenge.a.b-example.com', 'token-2'),
      strategy.createRecord('_acme-challenge.a-b.example.com', 'token-3'),
    ]);
    expect(fake.values(name).sort()).toEqual([
      '"token-1"',
      '"token-2"',
      '"token-3"',
    ]);

    await Promise.all([
      strategy.removeRecord('_acme-challenge.a-b.example.com', 'token-1'),
      strategy.removeRecord('_acme-challenge.a-b.example.com', 'token-3'),
    ]);
    expect(fake.values(name)).toEqual(['"token-2"']);
  });

  it('does nothing for a value that is already there or already gone', async () => {
    await strategy.createRecord('_acme-challenge.example.com', 'token-1');
    const calls = fake.changeCalls;

    await strategy.createRecord('_acme-challenge.example.com', 'token-1');
    await strategy.removeRecord('_acme-challenge.example.com', 'other');
    await strategy.removeRecord('_acme-challenge.nothing.example.com', 'x');

    expect(fake.changeCalls).toBe(calls);
  });

  it('ignores a neighbouring record that only starts after the name', async () => {
    fake.sets.set('b-example-com.acme.example.net.', {
      Name: 'b-example-com.acme.example.net.',
      Type: 'TXT',
      TTL: 60,
      ResourceRecords: [{ Value: '"other"' }],
    });

    await strategy.removeRecord('_acme-challenge.a.example.com', 'other');

    expect(fake.values('b-example-com.acme.example.net.')).toEqual(['"other"']);
  });

  it('gives up after repeated conflicts', async () => {
    jest.spyOn(fake, 'send').mockImplementation((command: unknown) => {
      if (command instanceof ListResourceRecordSetsCommand) {
        return Promise.resolve({ ResourceRecordSets: [] });
      }
      return Promise.reject(
        Object.assign(new Error('conflict'), { name: 'InvalidChangeBatch' }),
      );
    });

    await expect(
      strategy.createRecord('_acme-challenge.example.com', 'token-1'),
    ).rejects.toThrow('conflict');
  }, 10_000);

  it('does not retry other errors', async () => {
    const send = jest
      .spyOn(fake, 'send')
      .mockImplementation((command: unknown) => {
        if (command instanceof ListResourceRecordSetsCommand) {
          return Promise.resolve({ ResourceRecordSets: [] });
        }
        return Promise.reject(
          Object.assign(new Error('denied'), { name: 'AccessDenied' }),
        );
      });

    await expect(
      strategy.createRecord('_acme-challenge.example.com', 'token-1'),
    ).rejects.toThrow('denied');
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('Route53DnsStrategy challenge listing', () => {
  let strategy: Route53DnsStrategy;
  let fake: FakeRoute53;

  beforeEach(() => {
    ({ strategy, fake } = fakeRoute53Strategy());
  });

  it('lists every TXT value one label below the auth zone, across pages', async () => {
    // More sets than one page (300)
    for (let i = 0; i < 320; i++) {
      fake.put(`host-${String(i).padStart(3, '0')}.${AUTH_ZONE}`, [`v${i}`]);
    }
    fake.put(`two-values.${AUTH_ZONE}`, ['a', 'b']);
    // Not where challenges go: the zone apex, deeper names, other types
    fake.put(AUTH_ZONE, ['apex']);
    fake.put(`deep.label.${AUTH_ZONE}`, ['deep']);
    fake.put(`a-record.${AUTH_ZONE}`, ['192.0.2.1'], 'A');
    fake.put('other-zone.example.org', ['elsewhere']);

    const values = await strategy.listChallengeValues();

    expect(fake.listCalls).toBe(2);
    expect(values).toHaveLength(322);
    expect(values).toContainEqual({
      recordName: `host-007.${AUTH_ZONE}`,
      value: 'v7',
      createdAt: null,
    });
    expect(
      values.filter((v) => v.recordName === `two-values.${AUTH_ZONE}`),
    ).toEqual([
      { recordName: `two-values.${AUTH_ZONE}`, value: 'a', createdAt: null },
      { recordName: `two-values.${AUTH_ZONE}`, value: 'b', createdAt: null },
    ]);
    const names = new Set(values.map((v) => v.recordName));
    expect(names.has(AUTH_ZONE)).toBe(false);
    expect(names.has(`deep.label.${AUTH_ZONE}`)).toBe(false);
    expect(names.has(`a-record.${AUTH_ZONE}`)).toBe(false);
  });

  it('removes the given values and keeps the others at the name', async () => {
    const name = `example-com.${AUTH_ZONE}`;
    fake.put(name, ['old-1', 'old-2', 'live']);

    await strategy.removeChallengeValues(name, ['old-1', 'old-2']);

    expect(fake.values(`${name}.`)).toEqual(['"live"']);
  });

  it('deletes the set when no value is left', async () => {
    const name = `example-com.${AUTH_ZONE}`;
    fake.put(name, ['old-1']);

    await strategy.removeChallengeValues(name, ['old-1']);

    expect(fake.sets.has(`${name}.`)).toBe(false);
  });

  it('keeps a value an order adds while the values are being removed', async () => {
    const name = `example-com.${AUTH_ZONE}`;
    fake.put(name, ['old-1']);
    // Lands between the sweep's read and its change batch
    fake.beforeChange = () =>
      strategy.createRecord('_acme-challenge.example.com', 'new-1');

    await strategy.removeChallengeValues(name, ['old-1']);

    expect(fake.values(`${name}.`)).toEqual(['"new-1"']);
  });

  it('changes nothing when none of the values is there', async () => {
    fake.put(`example-com.${AUTH_ZONE}`, ['live']);

    await strategy.removeChallengeValues(`example-com.${AUTH_ZONE}`, ['gone']);

    expect(fake.changeCalls).toBe(0);
  });
});

describe('CloudflareDnsStrategy', () => {
  let strategy: CloudflareDnsStrategy;
  let fake: FakeCloudflare;

  beforeEach(() => {
    ({ strategy, fake } = fakeCloudflareStrategy());
  });

  it('deletes only the record with its own value', async () => {
    await strategy.createRecord('_acme-challenge.a-b.example.com', 'token-1');
    await strategy.createRecord('_acme-challenge.a.b-example.com', 'token-2');

    await strategy.removeRecord('_acme-challenge.a.b-example.com', 'token-2');

    expect(fake.records).toEqual([
      expect.objectContaining({
        name: `a-b-example-com.${AUTH_ZONE}`,
        content: 'token-1',
      }),
    ]);
  });

  it('takes a value that is already published as published', async () => {
    // Left by an interrupted order that the CA hands out again
    const create = jest.spyOn(fake.client.dns.records, 'create');
    const refuse = (code: number) =>
      create.mockImplementationOnce(() => {
        throw Object.assign(new Error('400'), { errors: [{ code }] });
      });

    refuse(81058);
    await expect(
      strategy.createRecord('_acme-challenge.example.com', 'token-1'),
    ).resolves.toBeUndefined();

    refuse(1004);
    await expect(
      strategy.createRecord('_acme-challenge.example.com', 'token-1'),
    ).rejects.toThrow('400');
  });

  it('matches a value Cloudflare returns in quotes', async () => {
    fake.add(`example-com.${AUTH_ZONE}`, '"token-1"');
    fake.add(`example-com.${AUTH_ZONE}`, '"other"');

    await strategy.removeRecord('_acme-challenge.example.com', 'token-1');

    expect(fake.records.map((r) => r.content)).toEqual(['"other"']);
  });

  it('finds its value beyond the first page of records at the name', async () => {
    for (let i = 0; i < 150; i++) {
      fake.add(`example-com.${AUTH_ZONE}`, `leaked-${i}`);
    }
    fake.add(`example-com.${AUTH_ZONE}`, 'token-1');

    await strategy.removeRecord('_acme-challenge.example.com', 'token-1');

    expect(fake.records).toHaveLength(150);
    expect(fake.records.some((r) => r.content === 'token-1')).toBe(false);
  });

  it('lists TXT records one label below the auth zone with created_on', async () => {
    fake.add(`example-com.${AUTH_ZONE}`, '"token-1"', 2 * 3600_000);
    fake.add(`Upper-Case.${AUTH_ZONE}`, 'token-2');
    fake.add(AUTH_ZONE, 'apex');
    fake.add(`deep.label.${AUTH_ZONE}`, 'deep');
    fake.add(`a-record.${AUTH_ZONE}`, '192.0.2.1', 0, 'A');
    fake.add('example.org', 'elsewhere');

    const values = await strategy.listChallengeValues();

    expect(values).toEqual([
      {
        recordName: `example-com.${AUTH_ZONE}`,
        value: 'token-1',
        createdAt: new Date(fake.now.getTime() - 2 * 3600_000),
      },
      {
        recordName: `upper-case.${AUTH_ZONE}`,
        value: 'token-2',
        createdAt: fake.now,
      },
    ]);
  });

  it('removes the given values at a name and keeps the others', async () => {
    const name = `example-com.${AUTH_ZONE}`;
    fake.add(name, 'old-1');
    fake.add(name, '"old-2"');
    fake.add(name, 'live');
    fake.add(`other-com.${AUTH_ZONE}`, 'old-1');

    await strategy.removeChallengeValues(name, ['old-1', 'old-2']);

    expect(fake.records.map((r) => [r.name, r.content])).toEqual([
      [name, 'live'],
      [`other-com.${AUTH_ZONE}`, 'old-1'],
    ]);
  });
});
