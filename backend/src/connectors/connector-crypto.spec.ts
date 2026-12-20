import { generateKeyPairSync, sign } from 'node:crypto';
import {
  ANY_PUBLIC_KEY_PATTERN,
  ANY_SIGNATURE_PATTERN,
  isAcceptablePoint,
  isStrictP384DerSignature,
  parseConnectorPublicKey,
  parseP384PublicKey,
  parsePublicKey,
  parseTimestamp,
  rotateMessage,
  rotateMessageFor,
  rotationUsesV2,
  tokenMessage,
  tokenMessageFor,
  verifyConnectorSignature,
  verifyP384Signature,
  verifySignature,
} from './connector-crypto';

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const x = publicKey.export({ format: 'jwk' }).x!;
  return {
    privateKey,
    publicB64: Buffer.from(x, 'base64url').toString('base64'),
  };
}

const sig = (msg: string, key: ReturnType<typeof keyPair>) =>
  sign(null, Buffer.from(msg, 'utf8'), key.privateKey).toString('base64');

describe('parsePublicKey', () => {
  const k = keyPair();

  it('accepts the padded standard base64 of a raw 32-byte key', () => {
    expect(k.publicB64).toHaveLength(44);
    expect(parsePublicKey(k.publicB64)).not.toBeNull();
  });

  it.each([
    ['unpadded', () => k.publicB64.slice(0, 43)],
    [
      'base64url',
      () => Buffer.from(k.publicB64, 'base64').toString('base64url'),
    ],
    ['31 bytes', () => Buffer.alloc(31, 1).toString('base64')],
    ['33 bytes', () => Buffer.alloc(33, 1).toString('base64')],
    [
      'an SPKI DER key',
      () =>
        generateKeyPairSync('ed25519')
          .publicKey.export({ format: 'der', type: 'spki' })
          .toString('base64'),
    ],
    ['non-canonical trailing bits', () => k.publicB64.slice(0, 42) + 'B='],
    ['empty', () => ''],
  ])('refuses %s', (_, value) => {
    expect(parsePublicKey(value())).toBeNull();
  });
});

describe('verifySignature', () => {
  const k = keyPair();
  const other = keyPair();
  const msg = tokenMessage(
    '3f1c2b9e-1111-4111-8111-111111111111',
    '2026-10-10T14:00:00Z',
    'bm9uY2Vub25jZW5vbmNlMTIz',
  );

  it('accepts a signature by the key over the exact message', () => {
    expect(
      verifySignature(parsePublicKey(k.publicB64)!, msg, sig(msg, k)),
    ).toBe(true);
  });

  it('refuses another key, another message, and malformed signatures', () => {
    const pub = parsePublicKey(k.publicB64)!;
    expect(verifySignature(pub, msg, sig(msg, other))).toBe(false);
    expect(verifySignature(pub, `${msg}\n`, sig(msg, k))).toBe(false);
    expect(verifySignature(pub, msg, sig(msg, k).slice(0, 86))).toBe(false);
    expect(verifySignature(pub, msg, Buffer.alloc(64).toString('base64'))).toBe(
      false,
    );
    expect(verifySignature(pub, msg, 'not base64')).toBe(false);
  });
});

describe('parseTimestamp', () => {
  it('parses RFC 3339 UTC with second precision', () => {
    expect(parseTimestamp('2026-10-10T14:00:00Z')).toBe(
      Date.UTC(2026, 9, 10, 14, 0, 0),
    );
  });

  it.each([
    '2026-10-10T14:00:00.123Z',
    '2026-10-10T14:00:00+00:00',
    '2026-10-10 14:00:00Z',
    '2026-02-30T14:00:00Z',
    '2026-13-01T00:00:00Z',
    '1760104800',
  ])('refuses %s', (ts) => {
    expect(parseTimestamp(ts)).toBeNull();
  });
});

