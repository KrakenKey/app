import { generateKeyPairSync } from 'node:crypto';
import * as jwt from 'jsonwebtoken';
import { ConfigService } from '@nestjs/config';
import type { SessionKeysService } from './session-keys.service';
import { SessionUserResolverService } from './session-user-resolver.service';

export const TEST_SESSION_ISSUER = 'https://auth.test/application/o/krakenkey/';
const KID = 'test-session-key';

/**
 * A SessionUserResolverService that trusts a key pair generated here instead
 * of Authentik's JWKS, plus a signer for tokens it accepts. Tests only.
 */
export function createTestSessionUserResolver() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
  const get = (kid: string) => Promise.resolve(kid === KID ? publicPem : null);
  const keys = { get } as unknown as SessionKeysService;
  const resolver = new SessionUserResolverService(
    new ConfigService({ KK_AUTHENTIK_ISSUER_URL: TEST_SESSION_ISSUER }),
    keys,
  );
  const sign = (sub: string, opts: jwt.SignOptions = {}) =>
    jwt.sign({ sub }, privateKey, {
      algorithm: 'RS256',
      keyid: KID,
      issuer: TEST_SESSION_ISSUER,
      expiresIn: 300,
      ...opts,
    });
  return { resolver, sign, keys };
}
