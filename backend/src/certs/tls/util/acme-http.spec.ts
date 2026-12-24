import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as acme from 'acme-client';
import { AcmeIssuerStrategy } from '../strategies/acme-issuer.strategy';
import { configureAcmeHttp } from './acme-http';

/** acme-client's real HTTP client against a local server. */
describe('configureAcmeHttp', () => {
  let server: Server;
  let url: string;
  let requests: number;
  let retryAfter: string;

  beforeAll(async () => {
    configureAcmeHttp();
    server = createServer((_req, res) => {
      requests++;
      if (requests > 1) {
        res.writeHead(200).end('ok');
        return;
      }
      res
        .writeHead(429, { 'retry-after': retryAfter })
        .end(JSON.stringify({ detail: 'too many certificates' }));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));
  beforeEach(() => {
    requests = 0;
  });

  const get = () => acme.axios.get(url, { validateStatus: () => true });

  it.each([
    ['seconds', () => '122400'],
    ['a date', () => new Date(Date.now() + 86_400_000).toUTCString()],
  ])(
    'hands a rate limit of many hours back at once (%s)',
    async (_, header) => {
      retryAfter = header();
      const res = await get();
      expect(res.status).toBe(429);
      expect(res.data).toEqual({ detail: 'too many certificates' });
      expect(requests).toBe(1);
    },
    3_000,
  );

  it('still waits out a short one', async () => {
    retryAfter = '1';
    const res = await get();
    expect(res.status).toBe(200);
    expect(requests).toBe(2);
  });
});

/** AcmeIssuerStrategy.revoke with acme-client's real client, against a small CA. */
describe('revoking at the CA', () => {
  let server: Server;
  let base: string;
  let answer: { status: number; body?: unknown };
  let key: string;
  let cert: string;

  beforeAll(async () => {
    key = (await acme.crypto.createPrivateEcdsaKey()).toString();
    const [, der] = await acme.crypto.createAlpnCertificate(
      { identifier: { type: 'dns', value: 'example.com' } } as never,
      'key-authorization',
    );
    cert = der.toString();
    server = createServer((req, res) => {
      const send = (status: number, body?: unknown) =>
        res
          .writeHead(status, {
            'content-type': 'application/json',
            'replay-nonce': 'bm9uY2U',
            location: `${base}/account/1`,
          })
          .end(body === undefined ? '' : JSON.stringify(body));
      if (req.url === '/directory') {
        return send(200, {
          newNonce: `${base}/nonce`,
          newAccount: `${base}/account`,
          revokeCert: `${base}/revoke`,
        });
      }
      if (req.url === '/account') return send(201, { status: 'valid' });
      if (req.url === '/revoke') return send(answer.status, answer.body);
      return send(200);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));

  const revoke = () => {
    const config: Record<string, string> = {
      KK_ACME_ACCOUNT_KEY: key,
      KK_ACME_CONTACT_EMAIL: 'ops@example.com',
      KK_ACME_DIRECTORY_URL: `${base}/directory`,
      KK_ACME_AUTH_ZONE_DOMAIN: 'auth.example.com',
    };
    const strategy = new AcmeIssuerStrategy(
      { get: (name: string) => config[name] } as never,
      {} as never,
    );
    return strategy.revoke(cert, 4);
  };

  it('counts a certificate the CA has already revoked as revoked', async () => {
    // Let's Encrypt's text for it: only the type says what happened
    answer = {
      status: 400,
      body: {
        type: 'urn:ietf:params:acme:error:alreadyRevoked',
        detail: 'Unable to revoke :: no certificate with that status',
      },
    };
    await expect(revoke()).resolves.toBeUndefined();
  });

  it('passes on any other refusal', async () => {
    answer = {
      status: 403,
      body: {
        type: 'urn:ietf:params:acme:error:unauthorized',
        detail: 'Unable to revoke :: not yours',
      },
    };
    await expect(revoke()).rejects.toThrow('Unable to revoke :: not yours');
  });
});
