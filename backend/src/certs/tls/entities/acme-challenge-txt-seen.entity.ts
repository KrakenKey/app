import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

/**
 * When the challenge sweeper first saw a TXT value in the auth zone, for
 * DNS providers that keep no creation time (Route53). The sweeper only
 * removes a value an hour after it first saw it, so this is a lower bound
 * on the value's age. Rows for values no longer in the zone are deleted on
 * the next run (`lastSeenAt` older than that run).
 */
@Entity('acme_challenge_txt_seen')
export class AcmeChallengeTxtSeen {
  /** Lowercased, without a trailing dot. */
  @PrimaryColumn({ type: 'varchar' })
  recordName: string;

  @PrimaryColumn({ type: 'varchar' })
  value: string;

  @Column({ type: 'timestamp' })
  firstSeenAt: Date;

  @Index('IDX_acme_challenge_txt_seen_lastSeenAt')
  @Column({ type: 'timestamp' })
  lastSeenAt: Date;
}
