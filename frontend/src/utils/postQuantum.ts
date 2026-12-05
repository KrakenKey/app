import type { ProbeScanResult } from '@krakenkey/shared';

type KeyFields = Pick<
  ProbeScanResult,
  'certKeyType' | 'certKeySize' | 'certKeyCurve'
>;

type KeyExchangeFields = Pick<
  ProbeScanResult,
  'keyExchange' | 'keyExchangePostQuantum'
>;

/** Shown next to ECDSA P-256 and Ed25519 leaf keys. */
export const LEAF_KEY_NOTE =
  "The NSA's December 2026 advisory lists only P-384 and P-521 curves; consider P-384 or RSA 3072.";

/** Shown for a classical-only key exchange group. */
export const CLASSICAL_KEY_EXCHANGE_NOTE =
  'Does not use post-quantum key exchange.';

/** Shown for a hybrid post-quantum key exchange group. */
export const POST_QUANTUM_KEY_EXCHANGE_NOTE =
  'Hybrid post-quantum key exchange (a classical group combined with ML-KEM).';

/**
 * ECDSA curve of the leaf key. Probes that predate `certKeyCurve` only send
 * the size; 256-bit ECDSA is P-256 (the only 256-bit curve in use for TLS).
 */
function ecdsaCurve(r: KeyFields): string | null {
  if (r.certKeyCurve) return r.certKeyCurve;
  if (r.certKeySize === 256) return 'P-256';
  if (r.certKeySize === 384) return 'P-384';
  if (r.certKeySize === 521) return 'P-521';
  return null;
}

/** "ECDSA P-256", "RSA 2048", "Ed25519"; null when no key was reported. */
export function leafKeyLabel(r: KeyFields): string | null {
  if (!r.certKeyType) return null;
  if (r.certKeyType === 'ECDSA') {
    const curve = ecdsaCurve(r);
    return curve ? `ECDSA ${curve}` : 'ECDSA';
  }
  if (r.certKeyType === 'RSA' && r.certKeySize) {
    return `RSA ${r.certKeySize}`;
  }
  return r.certKeyType;
}

/** Whether the leaf key is ECDSA P-256 or Ed25519 (gets LEAF_KEY_NOTE). */
export function leafKeyNeedsNote(r: KeyFields): boolean {
  if (r.certKeyType === 'Ed25519') return true;
  return r.certKeyType === 'ECDSA' && ecdsaCurve(r) === 'P-256';
}

/**
 * 'post-quantum' or 'classical' from the API's verdict; null when the
 * probe did not report a key exchange group (older probes, failed scans).
 */
export function keyExchangeKind(
  r: KeyExchangeFields,
): 'post-quantum' | 'classical' | null {
  if (!r.keyExchange || r.keyExchangePostQuantum == null) return null;
  return r.keyExchangePostQuantum ? 'post-quantum' : 'classical';
}
