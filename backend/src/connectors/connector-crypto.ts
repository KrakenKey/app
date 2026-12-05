import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import {
  CONNECTOR_KEY_ALGORITHMS,
  CONNECTOR_ROTATE_SIGNING_PREFIX,
  CONNECTOR_ROTATE_SIGNING_PREFIX_V2,
  CONNECTOR_TOKEN_SIGNING_PREFIX,
  CONNECTOR_TOKEN_SIGNING_PREFIX_V2,
  type ConnectorKeyAlgorithm,
} from '@krakenkey/shared';

/** Standard base64 (padded) of exactly 32 bytes: an Ed25519 public key. */
export const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;

/**
 * Standard base64 of the 120-byte SubjectPublicKeyInfo DER of a P-384 key
 * with an uncompressed point. The first 24 bytes (32 characters) are
 * always the same: the id-ecPublicKey and secp384r1 OIDs, the bit string
 * header and the 0x04 uncompressed-point marker.
 */
export const P384_PUBLIC_KEY_PATTERN =
  /^MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAE[A-Za-z0-9+/]{128}$/;

/** Either kind of public key, for request validation. */
export const ANY_PUBLIC_KEY_PATTERN = new RegExp(
  `${PUBLIC_KEY_PATTERN.source}|${P384_PUBLIC_KEY_PATTERN.source}`,
);

/** Standard base64 (padded) of exactly 64 bytes: an Ed25519 signature. */
export const SIGNATURE_PATTERN = /^[A-Za-z0-9+/]{85}[AQgw]==$/;

/**
 * Standard base64 (padded) of 6 to 105 bytes: wide enough for an Ed25519
 * signature and for every DER ECDSA P-384 signature (at most 104 bytes),
 * for request validation. Each algorithm checks its own format strictly.
 */
export const ANY_SIGNATURE_PATTERN =
  /^(?:[A-Za-z0-9+/]{4}){2,35}$|^(?:[A-Za-z0-9+/]{4}){1,34}(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)$/;

/** True for an algorithm name this API knows. */
export function isKeyAlgorithm(v: unknown): v is ConnectorKeyAlgorithm {
  return (
    typeof v === 'string' &&
    (CONNECTOR_KEY_ALGORITHMS as readonly string[]).includes(v)
  );
}

/** RFC 3339 UTC, second precision: 2026-10-10T14:00:00Z. */
export const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** base64url without padding, 16 bytes (22 characters) or more, at most 64. */
export const NONCE_PATTERN = /^[A-Za-z0-9_-]{22,64}$/;

/** The Ed25519 field prime, 2^255 - 19. */
const P = (1n << 255n) - 19n;

/**
 * y-coordinates of the eight small-order points of Ed25519 (the torsion
 * subgroup): the identity (y = 1), the order-2 point (y = -1), the two
 * order-4 points (y = 0) and the four order-8 points (y = ±y8). Any public
 * key on one of them makes signatures forgeable: with the identity, the
 * signature R = identity, S = 0 verifies for every message.
 */
const SMALL_ORDER_Y = new Set<bigint>([
  0n,
  1n,
  P - 1n,
  2707385501144840649318225287225658788936804267575313519463743609750303402022n,
  55188659117513257062467267217118295137698188065244968500265048394206261417927n,
]);

/**
 * True when 32 bytes are a canonical encoding of a point outside the
 * small-order subgroup. Rejects y >= p (non-canonical) and every
 * small-order y, whatever the sign bit, so all encodings of the eight
 * small-order points are refused.
 */
export function isAcceptablePoint(raw: Buffer): boolean {
  if (raw.length !== 32) return false;
  const bytes = Buffer.from(raw);
  bytes[31] &= 0x7f; // drop the x sign bit
  const y = BigInt(`0x${Buffer.from(bytes).reverse().toString('hex')}`);
  if (y >= P) return false;
  return !SMALL_ORDER_Y.has(y);
}

/**
 * Builds an Ed25519 public key from the base64 of its raw 32 bytes.
 * Ed25519 only; use parseConnectorPublicKey to go by a stored algorithm.
 * Returns null for anything else: wrong length, non-canonical base64 or
 * point encoding, a small-order point, or bytes OpenSSL refuses as a key.
 */
export function parsePublicKey(b64: string): KeyObject | null {
  if (typeof b64 !== 'string' || !PUBLIC_KEY_PATTERN.test(b64)) return null;
  const raw = Buffer.from(b64, 'base64');
  if (raw.length !== 32 || raw.toString('base64') !== b64) return null;
  if (!isAcceptablePoint(raw)) return null;
  try {
    return createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') },
      format: 'jwk',
    });
  } catch {
    return null;
  }
}

/**
 * Verifies a base64 Ed25519 signature over the UTF-8 message. Never throws.
 * Refuses any key that is not Ed25519, so a key of another kind can't be
 * verified with Ed25519 rules (or the other way round).
 */
