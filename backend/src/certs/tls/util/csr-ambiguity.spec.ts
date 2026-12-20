import { BadRequestException } from '@nestjs/common';
import { CsrUtilService } from './csr-util.service';
import { assertCsrNamesMatch } from '../strategies/acme-issuer.strategy';

/*
 * Real CSRs, parsed by the real @peculiar/x509 and acme-client (the main
 * CsrUtilService and AcmeIssuerStrategy specs mock both). These pin the
 * fix for CSRs whose names different parsers read differently: KrakenKey
 * authorized the first CN while acme-client and Let's Encrypt (Go
 * crypto/x509) use the last, so a CSR with "CN=attacker, CN=victim" was
 * authorized for attacker.example and ordered for victim.example.
 */

// CN=attacker.example, CN=victim.example; SAN DNS:attacker.example
const MULTI_CN =
  '-----BEGIN CERTIFICATE REQUEST-----\n' +
  'MIIBHDCBxAIBADA0MRkwFwYDVQQDDBBhdHRhY2tlci5leGFtcGxlMRcwFQYDVQQD\n' +
  'DA52aWN0aW0uZXhhbXBsZTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABJ3JIcVR\n' +
  'W+ronaKMCAR9B/aKtrRp5N1zCvMk59XBQcGZf1t75ZGs0YIPPj1EO6Iu7H1CrB6S\n' +
  'WDPiMSg3s9lOYRKgLjAsBgkqhkiG9w0BCQ4xHzAdMBsGA1UdEQQUMBKCEGF0dGFj\n' +
  'a2VyLmV4YW1wbGUwCgYIKoZIzj0EAwIDRwAwRAIgNhxCo7tXOedTOGhqvTwZhdBl\n' +
  'hn/o4PDu44F7N0RXz+UCID/hu2nlhrSOf2Zx2Rq+MiIkOPW2Se4Zndxsefj0wRN4\n' +
  '-----END CERTIFICATE REQUEST-----';

// CN=attacker.example; SAN DNS:attacker.example, DNS:www.attacker.example
const NORMAL =
  '-----BEGIN CERTIFICATE REQUEST-----\n' +
  'MIIBGTCBwQIBADAbMRkwFwYDVQQDDBBhdHRhY2tlci5leGFtcGxlMFkwEwYHKoZI\n' +
  'zj0CAQYIKoZIzj0DAQcDQgAEinYlVD5r5o4z4wjZVtygw1TkVooJi6qrUYntsjd/\n' +
  'k0g/F5dkvL5RejaHqLZ52bQUff+izy1Nr2M5s3yS1Y+qcqBEMEIGCSqGSIb3DQEJ\n' +
  'DjE1MDMwMQYDVR0RBCowKIIQYXR0YWNrZXIuZXhhbXBsZYIUd3d3LmF0dGFja2Vy\n' +
  'LmV4YW1wbGUwCgYIKoZIzj0EAwIDRwAwRAIgb8x2UHPbdMFZJLGnceYj4IoKgwIB\n' +
  '4SX4PzFchqf4nX8CIH57wZbE+ahCGZVZnYLemA8Zxv6+UWXs3ZxL5xh4QiKp\n' +
  '-----END CERTIFICATE REQUEST-----';

// CN=attacker.example; SAN DNS:attacker.example, IP:10.0.0.1
const IP_SAN =
  '-----BEGIN CERTIFICATE REQUEST-----\n' +
  'MIIBCTCBsQIBADAbMRkwFwYDVQQDDBBhdHRhY2tlci5leGFtcGxlMFkwEwYHKoZI\n' +
  'zj0CAQYIKoZIzj0DAQcDQgAEUV1lRxH62RlU1XrACQXu+geVfrdS8alBm8mOEPtm\n' +
  '19Uk+OWp7CIO47zI2PowUtFEs2dt6C0R00p2GyKodfp1LKA0MDIGCSqGSIb3DQEJ\n' +
  'DjElMCMwIQYDVR0RBBowGIIQYXR0YWNrZXIuZXhhbXBsZYcECgAAATAKBggqhkjO\n' +
  'PQQDAgNHADBEAiB6L0qnfutSo3YkEPLx0EgI6nx6SyIX+SCOMAalTwBGvgIgMDGh\n' +
  'qLNXyH0xWUJ/0rMot+c57uYB9nB6Gro2fOqLWt8=\n' +
  '-----END CERTIFICATE REQUEST-----';

