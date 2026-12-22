/** A challenge TXT value published in the auth zone. */
export interface ChallengeTxtValue {
  /**
   * The record it is published at, lowercased and without a trailing dot,
   * for example `sub-example-com.<auth zone>`.
   */
  recordName: string;
  /** The TXT value, without surrounding quotes. */
  value: string;
  /**
   * When it was published, if the provider records that (Cloudflare's
   * `created_on`); null if it doesn't (Route53).
   */
  createdAt: Date | null;
}

export interface DnsProvider {
  /**
   * Adds a TXT value for an ACME challenge. Other values already published
   * under the same record name (another challenge for the same name, or
   * another order whose name maps to the same record) are kept.
   */
  createRecord(domain: string, challengeToken: string): Promise<void>;
  /** Removes only this TXT value; other values at the same name stay. */
  removeRecord(domain: string, challengeToken: string): Promise<void>;
  /**
   * Every TXT value at a name exactly one label below the auth zone, which
   * is where createRecord publishes challenges. Used to find values an
   * order never cleaned up.
   */
  listChallengeValues(): Promise<ChallengeTxtValue[]>;
  /**
   * Removes these values from the TXT record at `recordName` (a name from
   * listChallengeValues); other values at the name stay.
   */
  removeChallengeValues(recordName: string, values: string[]): Promise<void>;
}