export function verifySignature(
  publicKey: KeyObject,
  message: string,
  signatureB64: string,
): boolean {
  if (
    typeof signatureB64 !== 'string' ||
    !SIGNATURE_PATTERN.test(signatureB64)
  ) {
    return false;
  }
  if (publicKey?.asymmetricKeyType !== 'ed25519') return false;
  const sig = Buffer.from(signatureB64, 'base64');
  if (sig.length !== 64) return false;
  try {
    return verify(null, Buffer.from(message, 'utf8'), publicKey, sig);
  } catch {
    return false;
  }
}

// --- ECDSA P-384 -------------------------------------------------------------

/** The P-384 field prime, 2^384 - 2^128 - 2^96 + 2^32 - 1. */
const P384_P = (1n << 384n) - (1n << 128n) - (1n << 96n) + (1n << 32n) - 1n;

/** The P-384 curve coefficient b (a is -3). */
const P384_B = BigInt(
  '0xb3312fa7e23ee7e4988e056be3f82d19181d9c6efe8141120314088f5013875ac656398d8a2ed19d2a85c8edd3ec2aef',
);

/** The order of the P-384 base point (the cofactor is 1). */
const P384_N = BigInt(
  '0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973',
);

const P384_SPKI_PREFIX = Buffer.from(
  '3076301006072a8648ce3d020106052b81040022036200' + '04',
  'hex',
);

function toBigInt(b: Buffer): bigint {
  return b.length ? BigInt(`0x${b.toString('hex')}`) : 0n;
}

/** True when (x, y) are field elements on P-384: y^2 = x^3 - 3x + b. */
function isOnP384(x: bigint, y: bigint): boolean {
  if (x >= P384_P || y >= P384_P) return false;
  const p = P384_P;
  const lhs = (y * y) % p;
  const rhs = (((x * x) % p) * x - 3n * x + P384_B) % p;
  return lhs === (rhs + p) % p;
}

/**
 * Builds an ECDSA P-384 public key from the standard base64 of its SPKI
 * DER. Returns null for anything else: another curve or key type, a
 * compressed or non-canonical encoding, a point not on the curve, or bytes
 * OpenSSL refuses. Since the encoding must be canonical, one key has one
 * accepted string, so comparing strings compares keys.
 */
export function parseP384PublicKey(b64: string): KeyObject | null {
  if (typeof b64 !== 'string' || !P384_PUBLIC_KEY_PATTERN.test(b64)) {
    return null;
  }
  const raw = Buffer.from(b64, 'base64');
  if (raw.length !== 120 || raw.toString('base64') !== b64) return null;
  if (!raw.subarray(0, P384_SPKI_PREFIX.length).equals(P384_SPKI_PREFIX)) {
    return null;
  }
  const x = toBigInt(raw.subarray(24, 72));
  const y = toBigInt(raw.subarray(72, 120));
  if (!isOnP384(x, y)) return null;
  try {
    const key = createPublicKey({ key: raw, format: 'der', type: 'spki' });
    if (
      key.asymmetricKeyType !== 'ec' ||
      key.asymmetricKeyDetails?.namedCurve !== 'secp384r1'
    ) {
      return null;
    }
    const der = key.export({ format: 'der', type: 'spki' });
    return der.equals(raw) ? key : null;
  } catch {
    return null;
  }
}

/**
 * Reads one DER INTEGER at buf[off]: returns its value and the offset after
 * it, or null unless it is minimally encoded, positive and at most 48
 * bytes of magnitude.
 */
function readDerPositiveInteger(
  buf: Buffer,
  off: number,
): { value: bigint; next: number } | null {
  if (off + 2 > buf.length || buf[off] !== 0x02) return null;
  const len = buf[off + 1];
  // Short-form length only: a P-384 integer is at most 49 bytes
  if (len < 1 || len > 49 || off + 2 + len > buf.length) return null;
  const body = buf.subarray(off + 2, off + 2 + len);
  if (body[0] & 0x80) return null; // negative
  // No unneeded leading zero byte
  if (len > 1 && body[0] === 0x00 && !(body[1] & 0x80)) return null;
  if (len === 49 && body[0] !== 0x00) return null;
  return { value: toBigInt(body), next: off + 2 + len };
}

/**
 * True when sig is a strict DER ECDSA-Sig-Value for P-384: SEQUENCE of two
 * minimally encoded INTEGERs r and s with 1 <= r, s < n, and nothing else.
 */
export function isStrictP384DerSignature(sig: Buffer): boolean {
  if (sig.length < 8 || sig.length > 104) return false;
  // Short-form SEQUENCE length (the content is at most 102 bytes)
  if (sig[0] !== 0x30 || sig[1] !== sig.length - 2 || sig[1] > 0x7f) {
    return false;
  }
  const r = readDerPositiveInteger(sig, 2);
  if (!r) return false;
  const s = readDerPositiveInteger(sig, r.next);
  if (!s || s.next !== sig.length) return false;
  return r.value > 0n && r.value < P384_N && s.value > 0n && s.value < P384_N;
}

/**
 * Verifies a base64 ECDSA P-384 SHA-384 signature (ASN.1 DER) over the
 * UTF-8 message. Never throws. Refuses any key that is not P-384.
 */
