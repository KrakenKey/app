import { Injectable } from '@nestjs/common';
import {
  ChallengeTxtValue,
  DnsProvider,
} from '../interfaces/dns-provider.interface';
import { Cloudflare } from 'cloudflare';
import { ConfigService } from '@nestjs/config/dist/config.service';

/** Records per page when reading the whole zone. */
const LIST_PAGE_SIZE = 1000;

/** Cloudflare's code for "An identical record already exists." */
const IDENTICAL_RECORD_EXISTS = 81058;

@Injectable()
export class CloudflareDnsStrategy implements DnsProvider {
  private readonly client: Cloudflare;
  private readonly authZoneDomain: string;

  constructor(private readonly configService: ConfigService) {
    this.client = new Cloudflare({
      apiToken: this.configService.get('KK_CLOUDFLARE_API_TOKEN'),
    });
    this.authZoneDomain = this.configService.get<string>(
      'KK_ACME_AUTH_ZONE_DOMAIN',
    ) as string;
  }

  /**
   * Publishes the value. One that is already there counts as published: an
   * interrupted order leaves its values behind, and the CA can hand the
   * next attempt the same order, with the same values.
   */
  async createRecord(
    clientDomain: string,
    challengeToken: string,
  ): Promise<void> {
    const zoneId = this.configService.get<string>('KK_CLOUDFLARE_ZONE_ID');
    const hostname = clientDomain.replace(/^_acme-challenge\./, '');
    const recordName = `${hostname.replace(/\./g, '-')}.${this.authZoneDomain}`;

    try {
      await this.client.dns.records.create({
        zone_id: zoneId || '',
        type: 'TXT',
        name: recordName,
        content: challengeToken,
        ttl: 60, // ACME challenges should have low TTL for fast verification
      });
    } catch (err) {
      const { errors } = err as { errors?: { code?: number }[] };
      if (!errors?.some((e) => e.code === IDENTICAL_RECORD_EXISTS)) throw err;
    }
  }

  /**
   * Deletes only the TXT record holding this challenge's value. Several
   * challenges can share a record name: the apex and wildcard of one
   * domain, two orders for the same name, or two names that flatten to the
   * same label (`a-b.example.com` and `a.b-example.com`). Deleting every
   * TXT at the name would make the others fail.
   */
  async removeRecord(
    clientDomain: string,
    challengeToken: string,
  ): Promise<void> {
    const hostname = clientDomain.replace(/^_acme-challenge\./, '');
    const recordName = `${hostname.replace(/\./g, '-')}.${this.authZoneDomain}`;
    await this.removeChallengeValues(recordName, [challengeToken]);
  }

  /**
   * Every TXT record one label below the auth zone, with Cloudflare's
   * `created_on`. Reads the whole zone, page by page, since the list API
   * can't filter on a name suffix.
   */
  async listChallengeValues(): Promise<ChallengeTxtValue[]> {
    const zoneId = this.configService.get<string>('KK_CLOUDFLARE_ZONE_ID');
    const suffix = `.${this.authZoneDomain.toLowerCase()}`;
    const found: ChallengeTxtValue[] = [];

    for await (const record of this.client.dns.records.list({
      zone_id: zoneId || '',
      type: 'TXT',
      per_page: LIST_PAGE_SIZE,
    })) {
      const name = record.name.toLowerCase().replace(/\.$/, '');
      if (!name.endsWith(suffix)) continue;
      const label = name.slice(0, -suffix.length);
      if (!label || label.includes('.')) continue;
      const createdAt = new Date(record.created_on);
      found.push({
        recordName: name,
        value: unquoteTxt(record.content) ?? '',
        createdAt: Number.isNaN(createdAt.getTime()) ? null : createdAt,
      });
    }
    return found;
  }

  /**
   * Deletes the TXT records at `recordName` holding one of `values`. Reads
   * every page before deleting anything (a name can hold more records than
   * one page after leaks), so deletes don't shift the pages being read.
   */
  async removeChallengeValues(
    recordName: string,
    values: string[],
  ): Promise<void> {
    const zoneId = this.configService.get<string>('KK_CLOUDFLARE_ZONE_ID');
    const remove = new Set(values);

    const ids: string[] = [];
    for await (const record of this.client.dns.records.list({
      zone_id: zoneId || '',
      name: recordName as Cloudflare.DNS.Records.RecordListParams.Name,
      type: 'TXT',
    })) {
      const value = unquoteTxt(record.content);
      if (value !== undefined && remove.has(value)) ids.push(record.id);
    }

    for (const id of ids) {
      await this.client.dns.records.delete(id, { zone_id: zoneId || '' });
    }
  }

  // private async getZoneId(domain: string): Promise<string> {
  //   // We look for the "Root" zone. If domain is 'sub.example.com',
  //   // the zone is usually 'example.com'.
  //   const zones = await this.client.zones.list({
  //     name: domain.split('.').slice(-2).join('.'),
  //   });

  //   if (!zones.result.length) {
  //     throw new Error(`Cloudflare Zone for ${domain} not found.`);
  //   }

  //   return zones.result[0].id;
  // }
}

/** Cloudflare may return TXT content wrapped in double quotes. */
function unquoteTxt(content: string | undefined): string | undefined {
  if (
    content &&
    content.length >= 2 &&
    content.startsWith('"') &&
    content.endsWith('"')
  ) {
    return content.slice(1, -1);
  }
  return content;
}
