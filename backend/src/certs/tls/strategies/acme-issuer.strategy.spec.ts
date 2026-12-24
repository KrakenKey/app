import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { AcmeIssuerStrategy } from './acme-issuer.strategy';
import * as acme from 'acme-client';
import { DnsProvider } from '../interfaces/dns-provider.interface';
import { MetricsService } from '../../../metrics/metrics.service';

// ── Mock acme-client ─────────────────────────────────────────────────────────
const mockClient = {
  createAccount: jest.fn().mockResolvedValue({}),
  createOrder: jest.fn(),
  getAuthorizations: jest.fn(),
  getChallengeKeyAuthorization: jest.fn(),
  completeChallenge: jest.fn(),
  waitForValidStatus: jest.fn(),
  finalizeOrder: jest.fn(),
  getOrder: jest.fn(),
  getCertificate: jest.fn(),
  revokeCertificate: jest.fn(),
};

jest.mock('acme-client', () => {
  const actual = jest.requireActual('acme-client');
  return {
    ...actual,
    Client: jest.fn().mockImplementation(() => mockClient),
  };
});

// Mock crypto.createPrivateKey used by normalizePrivateKeyPem
jest.mock('crypto', () => {
  const actual = jest.requireActual('crypto');
  return {
    ...actual,
    createPrivateKey: jest.fn().mockReturnValue({}),
  };
});

// Mock dns.promises.Resolver used by waitForDns and the delegation check
const mockResolveTxt = jest.fn();
const mockResolveCname = jest.fn();
jest.mock('dns', () => ({
  promises: {
    Resolver: jest.fn().mockImplementation(() => ({
      setServers: jest.fn(),
      resolveTxt: mockResolveTxt,
      resolveCname: mockResolveCname,
    })),
  },
}));

/**
 * The names the caller authorized: in these tests, whatever readCsrDomains
 * is mocked to read, so the names match unless a test says otherwise.
 */
function csrNames(): string[] {
  const d = acme.crypto.readCsrDomains('(mocked)');
  return [
    ...new Set([d.commonName, ...(d.altNames ?? [])].filter(Boolean)),
  ] as string[];
}

function dnsError(code: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(`query failed: ${code}`);
  err.code = code;
  return err;
}

/** Resolves _acme-challenge.<domain> to the record we publish in the auth zone. */
function correctlyDelegated(name: string): Promise<string[]> {
  const match = name.match(/^_acme-challenge\.(.+)$/);
  if (!match) return Promise.reject(dnsError('ENODATA'));
  return Promise.resolve([`${match[1].replace(/\./g, '-')}.auth.example.com`]);
}

// dns-01 keyAuthorization values are 43-char base64url SHA-256 digests
const KEY_AUTHZ = 'AAAAAAAAAAAAAAAAAAAAb2c3d4e5f6g7h8i9j0K-_23';