describe('signed messages', () => {
  it('joins the fields with newlines and no trailing newline', () => {
    expect(tokenMessage('id', '2026-10-10T14:00:00Z', 'n')).toBe(
      'KRAKENKEY-CONNECTOR-TOKEN-V1\nid\n2026-10-10T14:00:00Z\nn',
    );
    expect(rotateMessage('id', 'KEY=', '2026-10-10T14:00:00Z', 'n')).toBe(
      'KRAKENKEY-CONNECTOR-ROTATE-V1\nid\nKEY=\n2026-10-10T14:00:00Z\nn',
    );
  });
});

describe('small-order public keys', () => {
  const P = (1n << 255n) - 19n;
  const y8 =
    2707385501144840649318225287225658788936804267575313519463743609750303402022n;
  const encode = (y: bigint, sign = 0) => {
    const hex = y.toString(16).padStart(64, '0');
    const b = Buffer.from(hex, 'hex').reverse();
    b[31] |= sign << 7;
    return b;
  };
  const smallOrder = [0n, 1n, P - 1n, y8, P - y8];

  it.each(
    smallOrder.flatMap((y) => [
      [`y=${y} sign 0`, encode(y, 0)],
      [`y=${y} sign 1`, encode(y, 1)],
    ]),
  )('refuses %s', (_, raw) => {
    expect(isAcceptablePoint(raw)).toBe(false);
    expect(parsePublicKey(raw.toString('base64'))).toBeNull();
  });

  it.each([
    ['y = p (non-canonical 0)', encode(P)],
    ['y = p + 1 (non-canonical 1)', encode(P + 1n)],
    ['y = 2^255 - 1', encode((1n << 255n) - 1n)],
  ])('refuses non-canonical %s', (_, raw) => {
    expect(isAcceptablePoint(raw)).toBe(false);
  });

  it('refuses the identity and all-zero keys', () => {
    // Under the identity key the signature R = identity, S = 0 verifies for
    // every message on OpenSSL builds that don't reject small-order keys
    // themselves (some do, some don't), so the check can't be left to them.
    expect(
      parsePublicKey('AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='),
    ).toBeNull();
    expect(parsePublicKey(Buffer.alloc(32).toString('base64'))).toBeNull();
  });

  it('accepts real keys', () => {
    for (let i = 0; i < 20; i++) {
      expect(parsePublicKey(keyPair().publicB64)).not.toBeNull();
    }
  });
});

function p384Pair() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-384',
  });
  return {
    privateKey,
    publicB64: publicKey
      .export({ format: 'der', type: 'spki' })
      .toString('base64'),
  };
}

const p384Sig = (msg: string, key: ReturnType<typeof p384Pair>) =>
  sign('sha384', Buffer.from(msg, 'utf8'), {
    key: key.privateKey,
    dsaEncoding: 'der',
  }).toString('base64');

