import {
  ChangeResourceRecordSetsCommand,
  ListResourceRecordSetsCommand,
  type Change,
  type ResourceRecordSet,
} from '@aws-sdk/client-route-53';
import type { ConfigService } from '@nestjs/config/dist/config.service';
import { Route53DnsStrategy } from './route53-dns.strategy';
import { CloudflareDnsStrategy } from './cloudflare-dns.strategy';

const config = {
  get: (key: string) =>
    ({
      KK_ACME_AUTH_ZONE_DOMAIN: 'acme.example.net',
      KK_AWS_ROUTE53_HOSTED_ZONE_ID: 'Z1',
      KK_CLOUDFLARE_ZONE_ID: 'zone-1',
      KK_CLOUDFLARE_API_TOKEN: 'test',
    })[key],
} as unknown as ConfigService;

/**
 * Route53 in memory, with the rules the strategy relies on: a batch is
 * applied atomically, a DELETE must match the current set exactly and a
 * CREATE fails if the set exists. Every call yields, so concurrent
 * callers interleave between their read and their change.
 */
class FakeRoute53 {
  sets = new Map<string, ResourceRecordSet>();
  changeCalls = 0;

  send = jest.fn(async (command: unknown) => {
    await new Promise((res) => setImmediate(res));
    if (command instanceof ListResourceRecordSetsCommand) {
      const name = command.input.StartRecordName!.toLowerCase() + '.';
      // Like Route53: the first set at or after the start name
      const after = [...this.sets.values()]
        .filter((s) => s.Name! >= name)
        .sort((a, b) => a.Name!.localeCompare(b.Name!));
      return {
        ResourceRecordSets: after.slice(0, 1).map((s) => structuredClone(s)),
      };
    }
    if (command instanceof ChangeResourceRecordSetsCommand) {
      this.changeCalls++;
      const next = new Map(this.sets);
      for (const change of command.input.ChangeBatch!.Changes! as Change[]) {
        const set = change.ResourceRecordSet!;
        const key = set.Name!.toLowerCase().replace(/\.?$/, '.');
        if (change.Action === 'DELETE') {
          const current = next.get(key);
          if (
            !current ||
            JSON.stringify(current.ResourceRecords) !==
              JSON.stringify(set.ResourceRecords)
          ) {
            throw Object.assign(new Error('not found or mismatch'), {
              name: 'InvalidChangeBatch',
            });
          }
          next.delete(key);
        } else if (change.Action === 'CREATE') {
          if (next.has(key)) {
            throw Object.assign(new Error('already exists'), {
              name: 'InvalidChangeBatch',
            });
          }
          next.set(key, { ...structuredClone(set), Name: key });
        }
      }
      this.sets = next;
      return {};
    }
    throw new Error('unexpected command');
  });

  values(name: string): string[] {
    return (this.sets.get(name)?.ResourceRecords ?? []).map((r) => r.Value!);
  }
}

describe('Route53DnsStrategy', () => {
  let strategy: Route53DnsStrategy;
  let fake: FakeRoute53;
  const name = 'a-b-example-com.acme.example.net.';

  beforeEach(() => {
    strategy = new Route53DnsStrategy(config);
    fake = new FakeRoute53();
    (strategy as unknown as { client: FakeRoute53 }).client = fake;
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
    fake.send.mockImplementation(async (command: unknown) => {
      if (command instanceof ListResourceRecordSetsCommand) {
        return { ResourceRecordSets: [] };
      }
      throw Object.assign(new Error('conflict'), {
        name: 'InvalidChangeBatch',
      });
    });

    await expect(
      strategy.createRecord('_acme-challenge.example.com', 'token-1'),
    ).rejects.toThrow('conflict');
  }, 10_000);

  it('does not retry other errors', async () => {
    fake.send.mockImplementation(async (command: unknown) => {
      if (command instanceof ListResourceRecordSetsCommand) {
        return { ResourceRecordSets: [] };
      }
      throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
    });

    await expect(
      strategy.createRecord('_acme-challenge.example.com', 'token-1'),
    ).rejects.toThrow('denied');
    expect(fake.send).toHaveBeenCalledTimes(2);
  });
});

describe('CloudflareDnsStrategy', () => {
  let strategy: CloudflareDnsStrategy;
  let records: { id: string; name: string; content: string }[];
  let client: {
    dns: {
      records: { list: jest.Mock; create: jest.Mock; delete: jest.Mock };
    };
  };

  beforeEach(() => {
    strategy = new CloudflareDnsStrategy(config);
    records = [];
    let nextId = 1;
    client = {
      dns: {
        records: {
          list: jest.fn(({ name }: { name: string }) => ({
            result: records.filter((r) => r.name === name),
          })),
          create: jest.fn(
            ({ name, content }: { name: string; content: string }) => {
              records.push({ id: String(nextId++), name, content });
            },
          ),
          delete: jest.fn((id: string) => {
            records = records.filter((r) => r.id !== id);
          }),
        },
      },
    };
    (strategy as unknown as { client: typeof client }).client = client;
  });

  it('deletes only the record with its own value', async () => {
    await strategy.createRecord('_acme-challenge.a-b.example.com', 'token-1');
    await strategy.createRecord('_acme-challenge.a.b-example.com', 'token-2');

    await strategy.removeRecord('_acme-challenge.a.b-example.com', 'token-2');

    expect(records).toEqual([
      expect.objectContaining({
        name: 'a-b-example-com.acme.example.net',
        content: 'token-1',
      }),
    ]);
  });

  it('matches a value Cloudflare returns in quotes', async () => {
    records.push(
      {
        id: 'q',
        name: 'example-com.acme.example.net',
        content: '"token-1"',
      },
      { id: 'o', name: 'example-com.acme.example.net', content: '"other"' },
    );

    await strategy.removeRecord('_acme-challenge.example.com', 'token-1');

    expect(records.map((r) => r.id)).toEqual(['o']);
  });
});
