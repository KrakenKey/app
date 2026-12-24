import type { ScanResultDto } from './dto/submit-report.dto';

/**
 * Most characters stored of one text field of a scan result. Subjects,
 * issuers and connection errors come from the scanned server, so their
 * length is up to whoever runs it.
 */
export const MAX_SCAN_TEXT_LENGTH = 1000;
/** Most characters stored of one subject alternative name (a DNS name is at most 253). */
export const MAX_SAN_LENGTH = 253;
/** Most subject alternative names stored per certificate. */
export const MAX_STORED_SANS = 500;

// C0 and C1 control characters and DEL. Postgres refuses NUL in text.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * Text from a scanned server, ready to store: at most `max` characters, with
 * every control character replaced by U+FFFD. They are replaced and not
 * removed, so `a\0b.example.com` can't read as `ab.example.com`.
 */
export function cleanScanText(
  value: string | null | undefined,
  max = MAX_SCAN_TEXT_LENGTH,
): string | undefined {
  if (value === null || value === undefined) return undefined;
  return value.slice(0, max).replace(CONTROL_CHARACTERS, '\ufffd');
}

/** The certificate and connection of a result, with every text cleaned. */
export function cleanScanResult(
  r: ScanResultDto,
): Pick<ScanResultDto, 'connection' | 'certificate'> {
  const { connection, certificate: cert } = r;
  return {
    connection: {
      ...connection,
      error: cleanScanText(connection.error),
      tlsVersion: cleanScanText(connection.tlsVersion),
      cipherSuite: cleanScanText(connection.cipherSuite),
    },
    certificate: cert && {
      ...cert,
      subject: cleanScanText(cert.subject),
      sans: cert.sans
        ?.slice(0, MAX_STORED_SANS)
        .map((san) => cleanScanText(san, MAX_SAN_LENGTH)!),
      issuer: cleanScanText(cert.issuer),
      serialNumber: cleanScanText(cert.serialNumber),
      keyType: cleanScanText(cert.keyType),
      signatureAlgorithm: cleanScanText(cert.signatureAlgorithm),
      fingerprint: cleanScanText(cert.fingerprint),
    },
  };
}
