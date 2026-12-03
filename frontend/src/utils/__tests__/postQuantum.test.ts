import {
  keyExchangeKind,
  leafKeyLabel,
  leafKeyNeedsNote,
} from '../postQuantum';

describe('leafKeyLabel', () => {
  it.each([
    [
      { certKeyType: 'ECDSA', certKeySize: 256, certKeyCurve: 'P-256' },
      'ECDSA P-256',
    ],
    [
      { certKeyType: 'ECDSA', certKeySize: 384, certKeyCurve: 'P-384' },
      'ECDSA P-384',
    ],
    // Older probes send no curve
    [{ certKeyType: 'ECDSA', certKeySize: 256 }, 'ECDSA P-256'],
    [{ certKeyType: 'ECDSA' }, 'ECDSA'],
    [{ certKeyType: 'RSA', certKeySize: 2048 }, 'RSA 2048'],
    [{ certKeyType: 'Ed25519', certKeySize: 256 }, 'Ed25519'],
    [{}, null],
  ])('%o -> %s', (fields, label) => {
    expect(leafKeyLabel(fields)).toBe(label);
  });
});

describe('leafKeyNeedsNote', () => {
  it.each([
    [{ certKeyType: 'ECDSA', certKeySize: 256, certKeyCurve: 'P-256' }, true],
    [{ certKeyType: 'ECDSA', certKeySize: 256 }, true],
    [{ certKeyType: 'Ed25519', certKeySize: 256 }, true],
    [{ certKeyType: 'ECDSA', certKeySize: 384, certKeyCurve: 'P-384' }, false],
    [{ certKeyType: 'ECDSA', certKeySize: 521, certKeyCurve: 'P-521' }, false],
    [{ certKeyType: 'RSA', certKeySize: 2048 }, false],
    [{}, false],
  ])('%o -> %s', (fields, needsNote) => {
    expect(leafKeyNeedsNote(fields)).toBe(needsNote);
  });
});

describe('keyExchangeKind', () => {
  it('follows the API verdict', () => {
    expect(
      keyExchangeKind({
        keyExchange: 'X25519MLKEM768',
        keyExchangePostQuantum: true,
      }),
    ).toBe('post-quantum');
    expect(
      keyExchangeKind({ keyExchange: 'X25519', keyExchangePostQuantum: false }),
    ).toBe('classical');
  });

  it('is null when the probe did not report a group', () => {
    expect(keyExchangeKind({})).toBeNull();
    expect(
      keyExchangeKind({ keyExchange: null, keyExchangePostQuantum: null }),
    ).toBeNull();
  });
});
