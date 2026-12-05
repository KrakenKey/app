import type { ProbeScanResult } from '@krakenkey/shared';
import { Badge } from '../ui/Badge';
import {
  CLASSICAL_KEY_EXCHANGE_NOTE,
  LEAF_KEY_NOTE,
  POST_QUANTUM_KEY_EXCHANGE_NOTE,
  keyExchangeKind,
  leafKeyLabel,
  leafKeyNeedsNote,
} from '../../utils/postQuantum';

const none = <span className="text-zinc-500">-</span>;

/** Negotiated key exchange group with a post-quantum or classical badge. */
export function KeyExchangeCell({ result }: { result: ProbeScanResult }) {
  const kind = keyExchangeKind(result);
  if (!kind || !result.keyExchange) return none;
  const note =
    kind === 'post-quantum'
      ? POST_QUANTUM_KEY_EXCHANGE_NOTE
      : CLASSICAL_KEY_EXCHANGE_NOTE;
  return (
    <span className="inline-flex items-center gap-1.5" title={note}>
      <span className="text-zinc-300 text-xs">{result.keyExchange}</span>
      {kind === 'post-quantum' ? (
        <Badge variant="success" dot={false}>
          PQ hybrid
        </Badge>
      ) : (
        <Badge variant="neutral" dot={false}>
          Classical
        </Badge>
      )}
      <span className="sr-only">{note}</span>
    </span>
  );
}

/** Leaf key type and size; P-256 and Ed25519 keys are marked. */
export function LeafKeyCell({ result }: { result: ProbeScanResult }) {
  const label = leafKeyLabel(result);
  if (!label) return none;
  if (leafKeyNeedsNote(result)) {
    return (
      <Badge variant="warning" title={LEAF_KEY_NOTE}>
        {label}
        <span className="sr-only">. {LEAF_KEY_NOTE}</span>
      </Badge>
    );
  }
  return <span className="text-zinc-300 text-xs">{label}</span>;
}

/** One note above the results when any of them has a P-256 or Ed25519 key. */
export function LeafKeyNote({ results }: { results: ProbeScanResult[] }) {
  if (!results.some(leafKeyNeedsNote)) return null;
  return (
    <p className="mb-3 px-2 text-xs text-amber-300/90">
      Some results use an ECDSA P-256 or Ed25519 leaf key. {LEAF_KEY_NOTE}
    </p>
  );
}
