import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, Repository } from 'typeorm';
import { AcmeChallengeTxtSeen } from '../entities/acme-challenge-txt-seen.entity';

/** Values written per statement. */
const CHUNK = 1000;

/** Records a new value as first seen now, or marks a known one seen again. */
const TOUCH_SQL = `
  INSERT INTO "acme_challenge_txt_seen" ("recordName", "value", "firstSeenAt", "lastSeenAt")
  SELECT t."recordName", t."value", $3, $3
    FROM unnest($1::varchar[], $2::varchar[]) AS t("recordName", "value")
  ON CONFLICT ("recordName", "value")
    DO UPDATE SET "lastSeenAt" = EXCLUDED."lastSeenAt"
  RETURNING "recordName", "value", "firstSeenAt"
`;

export interface SeenValue {
  recordName: string;
  value: string;
}

/** Map key for a value at a record name. */
export function seenKey(v: SeenValue): string {
  return `${v.recordName}\n${v.value}`;
}

/**
 * When the challenge sweeper first saw each TXT value, for DNS providers
 * that keep no creation time. See AcmeChallengeTxtSeen.
 */
@Injectable()
export class ChallengeTxtSeenService {
  constructor(
    @InjectRepository(AcmeChallengeTxtSeen)
    private readonly repo: Repository<AcmeChallengeTxtSeen>,
  ) {}

  /**
   * Records that `values` are in the zone at `now`, and returns when each
   * was first seen (`now` for a value not seen before), keyed by seenKey.
   */
  async touch(values: SeenValue[], now: Date): Promise<Map<string, Date>> {
    const unique = [...new Map(values.map((v) => [seenKey(v), v])).values()];
    const firstSeen = new Map<string, Date>();
    for (let i = 0; i < unique.length; i += CHUNK) {
      const chunk = unique.slice(i, i + CHUNK);
      const rows = (await this.repo.query(TOUCH_SQL, [
        chunk.map((v) => v.recordName),
        chunk.map((v) => v.value),
        now,
      ])) as (SeenValue & { firstSeenAt: Date })[];
      for (const row of rows) firstSeen.set(seenKey(row), row.firstSeenAt);
    }
    return firstSeen;
  }

  /** Forgets values not seen at or after `since` (gone from the zone). */
  async forgetUnseenSince(since: Date): Promise<void> {
    await this.repo.delete({ lastSeenAt: LessThan(since) });
  }
}
