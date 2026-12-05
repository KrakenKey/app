import { isPostQuantumKeyExchange } from '@krakenkey/shared';
import type { ProbeScanResult } from './entities/probe-scan-result.entity';

/**
 * Sets `keyExchangePostQuantum` on a scan result from its stored
 * `keyExchange`, against the API's own list of hybrid post-quantum groups.
 * It is worked out on read rather than stored, so results already saved
 * pick up groups added to the list later.
 */
export function withKeyExchangePostQuantum(
  result: ProbeScanResult,
): ProbeScanResult {
  result.keyExchangePostQuantum = isPostQuantumKeyExchange(result.keyExchange);
  return result;
}
