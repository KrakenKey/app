import { Controller, Get, INestApplication, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { JwksClient } from 'jwks-rsa';
import { generateKeyPairSync } from 'node:crypto';
import * as jwt from 'jsonwebtoken';
import request from 'supertest';
import type { App } from 'supertest/types';
import { HttpExceptionFilter } from '../../filters/http-exception.filter';
import { MetricsService } from '../../metrics/metrics.service';
import { AuthService } from '../auth.service';
import { JwtOrApiKeyGuard } from '../guards/jwt-or-api-key.guard';
import { ServiceOrUserKeyGuard } from '../guards/service-or-user-key.guard';
import { ApiKeyStrategy } from '../strategies/api-key.strategy';
import { JwtStrategy } from '../strategies/jwt.strategy';
import { ServiceKeyStrategy } from '../strategies/service-key.strategy';
import { ApiKeySecurityService } from './api-key-security.service';
import {
  SESSION_KEYS_FRESH_MS,
  SESSION_KEYS_MAX_AGE_MS,
  SESSION_KEYS_RETRY_MS,
  SessionKeysService,
  signingKeyId,
  SignInUnavailableError,
} from './session-keys.service';

const ISSUER = 'https://auth.test/application/o/krakenkey/';
const config = new ConfigService({ KK_AUTHENTIK_ISSUER_URL: ISSUER });
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const PEM = publicKey.export({ type: 'spki', format: 'pem' });
const published = (...kids: string[]) =>
  kids.map((kid) => ({ kid, getPublicKey: () => PEM })) as never;
const sign = (kid: string) =>
  jwt.sign({ sub: 'user-1' }, privateKey, {
    algorithm: 'RS256',
    keyid: kid,
    issuer: ISSUER,
    expiresIn: 300,
  });

let fetchKeys: jest.SpyInstance;
beforeEach(() => {
  fetchKeys = jest
    .spyOn(JwksClient.prototype, 'getSigningKeys')
    .mockResolvedValue(published('a'));
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('SessionKeysService', () => {
  beforeEach(() => jest.useFakeTimers());

  it('fetches once for requests at the same time, and again after a while', async () => {
    const keys = new SessionKeysService(config);
    await expect(
      Promise.all([keys.get('a'), keys.get('a'), keys.get('a')]),
    ).resolves.toEqual([PEM, PEM, PEM]);
    await keys.get('a');
    expect(fetchKeys).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(SESSION_KEYS_FRESH_MS);
    await keys.get('a');
    expect(fetchKeys).toHaveBeenCalledTimes(2);
  });

  it('drops a key that is no longer published, and finds a new one', async () => {
    const keys = new SessionKeysService(config);
    await keys.get('a');
    fetchKeys.mockResolvedValue(published('b'));
    jest.advanceTimersByTime(SESSION_KEYS_RETRY_MS);
    await expect(keys.get('b')).resolves.toBe(PEM);
    await expect(keys.get('a')).resolves.toBeNull();
  });

  it('asks at most once per interval, however many unknown ids arrive', async () => {
    const keys = new SessionKeysService(config);
    for (let i = 0; i < 50; i++) {
      await expect(keys.get(`junk-${i}`)).resolves.toBeNull();
    }
    expect(fetchKeys).toHaveBeenCalledTimes(1);
    await expect(keys.get('a')).resolves.toBe(PEM);
  });

  it('keeps the last known keys during an outage, for a day', async () => {
    const keys = new SessionKeysService(config);
    await keys.get('a');
    fetchKeys.mockRejectedValue(new Error('connect ECONNREFUSED'));

    jest.advanceTimersByTime(SESSION_KEYS_FRESH_MS);
    await expect(keys.get('a')).resolves.toBe(PEM);
    await expect(keys.get('a')).resolves.toBe(PEM);
    expect(fetchKeys).toHaveBeenCalledTimes(2);

    jest.advanceTimersByTime(SESSION_KEYS_MAX_AGE_MS);
    await expect(keys.get('a')).rejects.toThrow(SignInUnavailableError);
  });

  it("says so when it can't know a key, and recovers", async () => {
    fetchKeys.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    const keys = new SessionKeysService(config);
    await expect(keys.get('a')).rejects.toThrow(SignInUnavailableError);
    jest.advanceTimersByTime(SESSION_KEYS_RETRY_MS);
    await expect(keys.get('a')).resolves.toBe(PEM);
  });
});

describe('signingKeyId', () => {
  it.each(['', 'a.b.c', 'not-a-jwt', `${btoa('{x')}.${btoa('{}')}.c2ln`])(
    'is null for %p',
    (token) => expect(signingKeyId(token)).toBeNull(),
  );

  it('is null for another algorithm', () => {
    const token = jwt.sign({}, 'secret', { keyid: 'a' });
    expect(signingKeyId(token)).toBeNull();
  });
});

describe('a session while the sign-in service is down', () => {
  @Controller()
  class TestController {
    @Get('user')
    @UseGuards(JwtOrApiKeyGuard)
    user() {
      return 'ok';
    }

    @Get('probe')
    @UseGuards(ServiceOrUserKeyGuard)
    probe() {
      return 'ok';
    }
  }

  let app: INestApplication<App>;
  const status = async (path: string, token: string) =>
    (
      await request(app.getHttpServer())
        .get(path)
        .set('Authorization', `Bearer ${token}`)
    ).status;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      controllers: [TestController],
      providers: [
        // Neither key strategy accepts a session, as in the app
        ApiKeyStrategy,
        ServiceKeyStrategy,
        { provide: AuthService, useValue: {} },
        { provide: ApiKeySecurityService, useValue: {} },
        JwtStrategy,
        SessionKeysService,
        { provide: ConfigService, useValue: config },
        {
          provide: MetricsService,
          useValue: { authTotal: { inc: jest.fn() } },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useLogger(false);
    await app.init();
  });
  afterEach(() => app.close());

  it.each(['/user', '/probe'])('%s gives 503, not 401', async (path) => {
    fetchKeys.mockRejectedValue(new Error('connect ECONNREFUSED'));
    const res = await request(app.getHttpServer())
      .get(path)
      .set('Authorization', `Bearer ${sign('a')}`)
      .expect(503);
    expect(res.headers['retry-after']).toBeDefined();
    expect(await status(path, 'junk')).toBe(401);
  });

  it.each(['/user', '/probe'])('%s works again afterwards', async (path) => {
    expect(await status(path, sign('a'))).toBe(200);
    expect(await status(path, sign('unknown'))).toBe(401);
  });
});
