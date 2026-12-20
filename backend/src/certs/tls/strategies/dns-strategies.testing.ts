import {
  ChangeResourceRecordSetsCommand,
  ListResourceRecordSetsCommand,
  type Change,
  type RRType,
  type ResourceRecordSet,
} from '@aws-sdk/client-route-53';
import type { ConfigService } from '@nestjs/config/dist/config.service';
import { Route53DnsStrategy } from './route53-dns.strategy';
import { CloudflareDnsStrategy } from './cloudflare-dns.strategy';

/** For tests: the auth zone the fakes and strategies use. */
export const AUTH_ZONE = 'acme.example.net';

export const testDnsConfig = {
  get: (key: string) =>
    ({
      KK_ACME_AUTH_ZONE_DOMAIN: AUTH_ZONE,
      KK_AWS_ROUTE53_HOSTED_ZONE_ID: 'Z1',
      KK_CLOUDFLARE_ZONE_ID: 'zone-1',
      KK_CLOUDFLARE_API_TOKEN: 'test',
    })[key],
} as unknown as ConfigService;

/**
 * For tests: Route53 in memory, with the rules the strategy relies on: a
 * batch is applied atomically, a DELETE must match the current set
 * exactly and a CREATE fails if the set exists. Lists page by MaxItems
 * like Route53 (IsTruncated, NextRecordName). Every call yields, so
 * concurrent callers interleave between their read and their change.
 */
export class FakeRoute53 {
  sets = new Map<string, ResourceRecordSet>();
  changeCalls = 0;
  listCalls = 0;
  /** Runs before each change batch is applied, to race another change. */
  beforeChange?: () => Promise<void>;

  send = async (command: unknown): Promise<unknown> => {
    await new Promise((res) => setImmediate(res));
    if (command instanceof ListResourceRecordSetsCommand) {
      this.listCalls++;
      const start = command.input.StartRecordName;
      const name = start ? start.toLowerCase().replace(/\.?$/, '.') : '';
      const max = Number(command.input.MaxItems ?? 100);
      // Like Route53: the sets at or after the start name, in order
      const after = [...this.sets.values()]
        .filter((s) => s.Name! >= name)
        .sort((a, b) => a.Name!.localeCompare(b.Name!));
      const page = after.slice(0, max);
      const next = after[max];
      return {
        ResourceRecordSets: page.map((s) => structuredClone(s)),
        IsTruncated: !!next,
        NextRecordName: next?.Name,
        NextRecordType: next?.Type,
      };
    }
    if (command instanceof ChangeResourceRecordSetsCommand) {
      if (this.beforeChange) {
        const run = this.beforeChange;
        this.beforeChange = undefined;
        await run();
      }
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
  };

  /** Adds a set directly, as if something else had written it. */
  put(name: string, values: string[], type: RRType = 'TXT') {
    const key = name.toLowerCase().replace(/\.?$/, '.');
    this.sets.set(key, {
      Name: key,
      Type: type,
      TTL: 60,
      ResourceRecords: values.map((v) => ({ Value: `"${v}"` })),
    });
  }

  values(name: string): string[] {
    return (this.sets.get(name)?.ResourceRecords ?? []).map((r) => r.Value!);
  }
}

/** For tests: a Route53DnsStrategy backed by a FakeRoute53. */
export function fakeRoute53Strategy(fake = new FakeRoute53()) {
  const strategy = new Route53DnsStrategy(testDnsConfig);
  (strategy as unknown as { client: FakeRoute53 }).client = fake;
  return { strategy, fake };
}

export interface FakeCloudflareRecord {
  id: string;
  name: string;
  content: string;
  type?: string;
  created_on?: string;
}

/**
 * For tests: Cloudflare DNS records in memory. `list` answers both ways
 * the SDK does: awaited, it is the first page (`result`); iterated with
 * `for await`, it yields every matching record, read when iteration
 * starts.
 */
export class FakeCloudflare {
  records: FakeCloudflareRecord[] = [];
  /** Clock for created_on. */
  now = new Date('2026-12-20T12:00:00Z');
  /** Records per page when awaited, like the API's default. */
  pageSize = 100;
  /** Delete calls so far. */
  deletes = 0;
  private nextId = 1;

  client = {
    dns: {
      records: {
        list: ({ name, type }: { name?: string; type?: string } = {}) => {
          const matching = () =>
            this.records.filter(
              (r) =>
                (name === undefined || r.name === name) &&
                (type === undefined || (r.type ?? 'TXT') === type),
            );
          return {
            result: matching().slice(0, this.pageSize),
            async *[Symbol.asyncIterator]() {
              yield* matching();
            },
          };
        },
        create: ({ name, content }: { name: string; content: string }) => {
          this.add(name, content);
        },
        delete: (id: string) => {
          this.deletes++;
          this.records = this.records.filter((r) => r.id !== id);
        },
      },
    },
  };

  /** Adds a record, created `ageMs` before `now`. */
  add(name: string, content: string, ageMs = 0, type = 'TXT') {
    this.records.push({
      id: String(this.nextId++),
      name,
      content,
      type,
      created_on: new Date(this.now.getTime() - ageMs).toISOString(),
    });
  }
}

/** For tests: a CloudflareDnsStrategy backed by a FakeCloudflare. */
export function fakeCloudflareStrategy(fake = new FakeCloudflare()) {
  const strategy = new CloudflareDnsStrategy(testDnsConfig);
  (strategy as unknown as { client: FakeCloudflare['client'] }).client =
    fake.client;
  return { strategy, fake };
}