describe('parseP384PublicKey', () => {
  const k = p384Pair();

  it('accepts the standard base64 of a P-384 SPKI DER key', () => {
    expect(k.publicB64).toHaveLength(160);
    expect(k.publicB64.startsWith('MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAE')).toBe(
      true,
    );
    expect(parseP384PublicKey(k.publicB64)).not.toBeNull();
    expect(parseConnectorPublicKey('ecdsa-p384', k.publicB64)).not.toBeNull();
    expect(ANY_PUBLIC_KEY_PATTERN.test(k.publicB64)).toBe(true);
  });

  it('keeps the algorithms apart', () => {
    expect(parseConnectorPublicKey('ed25519', k.publicB64)).toBeNull();
    expect(parseConnectorPublicKey('ecdsa-p384', keyPair().publicB64)).toBe(
      null,
    );
    expect(parseConnectorPublicKey('rsa' as never, k.publicB64)).toBeNull();
  });

  const der = () => Buffer.from(k.publicB64, 'base64');
  it.each([
    [
      'a P-256 key',
      () =>
        generateKeyPairSync('ec', { namedCurve: 'P-256' })
          .publicKey.export({ format: 'der', type: 'spki' })
          .toString('base64'),
    ],
    [
      'a P-521 key',
      () =>
        generateKeyPairSync('ec', { namedCurve: 'P-521' })
          .publicKey.export({ format: 'der', type: 'spki' })
          .toString('base64'),
    ],
    [
      'an Ed25519 SPKI key',
      () =>
        generateKeyPairSync('ed25519')
          .publicKey.export({ format: 'der', type: 'spki' })
          .toString('base64'),
    ],
    [
      'a compressed point',
      () => {
        const b = der();
        const prefix = Buffer.from(
          '3046301006072a8648ce3d020106052b81040022033200',
          'hex',
        );
        const tag = b[119] & 1 ? 0x03 : 0x02;
        return Buffer.concat([
          prefix,
          Buffer.from([tag]),
          b.subarray(24, 72),
        ]).toString('base64');
      },
    ],
    [
      'a point off the curve',
      () => {
        const b = der();
        b[119] ^= 1;
        return b.toString('base64');
      },
    ],
    [
      'x = p (not a field element)',
      () => {
        const b = der();
        b.fill(0xff, 24, 72);
        return b.toString('base64');
      },
    ],
    [
      'base64url',
      () => {
        // base64url only differs from base64 where the encoding has + or /.
        // Without either it is valid base64 too, so pick a key that has one.
        let b = der();
        while (!/[+/]/.test(b.toString('base64'))) {
          b = Buffer.from(p384Pair().publicB64, 'base64');
        }
        return b.toString('base64url');
      },
    ],
    ['truncated', () => k.publicB64.slice(0, 156)],
    [
      'with a trailing byte',
      () => Buffer.concat([der(), Buffer.from([0])]).toString('base64'),
    ],
    ['empty', () => ''],
  ])('refuses %s', (_, value) => {
    expect(parseP384PublicKey(value())).toBeNull();
  });
});

