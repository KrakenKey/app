import { withKeyExchangePostQuantum } from './key-exchange';
import type { ProbeScanResult } from './entities/probe-scan-result.entity';

describe('withKeyExchangePostQuantum', () => {
  const result = (keyExchange?: string | null) =>
    withKeyExchangePostQuantum({ keyExchange } as ProbeScanResult)
      .keyExchangePostQuantum;

  it.each(['X25519MLKEM768', 'SecP256r1MLKEM768', 'SecP384r1MLKEM1024'])(
    '%s is post-quantum',
    (group) => expect(result(group)).toBe(true),
  );

  it.each(['X25519', 'P-256', 'P-384', 'P-521', 'CurveID(4660)'])(
    '%s is classical',
    (group) => expect(result(group)).toBe(false),
  );

  it('is null when the probe did not report a group', () => {
    expect(result(undefined)).toBeNull();
    expect(result(null)).toBeNull();
  });

  it('matches names exactly, so a look-alike is not post-quantum', () => {
    expect(result('x25519mlkem768')).toBe(false);
    expect(result('X25519MLKEM768-fake')).toBe(false);
  });
});
