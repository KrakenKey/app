import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as acme from 'acme-client';
import { limitAcmeWaits } from './acme-http';

/** acme-client's real HTTP client against a local server. */
describe('limitAcmeWaits', () => {
  let server: Server;
  let url: string;
  let requests: number;
  let retryAfter: string;

  beforeAll(async () => {
    limitAcmeWaits();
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
