import { DnsProvider } from './dns-provider.interface';

export interface CertIssuerStrategy {
  /**
   * Issues a certificate for exactly `names`: the DNS names KrakenKey read
   * from the CSR and authorized. The issuer must refuse a CSR that names
   * anything else.
   */
  issue(
    csrPem: string,
    names: string[],
    dnsProvider: DnsProvider,
    options?: { replaces?: string | null },
  ): Promise<string>;
  revoke(certPem: string, reason?: number): Promise<void>;
}