// CN=attacker.example; SAN DNS:attacker.example, email:x@victim.example
const EMAIL_SAN =
  '-----BEGIN CERTIFICATE REQUEST-----\n' +
  'MIIBFjCBvQIBADAbMRkwFwYDVQQDDBBhdHRhY2tlci5leGFtcGxlMFkwEwYHKoZI\n' +
  'zj0CAQYIKoZIzj0DAQcDQgAEMA5lhNIUE0zs++ul4D9S7/0G5XdbtiN49XJ8VfHp\n' +
  'DQYhY18bNGNE4DmfqkNsYT4AEH1pDVMY0uTziXc1spj7D6BAMD4GCSqGSIb3DQEJ\n' +
  'DjExMC8wLQYDVR0RBCYwJIIQYXR0YWNrZXIuZXhhbXBsZYEQeEB2aWN0aW0uZXhh\n' +
  'bXBsZTAKBggqhkjOPQQDAgNIADBFAiEAyZkxzFAQ4rsdJviN2FsgzgTbBqRbMG9i\n' +
  'ZfxS3oOW5uwCIEjF7RffoeZfd2VUTuuke4cTZvKThOSGgPS42CRhDJ93\n' +
  '-----END CERTIFICATE REQUEST-----';

// CN=a.example; two subjectAltName extensions: DNS:a.example, DNS:victim.example
const DUP_SAN =
  '-----BEGIN CERTIFICATE REQUEST-----\n' +
  'MIIBETCBuAIBADAUMRIwEAYDVQQDEwlhLmV4YW1wbGUwWTATBgcqhkjOPQIBBggq\n' +
  'hkjOPQMBBwNCAAT58072MMNBW9cOGvdT5Z9JrqJaT1wQLiuhkisistPKhUflv3CQ\n' +
  'KIGyVZc72/T5e/A3x8feUiDp4X5Zup4uNV/XoEIwQAYJKoZIhvcNAQkOMTMwMTAU\n' +
  'BgNVHREEDTALgglhLmV4YW1wbGUwGQYDVR0RBBIwEIIOdmljdGltLmV4YW1wbGUw\n' +
  'CgYIKoZIzj0EAwIDSAAwRQIgaKgH1eH+KDTKw4FAHyODf3xfqXhSqAPn/Reb0iXE\n' +
  'Tl4CIQDD8NSzzD+qwnhWq62FI8a8SyFoe2grKwSVynUxltfOEA==\n' +
  '-----END CERTIFICATE REQUEST-----';

describe('CSRs that parsers could read differently', () => {
  const svc = new CsrUtilService();

  it('accepts an ordinary CSR and reads its names', async () => {
    const csr = await svc.validateAndParse(NORMAL);
    expect(csr.domains.sort()).toEqual([
      'attacker.example',
      'www.attacker.example',
    ]);
  });

  it('rejects a CSR with two CNs', async () => {
    await expect(svc.validateAndParse(MULTI_CN)).rejects.toThrow(
      new BadRequestException(
        'CSR must not contain more than one Common Name (CN)',
      ),
    );
  });

  it('rejects a CSR with two subjectAltName extensions', async () => {
    await expect(svc.validateAndParse(DUP_SAN)).rejects.toThrow(
      /CSR must not contain the same extension twice \(2\.5\.29\.17\)/,
    );
  });

  it('rejects IP addresses in the subjectAltName', async () => {
    await expect(svc.validateAndParse(IP_SAN)).rejects.toThrow(
      /CSR subjectAltName must contain DNS names only \(found: ip\)/,
    );
  });

  it('rejects email addresses in the subjectAltName', async () => {
    await expect(svc.validateAndParse(EMAIL_SAN)).rejects.toThrow(
      /CSR subjectAltName must contain DNS names only \(found: email\)/,
    );
  });

  describe('assertCsrNamesMatch (acme-client backstop)', () => {
    it('passes when acme-client reads exactly the authorized names', () => {
      expect(() =>
        assertCsrNamesMatch(NORMAL, [
          'www.attacker.example',
          'ATTACKER.example',
        ]),
      ).not.toThrow();
    });

    it('refuses a two-CN CSR stored before the strict checks', () => {
      // KrakenKey's old reading: the first CN plus the SANs
      expect(() => assertCsrNamesMatch(MULTI_CN, ['attacker.example'])).toThrow(
        /CSR names do not match the authorized names/,
      );
    });

    it('refuses names the CSR does not contain', () => {
      expect(() => assertCsrNamesMatch(NORMAL, ['attacker.example'])).toThrow(
        /CSR names do not match the authorized names/,
      );
    });

    it('refuses an empty name list', () => {
      expect(() => assertCsrNamesMatch(NORMAL, [])).toThrow(
        /CSR names do not match the authorized names/,
      );
    });
  });
});
