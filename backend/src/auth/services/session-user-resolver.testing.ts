import { generateKeyPairSync } from 'node:crypto';
import * as jwt from 'jsonwebtoken';
import { ConfigService } from '@nestjs/config';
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
  const getSigningKey = (kid?: string) =>
    kid === KID
      ? Promise.resolve({ getPublicKey: () => publicPem })
      : Promise.reject(new Error(`unknown kid ${kid}`));
  const resolver = new SessionUserResolverService(
    new ConfigService({ KK_AUTHENTIK_ISSUER_URL: TEST_SESSION_ISSUER }),
    { getSigningKey } as never,
  );
  const sign = (sub: string, opts: jwt.SignOptions = {}) =>
    jwt.sign({ sub }, privateKey, {
      algorithm: 'RS256',
      keyid: KID,
      issuer: TEST_SESSION_ISSUER,
      expiresIn: 300,
      ...opts,
    });
  return { resolver, sign, publicPem };
}