export function verifyP384Signature(
  publicKey: KeyObject,
  message: string,
  signatureB64: string,
): boolean {
  if (
    typeof signatureB64 !== 'string' ||
    !ANY_SIGNATURE_PATTERN.test(signatureB64)
  ) {
    return false;
  }
  if (
    publicKey?.asymmetricKeyType !== 'ec' ||
    publicKey.asymmetricKeyDetails?.namedCurve !== 'secp384r1'
  ) {
    return false;
  }
  const sig = Buffer.from(signatureB64, 'base64');
  if (sig.toString('base64') !== signatureB64) return false;
  if (!isStrictP384DerSignature(sig)) return false;
  try {
    return verify(
      'sha384',
      Buffer.from(message, 'utf8'),
      { key: publicKey, dsaEncoding: 'der' },
      sig,
    );
  } catch {
    return false;
  }
}

// --- By algorithm ------------------------------------------------------------

/**
 * Builds a public key of the given algorithm. Null for an unknown
 * algorithm or a key that is not valid for it.
 */
export function parseConnectorPublicKey(
  algorithm: ConnectorKeyAlgorithm,
  b64: string,
): KeyObject | null {
  switch (algorithm) {
    case 'ed25519':
      return parsePublicKey(b64);
    case 'ecdsa-p384':
      return parseP384PublicKey(b64);
    default:
      return null;
  }
}

/**
 * Verifies a signature with the rules of the given algorithm, which must be
 * the one stored for the key. Never throws; false for an unknown algorithm.
 */
export function verifyConnectorSignature(
  algorithm: ConnectorKeyAlgorithm,
  publicKey: KeyObject,
  message: string,
  signatureB64: string,
): boolean {
  switch (algorithm) {
    case 'ed25519':
      return verifySignature(publicKey, message, signatureB64);
    case 'ecdsa-p384':
      return verifyP384Signature(publicKey, message, signatureB64);
    default:
      return false;
  }
}

/**
 * Parses a signed timestamp. Returns the time in milliseconds, or null when
 * it is not RFC 3339 UTC with second precision or not a real date.
 */
export function parseTimestamp(ts: string): number | null {
  if (typeof ts !== 'string' || !TIMESTAMP_PATTERN.test(ts)) return null;
  const ms = Date.parse(ts);
  if (Number.isNaN(ms)) return null;
  // Date.parse rolls 2026-02-30 over to March; refuse it instead
  if (new Date(ms).toISOString().replace('.000Z', 'Z') !== ts) return null;
  return ms;
}

/** The V1 message an Ed25519 connector signs to get a short-lived key. */
export function tokenMessage(
  connectorId: string,
  timestamp: string,
  nonce: string,
): string {
  return [CONNECTOR_TOKEN_SIGNING_PREFIX, connectorId, timestamp, nonce].join(
    '\n',
  );
}

/**
 * The V1 message an Ed25519 connector signs, with its current key, to
 * rotate to another Ed25519 key.
 */
export function rotateMessage(
  connectorId: string,
  newPublicKey: string,
  timestamp: string,
  nonce: string,
): string {
  return [
    CONNECTOR_ROTATE_SIGNING_PREFIX,
    connectorId,
    newPublicKey,
    timestamp,
    nonce,
  ].join('\n');
}

/**
 * The message a connector signs to get a short-lived key: V1, unchanged,
 * for Ed25519 (connectors in the field sign it), V2 naming the algorithm
 * for every other one.
 */
export function tokenMessageFor(
  algorithm: ConnectorKeyAlgorithm,
  connectorId: string,
  timestamp: string,
  nonce: string,
): string {
  if (algorithm === 'ed25519') {
    return tokenMessage(connectorId, timestamp, nonce);
  }
  return [
    CONNECTOR_TOKEN_SIGNING_PREFIX_V2,
    algorithm,
    connectorId,
    timestamp,
    nonce,
  ].join('\n');
}

/**
 * True when a rotation between these algorithms uses the V2 message, which
 * both keys sign. Only Ed25519 to Ed25519 keeps V1 (signed by the current
 * key alone), so connectors in the field can still rotate.
 */
export function rotationUsesV2(
  current: ConnectorKeyAlgorithm,
  next: ConnectorKeyAlgorithm,
): boolean {
  return !(current === 'ed25519' && next === 'ed25519');
}

/** The message both keys sign to rotate (see rotationUsesV2). */
export function rotateMessageFor(
  current: ConnectorKeyAlgorithm,
  next: ConnectorKeyAlgorithm,
  connectorId: string,
  newPublicKey: string,
  timestamp: string,
  nonce: string,
): string {
  if (!rotationUsesV2(current, next)) {
    return rotateMessage(connectorId, newPublicKey, timestamp, nonce);
  }
  return [
    CONNECTOR_ROTATE_SIGNING_PREFIX_V2,
    current,
    next,
    connectorId,
    newPublicKey,
    timestamp,
    nonce,
  ].join('\n');
}
