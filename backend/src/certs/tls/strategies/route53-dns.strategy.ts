import { Injectable } from '@nestjs/common';
import { DnsProvider } from '../interfaces/dns-provider.interface';
import { ConfigService } from '@nestjs/config/dist/config.service';
import {
  Route53Client,
  ChangeResourceRecordSetsCommand,
  ListResourceRecordSetsCommand,
  type Change,
  type ResourceRecordSet,
} from '@aws-sdk/client-route-53';

/** TTL of challenge records: low, for fast ACME verification. */
const CHALLENGE_TTL = 60;
/** Attempts at a change when another one changed the same record meanwhile. */
const MAX_ATTEMPTS = 5;

/**
 * AWS Route53 implementation of the DnsProvider interface.
 * Manages TXT records for ACME DNS-01 challenges.
 *
 * Route53 keeps every TXT value of a name in one record set, and several
 * challenges can share a name: the apex and wildcard of one domain, two
 * orders for the same name, or two names that flatten to the same label
 * (`a-b.example.com` and `a.b-example.com`). So a challenge adds its value
 * to the set and removes only its value, never replacing the set. Each
 * change deletes the exact set it read and creates the new one in a single
 * batch: Route53 applies a batch atomically and refuses a DELETE that does
 * not match, so a concurrent change makes the batch fail instead of being
 * lost, and it is retried from a fresh read.
 */
@Injectable()
export class Route53DnsStrategy implements DnsProvider {
  private readonly client: Route53Client;
  private readonly authZoneDomain: string;

  constructor(private readonly configService: ConfigService) {
    // Credentials are resolved via the default AWS credential chain:
    // env vars (AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY), IAM roles, instance profiles, etc.
    this.client = new Route53Client({
      region: this.configService.get<string>('AWS_REGION') || 'us-east-1',
    });
    this.authZoneDomain = this.configService.get<string>(
      'KK_ACME_AUTH_ZONE_DOMAIN',
    ) as string;
  }

  /** Adds the challenge value to the TXT record set, keeping other values. */
  async createRecord(
    clientDomain: string,
    challengeToken: string,
  ): Promise<void> {
    await this.update(this.recordName(clientDomain), (values) =>
      values.includes(challengeToken) ? null : [...values, challengeToken],
    );
  }

  /** Removes only the challenge value; other values at the name stay. */
  async removeRecord(
    clientDomain: string,
    challengeToken: string,
  ): Promise<void> {
    await this.update(this.recordName(clientDomain), (values) =>
      values.includes(challengeToken)
        ? values.filter((v) => v !== challengeToken)
        : null,
    );
  }

  /**
   * Applies `next` to the current values of the TXT set at `recordName`.
   * `next` returns the new values, or null for no change.
   */
  private async update(
    recordName: string,
    next: (values: string[]) => string[] | null,
  ): Promise<void> {
    const hostedZoneId = this.configService.get<string>(
      'KK_AWS_ROUTE53_HOSTED_ZONE_ID',
    );

    for (let attempt = 1; ; attempt++) {
      const current = await this.findTxtSet(hostedZoneId, recordName);
      const values = (current?.ResourceRecords ?? []).map((r) =>
        unquoteTxt(r.Value ?? ''),
      );
      const wanted = next(values);
      if (wanted === null) return;

      const changes: Change[] = [];
      if (current) {
        changes.push({ Action: 'DELETE', ResourceRecordSet: current });
      }
      if (wanted.length > 0) {
        changes.push({
          Action: 'CREATE',
          ResourceRecordSet: {
            Name: recordName,
            Type: 'TXT',
            TTL: CHALLENGE_TTL,
            // Route53 requires TXT values wrapped in double quotes
            ResourceRecords: wanted.map((v) => ({ Value: `"${v}"` })),
          },
        });
      }
      if (changes.length === 0) return;

      try {
        await this.client.send(
          new ChangeResourceRecordSetsCommand({
            HostedZoneId: hostedZoneId,
            ChangeBatch: { Changes: changes },
          }),
        );
        return;
      } catch (err) {
        // The set changed between the read and the batch, or an earlier
        // change is still in progress: read again and retry
        const name = (err as { name?: string }).name;
        const retryable =
          name === 'InvalidChangeBatch' || name === 'PriorRequestNotComplete';
        if (!retryable || attempt >= MAX_ATTEMPTS) throw err;
        await new Promise((res) => setTimeout(res, 200 * attempt));
      }
    }
  }

  /** The TXT record set at exactly `recordName`, if there is one. */
  private async findTxtSet(
    hostedZoneId: string | undefined,
    recordName: string,
  ): Promise<ResourceRecordSet | undefined> {
    const listResponse = await this.client.send(
      new ListResourceRecordSetsCommand({
        HostedZoneId: hostedZoneId,
        StartRecordName: recordName,
        StartRecordType: 'TXT',
        MaxItems: 1,
      }),
    );
    // Route53 returns names lowercased with a trailing dot ("example.com.")
    const wanted = recordName.toLowerCase().replace(/\.?$/, '.');
    return (listResponse.ResourceRecordSets || []).find(
      (r) => r.Type === 'TXT' && r.Name?.toLowerCase() === wanted,
    );
  }

  /** "_acme-challenge.sub.example.com" -> "sub-example-com.{authZoneDomain}" */
  private recordName(clientDomain: string): string {
    const hostname = clientDomain.replace(/^_acme-challenge\./, '');
    return `${hostname.replace(/\./g, '-')}.${this.authZoneDomain}`;
  }
}

function unquoteTxt(value: string): string {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"')
    ? value.slice(1, -1)
    : value;
}
