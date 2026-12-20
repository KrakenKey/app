export interface DnsProvider {
  /**
   * Adds a TXT value for an ACME challenge. Other values already published
   * under the same record name (another challenge for the same name, or
   * another order whose name maps to the same record) are kept.
   */
  createRecord(domain: string, challengeToken: string): Promise<void>;
  /** Removes only this TXT value; other values at the same name stay. */
  removeRecord(domain: string, challengeToken: string): Promise<void>;
}
