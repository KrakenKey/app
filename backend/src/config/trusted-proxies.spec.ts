import express from 'express';
import request from 'supertest';
import { getTrustedProxies } from './trusted-proxies';

describe('getTrustedProxies', () => {
  it('returns the built-in defaults when the env override is unset', () => {
    const list = getTrustedProxies(undefined);
    // Local/private proxies (Traefik) must always be present…
    expect(list).toEqual(
      expect.arrayContaining(['loopback', 'linklocal', 'uniquelocal']),
    );
    // …alongside Cloudflare edges (spot-check well-known ranges).
    expect(list).toEqual(
      expect.arrayContaining(['104.16.0.0/13', '2606:4700::/32']),
    );
    // And never a bare hop count.
    expect(list.every((e) => typeof e === 'string')).toBe(true);
  });

  it('treats an empty env override as unset', () => {
    expect(getTrustedProxies('')).toEqual(getTrustedProxies(undefined));
    expect(getTrustedProxies(' , ')).toEqual(getTrustedProxies(undefined));
  });

  it('replaces the defaults with the env override when provided', () => {
    const list = getTrustedProxies('loopback, 10.0.0.0/8');
    expect(list).toEqual(['loopback', '10.0.0.0/8']);
  });

  describe('client address behind the default proxies', () => {
    const app = express();
    app.set('trust proxy', getTrustedProxies(undefined));
    app.get('/', (req, res) => {
      res.send(req.ip);
    });
    const clientIp = async (forwardedFor: string) =>
      (await request(app).get('/').set('X-Forwarded-For', forwardedFor)).text;

    it('is the last address that is not a proxy', async () => {
      expect(await clientIp('203.0.113.9, 172.68.1.1')).toBe('203.0.113.9');
      expect(await clientIp('192.0.2.1, 203.0.113.9, 172.68.1.1')).toBe(
        '203.0.113.9',
      );
    });

    it('is the Workers address for a request from a Worker', async () => {
      expect(await clientIp('192.0.2.1, 2a06:98c0:3600::103, 172.68.1.1')).toBe(
        '2a06:98c0:3600::103',
      );
    });
  });
});
