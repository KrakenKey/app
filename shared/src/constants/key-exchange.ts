/**
 * TLS key exchange groups that combine a classical group with ML-KEM
 * (hybrid post-quantum), by their IANA names. Probes report the negotiated
 * group as `keyExchange`; the API decides from this list whether it is
 * post-quantum instead of trusting a flag sent by the probe.
 */
export const POST_QUANTUM_KEY_EXCHANGE_GROUPS: readonly string[] = [
  'X25519MLKEM768',
  'SecP256r1MLKEM768',
  'SecP384r1MLKEM1024',
];

/**
 * Whether a negotiated key exchange group is a hybrid post-quantum group.
 * Returns null when the group is unknown (not reported), so callers can
 * tell "classical" from "not reported by this probe".
 */
export function isPostQuantumKeyExchange(
  group: string | null | undefined,
): boolean | null {
  if (!group) return null;
  return POST_QUANTUM_KEY_EXCHANGE_GROUPS.includes(group);
}