describe('verifyP384Signature', () => {
  const k = p384Pair();
  const other = p384Pair();
  const msg = tokenMessageFor(
    'ecdsa-p384',
    '3f1c2b9e-1111-4111-8111-111111111111',
    '2026-10-10T14:00:00Z',
    'bm9uY2Vub25jZW5vbmNlMTIz',
  );
  const pub = parseP384PublicKey(k.publicB64)!;

  it('accepts a DER SHA-384 signature by the key over the exact message', () => {
    const s = p384Sig(msg, k);
    expect(ANY_SIGNATURE_PATTERN.test(s)).toBe(true);
    expect(isStrictP384DerSignature(Buffer.from(s, 'base64'))).toBe(true);
    expect(verifyP384Signature(pub, msg, s)).toBe(true);
    expect(verifyConnectorSignature('ecdsa-p384', pub, msg, s)).toBe(true);
  });

  it('refuses another key, another message, and other encodings', () => {
    expect(verifyP384Signature(pub, msg, p384Sig(msg, other))).toBe(false);
    expect(verifyP384Signature(pub, `${msg}\n`, p384Sig(msg, k))).toBe(false);
    const raw = sign('sha384', Buffer.from(msg), {
      key: k.privateKey,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64');
    expect(verifyP384Signature(pub, msg, raw)).toBe(false);
    const sha256 = sign('sha256', Buffer.from(msg), {
      key: k.privateKey,
      dsaEncoding: 'der',
    }).toString('base64');
    expect(verifyP384Signature(pub, msg, sha256)).toBe(false);
    expect(verifyP384Signature(pub, msg, 'not base64')).toBe(false);
  });

  it('refuses non-canonical DER', () => {
    const s = Buffer.from(p384Sig(msg, k), 'base64');
    // Long-form SEQUENCE length for the same content
    const longForm = Buffer.concat([
      Buffer.from([0x30, 0x81, s[1]]),
      s.subarray(2),
    ]);
    expect(isStrictP384DerSignature(longForm)).toBe(false);
    expect(verifyP384Signature(pub, msg, longForm.toString('base64'))).toBe(
      false,
    );
    // A trailing byte
    const trailing = Buffer.concat([s, Buffer.from([0])]);
    trailing[1] += 1;
    expect(isStrictP384DerSignature(trailing)).toBe(false);
    // r = 0 and s = n
    const zero = Buffer.from('3006020100020101', 'hex');
    expect(isStrictP384DerSignature(zero)).toBe(false);
    const n = Buffer.from(
      'ffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973',
      'hex',
    );
    // SEQUENCE { INTEGER 1, INTEGER n }: 3 + 51 content bytes
    const atN = Buffer.concat([
      Buffer.from([0x30, 54, 0x02, 0x01, 0x01, 0x02, 49, 0x00]),
      n,
    ]);
    expect(isStrictP384DerSignature(atN)).toBe(false);
    // The same shape with s = n - 1 is well formed, so the range is what refuses n
    const belowN = Buffer.from(atN);
    belowN[belowN.length - 1] -= 1;
    expect(isStrictP384DerSignature(belowN)).toBe(true);
    // An unneeded leading zero on r
    const r = s.subarray(4, 4 + s[3]);
    if (!(r[0] & 0x80) && r[0] !== 0) {
      const padded = Buffer.concat([
        Buffer.from([0x30, s[1] + 1, 0x02, s[3] + 1, 0x00]),
        s.subarray(4),
      ]);
      expect(isStrictP384DerSignature(padded)).toBe(false);
    }
  });

  it('never verifies across algorithms', () => {
    const ed = keyPair();
    const edPub = parsePublicKey(ed.publicB64)!;
    // An Ed25519 key under the P-384 rules and the other way round
    expect(
      verifyConnectorSignature('ecdsa-p384', edPub, msg, sig(msg, ed)),
    ).toBe(false);
    expect(verifyConnectorSignature('ed25519', pub, msg, p384Sig(msg, k))).toBe(
      false,
    );
    expect(verifySignature(pub, msg, p384Sig(msg, k))).toBe(false);
    expect(
      verifyConnectorSignature('other' as never, pub, msg, p384Sig(msg, k)),
    ).toBe(false);
  });
});

describe('messages by algorithm', () => {
  const id = '3f1c2b9e-1111-4111-8111-111111111111';
  const ts = '2026-10-10T14:00:00Z';

  it('keeps the V1 messages for Ed25519 unchanged', () => {
    expect(tokenMessageFor('ed25519', id, ts, 'n')).toBe(
      tokenMessage(id, ts, 'n'),
    );
    expect(rotateMessageFor('ed25519', 'ed25519', id, 'K=', ts, 'n')).toBe(
      rotateMessage(id, 'K=', ts, 'n'),
    );
    expect(rotationUsesV2('ed25519', 'ed25519')).toBe(false);
  });

  it('names the algorithms in the V2 messages', () => {
    expect(tokenMessageFor('ecdsa-p384', id, ts, 'n')).toBe(
      `KRAKENKEY-CONNECTOR-TOKEN-V2\necdsa-p384\n${id}\n${ts}\nn`,
    );
    expect(rotateMessageFor('ed25519', 'ecdsa-p384', id, 'K', ts, 'n')).toBe(
      `KRAKENKEY-CONNECTOR-ROTATE-V2\ned25519\necdsa-p384\n${id}\nK\n${ts}\nn`,
    );
    expect(rotateMessageFor('ecdsa-p384', 'ecdsa-p384', id, 'K', ts, 'n')).toBe(
      `KRAKENKEY-CONNECTOR-ROTATE-V2\necdsa-p384\necdsa-p384\n${id}\nK\n${ts}\nn`,
    );
    expect(rotationUsesV2('ed25519', 'ecdsa-p384')).toBe(true);
    expect(rotationUsesV2('ecdsa-p384', 'ecdsa-p384')).toBe(true);
  });
});