describe('AcmeIssuerStrategy', () => {
  let strategy: AcmeIssuerStrategy;
  let mockDnsProvider: jest.Mocked<DnsProvider>;
  let configMap: Record<string, string | undefined>;

  // Valid-looking PEM that passes the regex in normalizePrivateKeyPem
  const mockMetricsProvider = {
    provide: MetricsService,
    useValue: {
      acmeChallengeDuration: { startTimer: jest.fn(() => jest.fn()) },
    },
  };

  const FAKE_ACCOUNT_KEY =
    '-----BEGIN EC PRIVATE KEY-----\nMHQCAQEEIBkg4LVWM9nuwNSk3yByxZpYRTBnVJk20LsMetVHLSJoB0IDBAMl\n-----END EC PRIVATE KEY-----';

  const FAKE_CSR_PEM =
    '-----BEGIN CERTIFICATE REQUEST-----\ntest\n-----END CERTIFICATE REQUEST-----';

  const FAKE_CERT_PEM =
    '-----BEGIN CERTIFICATE-----\ncert-data\n-----END CERTIFICATE-----';

  beforeEach(async () => {
    jest.clearAllMocks();
    mockResolveCname.mockImplementation(correctlyDelegated);

    // Suppress setTimeout delays in waitForDns
    jest.useFakeTimers();

    configMap = {
      KK_ACME_ACCOUNT_KEY: FAKE_ACCOUNT_KEY,
      KK_ACME_AUTH_ZONE_DOMAIN: 'auth.example.com',
      KK_ACME_DNS_RESOLVERS: '1.1.1.1,8.8.8.8',
      KK_ACME_CONTACT_EMAIL: 'test@example.com',
      KK_ACME_STAGING: 'true',
      KK_ACME_DIRECTORY_URL: undefined,
    };

    mockDnsProvider = {
      createRecord: jest.fn().mockResolvedValue(undefined),
      removeRecord: jest.fn().mockResolvedValue(undefined),
      listChallengeValues: jest.fn().mockResolvedValue([]),
      removeChallengeValues: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AcmeIssuerStrategy,
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => configMap[key]),
          },
        },
        mockMetricsProvider,
      ],
    }).compile();

    strategy = module.get<AcmeIssuerStrategy>(AcmeIssuerStrategy);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('should be defined', () => {
    expect(strategy).toBeDefined();
  });

  // ─── Constructor ──────────────────────────────────────────────────────────
  describe('constructor', () => {
    it('uses default DNS resolvers when KK_ACME_DNS_RESOLVERS is not set', async () => {
      configMap.KK_ACME_DNS_RESOLVERS = undefined;

      const module = await Test.createTestingModule({
        providers: [
          AcmeIssuerStrategy,
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn((key: string) => configMap[key]),
            },
          },
          mockMetricsProvider,
        ],
      }).compile();

      const s = module.get<AcmeIssuerStrategy>(AcmeIssuerStrategy);
      expect(s).toBeDefined();
      // The default resolvers are Cloudflare: 172.64.35.65, 108.162.195.65
    });
  });

  // ─── revoke ───────────────────────────────────────────────────────────────
  describe('revoke', () => {
    it('revokes a certificate with reason code', async () => {
      mockClient.revokeCertificate.mockResolvedValue(undefined);

      await strategy.revoke(FAKE_CERT_PEM, 4);

      expect(mockClient.createAccount).toHaveBeenCalledWith({
        termsOfServiceAgreed: true,
        contact: ['mailto:test@example.com'],
      });
      expect(mockClient.revokeCertificate).toHaveBeenCalledWith(FAKE_CERT_PEM, {
        reason: 4,
      });
    });

    it('defaults reason to 0 when not provided', async () => {
      mockClient.revokeCertificate.mockResolvedValue(undefined);

      await strategy.revoke(FAKE_CERT_PEM);

      expect(mockClient.revokeCertificate).toHaveBeenCalledWith(FAKE_CERT_PEM, {
        reason: 0,
      });
    });

    it('propagates ACME revocation errors', async () => {
      mockClient.revokeCertificate.mockRejectedValue(
        new Error('ACME revocation failed'),
      );

      await expect(strategy.revoke(FAKE_CERT_PEM, 0)).rejects.toThrow(
        'ACME revocation failed',
      );
    });

    it('throws when account key is missing', async () => {
      configMap.KK_ACME_ACCOUNT_KEY = undefined;

      const module = await Test.createTestingModule({
        providers: [
          AcmeIssuerStrategy,
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn((key: string) => configMap[key]),
            },
          },
          mockMetricsProvider,
        ],
      }).compile();

      const s = module.get<AcmeIssuerStrategy>(AcmeIssuerStrategy);
      await expect(s.revoke(FAKE_CERT_PEM)).rejects.toThrow(
        'Missing KK_ACME_ACCOUNT_KEY',
      );
    });

    it('throws when contact email is missing', async () => {
      configMap.KK_ACME_CONTACT_EMAIL = '  ';

      const module = await Test.createTestingModule({
        providers: [
          AcmeIssuerStrategy,
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn((key: string) => configMap[key]),
            },
          },
          mockMetricsProvider,
        ],
      }).compile();

      const s = module.get<AcmeIssuerStrategy>(AcmeIssuerStrategy);
      await expect(s.revoke(FAKE_CERT_PEM)).rejects.toThrow(
        'Missing KK_ACME_CONTACT_EMAIL',
      );
      expect(mockClient.createAccount).not.toHaveBeenCalled();
    });
  });

  // ─── issue ────────────────────────────────────────────────────────────────
  describe('issue', () => {
    const mockOrder = { url: 'https://acme/order/1', identifiers: [] };
    const mockAuthz = {
      identifier: { value: 'example.com' },
      challenges: [
        { type: 'dns-01', url: 'https://acme/chall/1', token: 'tok' },
      ],
    };

    beforeEach(() => {
      // Setup the happy-path mocks
      jest
        .spyOn(acme.crypto, 'readCsrDomains')
        .mockReturnValue({ commonName: 'example.com', altNames: [] });
      mockClient.createOrder.mockResolvedValue(mockOrder);
      mockClient.getAuthorizations.mockResolvedValue([mockAuthz]);
      mockClient.getChallengeKeyAuthorization.mockResolvedValue(KEY_AUTHZ);
      mockClient.completeChallenge.mockResolvedValue({});
      mockClient.waitForValidStatus.mockResolvedValue({});
      mockClient.finalizeOrder.mockResolvedValue({});
      mockClient.getOrder.mockResolvedValue({
        ...mockOrder,
        certificate: 'https://acme/cert/1',
      });
      mockClient.getCertificate.mockResolvedValue(FAKE_CERT_PEM);

      // DNS resolves immediately
      mockResolveTxt.mockResolvedValue([[KEY_AUTHZ]]);
    });

    it('issues a certificate through the full ACME flow', async () => {
      const promise = strategy.issue(FAKE_CSR_PEM, csrNames(), mockDnsProvider);
      // advanceTimersByTimeAsync flushes microtasks between timer advances
      await jest.advanceTimersByTimeAsync(30000);
      const cert = await promise;

      expect(cert).toBe(FAKE_CERT_PEM);
      expect(mockClient.createOrder).toHaveBeenCalledWith({
        identifiers: [{ type: 'dns', value: 'example.com' }],
      });
      expect(mockDnsProvider.createRecord).toHaveBeenCalledWith(
        '_acme-challenge.example.com',
        KEY_AUTHZ,
      );
      expect(mockClient.completeChallenge).toHaveBeenCalledWith(
        mockAuthz.challenges[0],
      );
      expect(mockClient.finalizeOrder).toHaveBeenCalledWith(
        mockOrder,
        FAKE_CSR_PEM,
      );
      expect(mockClient.getCertificate).toHaveBeenCalled();
    });

    it('sends replaces on a renewal order (RFC 9773)', async () => {
      const promise = strategy.issue(
        FAKE_CSR_PEM,
        csrNames(),
        mockDnsProvider,
        {
          replaces: 'aYhba4dGQEHhs3uEe6CuLN4ByNQ.AIdlQyE',
        },
      );
      await jest.advanceTimersByTimeAsync(30000);
      await promise;

      expect(mockClient.createOrder).toHaveBeenCalledTimes(1);
      expect(mockClient.createOrder).toHaveBeenCalledWith({
        identifiers: [{ type: 'dns', value: 'example.com' }],
        replaces: 'aYhba4dGQEHhs3uEe6CuLN4ByNQ.AIdlQyE',
      });
    });

    it('orders without replaces when the CA refuses it', async () => {
      mockClient.createOrder
        .mockRejectedValueOnce(new Error('alreadyReplaced'))
        .mockResolvedValueOnce(mockOrder);
      const promise = strategy.issue(
        FAKE_CSR_PEM,
        csrNames(),
        mockDnsProvider,
        {
          replaces: 'aYhba4dGQEHhs3uEe6CuLN4ByNQ.AIdlQyE',
        },
      );
      await jest.advanceTimersByTimeAsync(30000);
      await expect(promise).resolves.toBe(FAKE_CERT_PEM);

      expect(mockClient.createOrder).toHaveBeenCalledTimes(2);
      expect(mockClient.createOrder).toHaveBeenLastCalledWith({
        identifiers: [{ type: 'dns', value: 'example.com' }],
      });
    });

    it('cleans up DNS records after successful issuance', async () => {
      const promise = strategy.issue(FAKE_CSR_PEM, csrNames(), mockDnsProvider);
      await jest.advanceTimersByTimeAsync(30000);
      await promise;

      expect(mockDnsProvider.removeRecord).toHaveBeenCalledWith(
        '_acme-challenge.example.com',
        KEY_AUTHZ,
      );
    });

    it('cleans up DNS records even when issuance fails', async () => {
      mockClient.finalizeOrder.mockRejectedValueOnce(
        new Error('Finalization failed'),
      );

      // Catch immediately to prevent unhandled rejection warning during timer flush
      const promise = strategy
        .issue(FAKE_CSR_PEM, csrNames(), mockDnsProvider)
        .catch((e) => e);
      await jest.advanceTimersByTimeAsync(30000);
      const result = await promise;

      expect(result).toBeInstanceOf(Error);
      expect(result.message).toBe('Finalization failed');
      expect(mockDnsProvider.removeRecord).toHaveBeenCalledWith(
        '_acme-challenge.example.com',
        KEY_AUTHZ,
      );
    });

    it('refuses to publish a malformed keyAuthorization to DNS', async () => {
      mockClient.getChallengeKeyAuthorization.mockResolvedValue(
        'not-a-digest; DROP TXT',
      );

      await expect(
        strategy.issue(FAKE_CSR_PEM, csrNames(), mockDnsProvider),
      ).rejects.toThrow(/Unexpected ACME keyAuthorization format/);
      expect(mockDnsProvider.createRecord).not.toHaveBeenCalled();
    });

    it('throws when no DNS-01 challenge is found', async () => {
      mockClient.getAuthorizations.mockResolvedValue([
        {
          identifier: { value: 'example.com' },
          challenges: [{ type: 'http-01' }],
        },
      ]);

      await expect(
        strategy.issue(FAKE_CSR_PEM, csrNames(), mockDnsProvider),
      ).rejects.toThrow('No DNS-01 challenge for example.com');
    });

    it('throws when finalized order has no certificate URL', async () => {
      mockClient.getOrder.mockResolvedValueOnce({
        ...mockOrder,
        certificate: undefined,
      });

      const promise = strategy
        .issue(FAKE_CSR_PEM, csrNames(), mockDnsProvider)
        .catch((e) => e);
      await jest.advanceTimersByTimeAsync(30000);
      const result = await promise;

      expect(result).toBeInstanceOf(Error);
      expect(result.message).toBe(
        'Order finalized but no certificate was returned',
      );
    });

    it('orders only the authorized names and refuses a CSR that names others', async () => {
      // acme-client reads the last CN (victim); the caller authorized the first
      jest.spyOn(acme.crypto, 'readCsrDomains').mockReturnValue({
        commonName: 'victim.example',
        altNames: ['attacker.example'],
      });

      await expect(
        strategy.issue(FAKE_CSR_PEM, ['attacker.example'], mockDnsProvider),
      ).rejects.toThrow(/CSR names do not match the authorized names/);

      expect(mockClient.createOrder).not.toHaveBeenCalled();
      expect(mockDnsProvider.createRecord).not.toHaveBeenCalled();
    });

    it('handles multiple domains with deduplication', async () => {
      jest.spyOn(acme.crypto, 'readCsrDomains').mockReturnValue({
        commonName: 'example.com',
        altNames: ['example.com', 'www.example.com'],
      });

      const authzWww = {
        identifier: { value: 'www.example.com' },
        challenges: [
          { type: 'dns-01', url: 'https://acme/chall/2', token: 'tok2' },
        ],
      };
      mockClient.getAuthorizations.mockResolvedValue([mockAuthz, authzWww]);

      const promise = strategy.issue(FAKE_CSR_PEM, csrNames(), mockDnsProvider);
      await jest.advanceTimersByTimeAsync(60000);
      await promise;

      // Should deduplicate: example.com appears once in identifiers
      expect(mockClient.createOrder).toHaveBeenCalledWith({
        identifiers: [
          { type: 'dns', value: 'example.com' },
          { type: 'dns', value: 'www.example.com' },
        ],
      });
      expect(mockDnsProvider.createRecord).toHaveBeenCalledTimes(2);
    });

    describe('with several names', () => {
      const NAMES = Array.from({ length: 30 }, (_, i) => `h${i}.example.com`);
      const valueFor = (i: number) => `v${String(i).padStart(42, '0')}`;
      const authzs = () =>
        NAMES.map((value, i) => ({
          identifier: { value },
          status: 'pending',
          challenges: [{ type: 'dns-01', url: `https://acme/chall/${i}`, i }],
        }));
      let published: Set<string>;
      const events: string[] = [];

      beforeEach(() => {
        events.length = 0;
        published = new Set();
        jest
          .spyOn(acme.crypto, 'readCsrDomains')
          .mockReturnValue({ commonName: NAMES[0], altNames: NAMES });
        mockClient.getAuthorizations.mockResolvedValue(authzs());
        mockClient.getChallengeKeyAuthorization.mockImplementation(
          (c: { i: number }) => Promise.resolve(valueFor(c.i)),
        );
        mockDnsProvider.createRecord.mockImplementation((_, value) => {
          events.push('publish');
          published.add(value);
          return Promise.resolve();
        });
        mockClient.completeChallenge.mockImplementation(() => {
          events.push('complete');
          return Promise.resolve({});
        });
        mockResolveTxt.mockImplementation(() =>
          Promise.resolve([[...published]]),
        );
      });

      it('publishes every value first and waits once for all of them', async () => {
        const promise = strategy.issue(FAKE_CSR_PEM, NAMES, mockDnsProvider);
        // One cooldown, not one per name
        await jest.advanceTimersByTimeAsync(30_000);
        await expect(promise).resolves.toBe(FAKE_CERT_PEM);

        expect(events).toEqual([
          ...NAMES.map(() => 'publish'),
          ...NAMES.map(() => 'complete'),
        ]);
        expect(mockDnsProvider.removeRecord).toHaveBeenCalledTimes(30);
      });

      it('looks up again only the values that are still missing', async () => {
        let late = false;
        mockResolveTxt.mockImplementation((target: string) =>
          target.startsWith('h7-') && !late
            ? Promise.reject(dnsError('ENOTFOUND'))
            : Promise.resolve([[...published]]),
        );
        const promise = strategy.issue(FAKE_CSR_PEM, NAMES, mockDnsProvider);
        await jest.advanceTimersByTimeAsync(5_000);
        expect(mockClient.completeChallenge).not.toHaveBeenCalled();
        late = true;
        await jest.advanceTimersByTimeAsync(35_000);
        await promise;

        expect(mockResolveTxt).toHaveBeenCalledTimes(NAMES.length + 1);
      });

      it('names the records that never appeared, and completes nothing', async () => {
        mockResolveTxt.mockResolvedValue([['something-else']]);
        const promise = strategy
          .issue(FAKE_CSR_PEM, NAMES, mockDnsProvider)
          .catch((e) => e);
        await jest.advanceTimersByTimeAsync(150_000);
        const err = await promise;

        expect(err.message).toBe(
          'DNS propagation failed for h0-example-com.auth.example.com, h1-example-com.auth.example.com, h2-example-com.auth.example.com, h3-example-com.auth.example.com, h4-example-com.auth.example.com and 25 more',
        );
        expect(mockClient.completeChallenge).not.toHaveBeenCalled();
        expect(mockDnsProvider.removeRecord).toHaveBeenCalledTimes(30);
      });

      it('removes what it published when publishing fails part way', async () => {
        mockDnsProvider.createRecord.mockImplementation((name) =>
          name.includes('h2.')
            ? Promise.reject(new Error('timeout'))
            : Promise.resolve(),
        );
        await expect(
          strategy.issue(FAKE_CSR_PEM, NAMES, mockDnsProvider),
        ).rejects.toThrow('timeout');

        // Including the one that failed: it may have been created anyway
        expect(
          mockDnsProvider.removeRecord.mock.calls.map(([name]) => name),
        ).toEqual(NAMES.slice(0, 3).map((name) => `_acme-challenge.${name}`));
      });

      it('skips names the CA has already validated', async () => {
        mockClient.getAuthorizations.mockResolvedValue(
          authzs().map((a) => ({ ...a, status: 'valid' })),
        );
        await expect(
          strategy.issue(FAKE_CSR_PEM, NAMES, mockDnsProvider),
        ).resolves.toBe(FAKE_CERT_PEM);
        expect(mockDnsProvider.createRecord).not.toHaveBeenCalled();
        expect(mockClient.finalizeOrder).toHaveBeenCalled();
      });

      it('publishes both values of a domain and its wildcard, which share a record', async () => {
        const names = ['example.com', '*.example.com'];
        jest
          .spyOn(acme.crypto, 'readCsrDomains')
          .mockReturnValue({ commonName: names[0], altNames: names });
        // The CA names the base domain in a wildcard's authorization
        mockClient.getAuthorizations.mockResolvedValue(
          authzs()
            .slice(0, 2)
            .map((a) => ({ ...a, identifier: { value: 'example.com' } })),
        );
        const promise = strategy.issue(FAKE_CSR_PEM, names, mockDnsProvider);
        await jest.advanceTimersByTimeAsync(30_000);
        await promise;

        const calls = [0, 1].map((i) => [
          '_acme-challenge.example.com',
          valueFor(i),
        ]);
        expect(mockDnsProvider.createRecord.mock.calls).toEqual(calls);
        expect(mockDnsProvider.removeRecord.mock.calls).toEqual(calls);
      });
    });

    it('tolerates DNS cleanup failures', async () => {
      mockDnsProvider.removeRecord.mockRejectedValue(
        new Error('Cleanup failed'),
      );

      const promise = strategy.issue(FAKE_CSR_PEM, csrNames(), mockDnsProvider);
      await jest.advanceTimersByTimeAsync(30000);

      // Should not throw despite cleanup failure
      const cert = await promise;
      expect(cert).toBe(FAKE_CERT_PEM);
    });
  });

  // ─── createClient (via revoke/issue) ──────────────────────────────────────
  describe('challenge delegation check', () => {
    beforeEach(() => {
      jest
        .spyOn(acme.crypto, 'readCsrDomains')
        .mockReturnValue({ commonName: '*.example.com', altNames: [] });
    });

    it('checks the base domain of a wildcard once', async () => {
      jest.spyOn(acme.crypto, 'readCsrDomains').mockReturnValue({
        commonName: '*.example.com',
        altNames: ['example.com'],
      });
      mockClient.createOrder.mockRejectedValue(new Error('stop after check'));

      await expect(
        strategy.issue(FAKE_CSR_PEM, csrNames(), mockDnsProvider),
      ).rejects.toThrow('stop after check');

      expect(mockResolveCname).toHaveBeenCalledTimes(1);
      expect(mockResolveCname).toHaveBeenCalledWith(
        '_acme-challenge.example.com',
      );
    });

    it('fails before creating an order when the CNAME points elsewhere', async () => {
      mockResolveCname.mockImplementation((name: string) =>
        name === '_acme-challenge.example.com'
          ? Promise.resolve(['example-com.acme.dev.example.net.'])
          : Promise.reject(dnsError('ENOTFOUND')),
      );

      await expect(
        strategy.issue(FAKE_CSR_PEM, csrNames(), mockDnsProvider),
      ).rejects.toThrow(
        'ACME challenge delegation mismatch: _acme-challenge.example.com points to example-com.acme.dev.example.net, expected example-com.auth.example.com.',
      );
      expect(mockClient.createAccount).not.toHaveBeenCalled();
      expect(mockClient.createOrder).not.toHaveBeenCalled();
      expect(mockDnsProvider.createRecord).not.toHaveBeenCalled();
    });

    it('fails with setup instructions when no CNAME exists', async () => {
      mockResolveCname.mockRejectedValue(dnsError('ENOTFOUND'));

      await expect(
        strategy.issue(FAKE_CSR_PEM, csrNames(), mockDnsProvider),
      ).rejects.toThrow(
        'ACME challenge delegation missing: no CNAME found at _acme-challenge.example.com. Create a CNAME record from _acme-challenge.example.com to example-com.auth.example.com',
      );
      expect(mockClient.createOrder).not.toHaveBeenCalled();
    });

    it('treats a name with other record types but no CNAME as missing', async () => {
      mockResolveCname.mockRejectedValue(dnsError('ENODATA'));

      await expect(
        strategy.issue(FAKE_CSR_PEM, csrNames(), mockDnsProvider),
      ).rejects.toThrow(/ACME challenge delegation missing/);
    });

    it('accepts a CNAME chain that reaches the expected record', async () => {
      mockResolveCname.mockImplementation((name: string) => {
        if (name === '_acme-challenge.example.com') {
          return Promise.resolve(['acme-alias.example.org']);
        }
        if (name === 'acme-alias.example.org') {
          return Promise.resolve(['EXAMPLE-COM.AUTH.EXAMPLE.COM.']);
        }
        return Promise.reject(dnsError('ENODATA'));
      });
      mockClient.createOrder.mockRejectedValue(new Error('stop after check'));

      await expect(
        strategy.issue(FAKE_CSR_PEM, csrNames(), mockDnsProvider),
      ).rejects.toThrow('stop after check');
    });

    it('proceeds with issuance when the resolver itself fails', async () => {
      mockResolveCname.mockRejectedValue(dnsError('ETIMEOUT'));
      mockClient.createOrder.mockRejectedValue(new Error('stop after check'));

      await expect(
        strategy.issue(FAKE_CSR_PEM, csrNames(), mockDnsProvider),
      ).rejects.toThrow('stop after check');
      expect(mockClient.createOrder).toHaveBeenCalled();
    });
  });

  describe('createClient', () => {
    it('uses staging directory when KK_ACME_STAGING=true', async () => {
      configMap.KK_ACME_DIRECTORY_URL = undefined;
      configMap.KK_ACME_STAGING = 'true';
      mockClient.revokeCertificate.mockResolvedValue(undefined);

      await strategy.revoke(FAKE_CERT_PEM);

      expect(acme.Client).toHaveBeenCalledWith(
        expect.objectContaining({
          directoryUrl: acme.directory.letsencrypt.staging,
        }),
      );
    });

    it('uses production directory by default', async () => {
      configMap.KK_ACME_DIRECTORY_URL = undefined;
      configMap.KK_ACME_STAGING = undefined;

      const module = await Test.createTestingModule({
        providers: [
          AcmeIssuerStrategy,
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn((key: string) => configMap[key]),
            },
          },
          mockMetricsProvider,
        ],
      }).compile();

      const s = module.get<AcmeIssuerStrategy>(AcmeIssuerStrategy);
      mockClient.revokeCertificate.mockResolvedValue(undefined);

      await s.revoke(FAKE_CERT_PEM);

      expect(acme.Client).toHaveBeenCalledWith(
        expect.objectContaining({
          directoryUrl: acme.directory.letsencrypt.production,
        }),
      );
    });

    it('uses custom directory URL when KK_ACME_DIRECTORY_URL is set', async () => {
      configMap.KK_ACME_DIRECTORY_URL = 'https://custom.acme/directory';
      mockClient.revokeCertificate.mockResolvedValue(undefined);

      const module = await Test.createTestingModule({
        providers: [
          AcmeIssuerStrategy,
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn((key: string) => configMap[key]),
            },
          },
          mockMetricsProvider,
        ],
      }).compile();

      const s = module.get<AcmeIssuerStrategy>(AcmeIssuerStrategy);
      await s.revoke(FAKE_CERT_PEM);

      expect(acme.Client).toHaveBeenCalledWith(
        expect.objectContaining({
          directoryUrl: 'https://custom.acme/directory',
        }),
      );
    });
  });

  // ─── normalizePrivateKeyPem (via createClient) ────────────────────────────
  describe('normalizePrivateKeyPem', () => {
    it('handles PEM with literal \\n escape sequences', async () => {
      configMap.KK_ACME_ACCOUNT_KEY =
        '-----BEGIN EC PRIVATE KEY-----\\nMHQCAQEE\\n-----END EC PRIVATE KEY-----';
      mockClient.revokeCertificate.mockResolvedValue(undefined);

      const module = await Test.createTestingModule({
        providers: [
          AcmeIssuerStrategy,
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn((key: string) => configMap[key]),
            },
          },
          mockMetricsProvider,
        ],
      }).compile();

      const s = module.get<AcmeIssuerStrategy>(AcmeIssuerStrategy);
      // Should not throw — normalization handles escaped newlines
      await s.revoke(FAKE_CERT_PEM);
    });

    it('handles PEM wrapped in single quotes', async () => {
      configMap.KK_ACME_ACCOUNT_KEY = `'${FAKE_ACCOUNT_KEY}'`;
      mockClient.revokeCertificate.mockResolvedValue(undefined);

      const module = await Test.createTestingModule({
        providers: [
          AcmeIssuerStrategy,
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn((key: string) => configMap[key]),
            },
          },
          mockMetricsProvider,
        ],
      }).compile();

      const s = module.get<AcmeIssuerStrategy>(AcmeIssuerStrategy);
      await s.revoke(FAKE_CERT_PEM);
    });

    it('handles PEM wrapped in double quotes', async () => {
      configMap.KK_ACME_ACCOUNT_KEY = `"${FAKE_ACCOUNT_KEY}"`;
      mockClient.revokeCertificate.mockResolvedValue(undefined);

      const module = await Test.createTestingModule({
        providers: [
          AcmeIssuerStrategy,
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn((key: string) => configMap[key]),
            },
          },
          mockMetricsProvider,
        ],
      }).compile();

      const s = module.get<AcmeIssuerStrategy>(AcmeIssuerStrategy);
      await s.revoke(FAKE_CERT_PEM);
    });

    it('throws for invalid PEM format', async () => {
      configMap.KK_ACME_ACCOUNT_KEY = 'not-a-pem-string';

      const module = await Test.createTestingModule({
        providers: [
          AcmeIssuerStrategy,
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn((key: string) => configMap[key]),
            },
          },
          mockMetricsProvider,
        ],
      }).compile();

      const s = module.get<AcmeIssuerStrategy>(AcmeIssuerStrategy);
      await expect(s.revoke(FAKE_CERT_PEM)).rejects.toThrow('not valid PEM');
    });

    it('throws when OpenSSL cannot parse the normalized key', async () => {
      const { createPrivateKey } = jest.requireMock('crypto');
      createPrivateKey.mockImplementation(() => {
        throw new Error('unsupported key type');
      });

      const module = await Test.createTestingModule({
        providers: [
          AcmeIssuerStrategy,
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn((key: string) => configMap[key]),
            },
          },
          mockMetricsProvider,
        ],
      }).compile();

      const s = module.get<AcmeIssuerStrategy>(AcmeIssuerStrategy);
      await expect(s.revoke(FAKE_CERT_PEM)).rejects.toThrow(
        'failed OpenSSL parsing',
      );

      // Restore for other tests
      createPrivateKey.mockReturnValue({});
    });
  });
});
