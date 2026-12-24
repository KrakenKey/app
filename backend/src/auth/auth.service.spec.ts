import { mockManager } from '../billing/limits/account-lock.testing';
import { FunnelService } from '../funnel/funnel.service';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { getRepositoryToken } from '@nestjs/typeorm';
import { scryptSync } from 'crypto';
import {
  BadGatewayException,
  InternalServerErrorException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthService, REVOKED_KEY_RETENTION_DAYS } from './auth.service';
import { IsNull } from 'typeorm';
import { UserApiKey } from './entities/user-api-key.entity';
import { ServiceApiKey } from './entities/service-api-key.entity';
import { User } from '../users/entities/user.entity';
import { Domain } from '../domains/entities/domain.entity';
import { TlsCrt } from '../certs/tls/entities/tls-crt.entity';
import { BillingService } from '../billing/billing.service';
import { EmailService } from '../notifications/email.service';
import { ApiKeySecurityService } from './services/api-key-security.service';

const HMAC_SECRET = 'test-hmac-secret';

const CONFIG: Record<string, string> = {
  KK_AUTHENTIK_DOMAIN: 'auth.example.com',
  KK_AUTHENTIK_ENROLLMENT_SLUG: 'krakenkey-enrollment',
  KK_AUTHENTIK_CLIENT_ID: 'krakenkey-backend',
  KK_AUTHENTIK_CLIENT_SECRET: 's3cr3t',
  KK_AUTHENTIK_REDIRECT_URI: 'https://api.example.com/auth/callback',
  KK_AUTHENTIK_ISSUER_URL: 'https://auth.example.com/application/o/krakenkey/',
  KK_HMAC_SECRET: HMAC_SECRET,
};

/** Build a fake JWT with a real base64 payload so handleCallback can decode it. */
const buildIdToken = (payload: object) =>
  `header.${Buffer.from(JSON.stringify(payload)).toString('base64')}.sig`;

describe('AuthService', () => {
  let service: AuthService;
  let module: TestingModule;
  let mockUserApiKeyRepo: {
    create: jest.Mock;
    save: jest.Mock;
    findOne: jest.Mock;
    find: jest.Mock;
    delete: jest.Mock;
    update: jest.Mock;
    count: jest.Mock;
  };
  let mockUserRepo: Record<
    'findOne' | 'findOneBy' | 'create' | 'save' | 'update',
    jest.Mock
  >;
  let mockEmailService: {
    sendWelcome: jest.Mock;
    sendApiKeyExpiredUse: jest.Mock;
  };
  let mockApiKeySecurity: { shouldNotifyExpiredKeyUse: jest.Mock };
  let configGet: jest.Mock;

  beforeEach(async () => {
    mockUserApiKeyRepo = {
      create: jest.fn(),
      save: jest.fn(),
      findOne: jest.fn(),
      find: jest.fn(),
      delete: jest.fn(),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      count: jest.fn().mockResolvedValue(0),
    };
    Object.assign(mockUserApiKeyRepo, {
      manager: mockManager([UserApiKey, mockUserApiKeyRepo]),
    });
    mockUserRepo = {
      findOne: jest.fn(),
      findOneBy: jest.fn(),
      create: jest.fn(),
      save: jest.fn(),
      update: jest.fn(),
    };
    mockEmailService = {
      sendWelcome: jest.fn().mockResolvedValue(undefined),
      sendApiKeyExpiredUse: jest.fn().mockResolvedValue(undefined),
    };
    mockApiKeySecurity = {
      shouldNotifyExpiredKeyUse: jest.fn().mockResolvedValue(true),
    };

    module = await Test.createTestingModule({
      providers: [
        {
          provide: FunnelService,
          useValue: {
            record: jest.fn().mockResolvedValue(undefined),
            markFirst: jest.fn().mockResolvedValue(false),
            isInternalEmail: jest.fn(() => false),
          },
        },
        AuthService,
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, def?: string) => CONFIG[key] ?? def),
          },
        },
        {
          provide: getRepositoryToken(UserApiKey),
          useValue: mockUserApiKeyRepo,
        },
        {
          provide: getRepositoryToken(ServiceApiKey),
          useValue: { findOne: jest.fn(), create: jest.fn(), save: jest.fn() },
        },
        { provide: getRepositoryToken(User), useValue: mockUserRepo },
        { provide: getRepositoryToken(Domain), useValue: { count: jest.fn() } },
        { provide: getRepositoryToken(TlsCrt), useValue: { count: jest.fn() } },
        {
          provide: EmailService,
          useValue: mockEmailService,
        },
        {
          provide: ApiKeySecurityService,
          useValue: mockApiKeySecurity,
        },
        {
          provide: BillingService,
          useValue: {
            resolveUserTier: jest.fn().mockResolvedValue('free'),
            getResourceCountUserIds: jest
              .fn()
              .mockImplementation((uid: string) => Promise.resolve([uid])),
          },
        },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
    configGet = module.get<{ get: jest.Mock }>(ConfigService).get;
  });

  afterEach(() => {
    jest.resetAllMocks();
  });

  // ---------------------------------------------------------------------------
  // getLoginRedirect
  // ---------------------------------------------------------------------------
  describe('getLoginRedirect', () => {
    it('returns a 302 statusCode', () => {
      expect(service.getLoginRedirect().statusCode).toBe(302);
    });

    it('URL targets the configured Authentik domain', () => {
      const { url } = service.getLoginRedirect();
      expect(url).toContain('auth.example.com');
    });

    it('URL includes required OAuth2 query params', () => {
      const parsed = new URL(service.getLoginRedirect().url);
      expect(parsed.searchParams.get('client_id')).toBe('krakenkey-backend');
      expect(parsed.searchParams.get('redirect_uri')).toBe(
        'https://api.example.com/auth/callback',
      );
      expect(parsed.searchParams.get('response_type')).toBe('code');
      expect(parsed.searchParams.get('scope')).toContain('openid');
    });

    it('returns a random state parameter and includes it in the URL', () => {
      const result = service.getLoginRedirect();
      expect(result.state).toBeDefined();
      expect(result.state).toHaveLength(64); // 32 bytes hex
      const parsed = new URL(result.url);
      expect(parsed.searchParams.get('state')).toBe(result.state);
    });

    it('generates a unique state on each call', () => {
      const { state: s1 } = service.getLoginRedirect();
      const { state: s2 } = service.getLoginRedirect();
      expect(s1).not.toBe(s2);
    });

    describe('with source=microsoft', () => {
      it('starts at the Microsoft login flow on the Authentik domain', () => {
        const parsed = new URL(service.getLoginRedirect('microsoft').url);
        expect(parsed.origin).toBe('https://auth.example.com');
        expect(parsed.pathname).toBe('/if/flow/krakenkey-microsoft-login/');
      });

      it('continues to the same OAuth authorize request as a relative next', () => {
        const result = service.getLoginRedirect('microsoft');
        const next = new URL(result.url).searchParams.get('next') as string;
        expect(next.startsWith('/application/o/authorize/?')).toBe(true);
        const authorize = new URL(next, 'https://auth.example.com');
        expect(authorize.searchParams.get('client_id')).toBe(
          'krakenkey-backend',
        );
        expect(authorize.searchParams.get('redirect_uri')).toBe(
          'https://api.example.com/auth/callback',
        );
        expect(authorize.searchParams.get('response_type')).toBe('code');
        expect(authorize.searchParams.get('state')).toBe(result.state);
      });

      it('returns a fresh state and a 302', () => {
        const a = service.getLoginRedirect('microsoft');
        const b = service.getLoginRedirect('microsoft');
        expect(a.statusCode).toBe(302);
        expect(a.state).toHaveLength(64);
        expect(a.state).not.toBe(b.state);
      });
    });
  });

  // ---------------------------------------------------------------------------
  // getConnectRedirect
  // ---------------------------------------------------------------------------
  describe('getConnectRedirect', () => {
    it('asks for the existing account first, then goes to the Microsoft source', () => {
      const result = service.getConnectRedirect('microsoft');
      const parsed = new URL(result.url);
      expect(result.statusCode).toBe(302);
      expect(parsed.origin).toBe('https://auth.example.com');
      expect(parsed.pathname).toBe('/if/flow/krakenkey-authentication/');
      expect(parsed.searchParams.get('next')).toBe(
        '/source/oauth/login/microsoft/',
      );
    });
  });

  // ---------------------------------------------------------------------------
  // getRegisterRedirect
  // ---------------------------------------------------------------------------
  describe('getRegisterRedirect', () => {
    it('returns a 302 statusCode', () => {
      expect(service.getRegisterRedirect().statusCode).toBe(302);
    });

    it('URL points to the enrollment flow slug', () => {
      const { url } = service.getRegisterRedirect();
      expect(url).toContain('/if/flow/krakenkey-enrollment/');
    });

    it('URL encodes the OAuth authorize path in the next param', () => {
      const { url } = service.getRegisterRedirect();
      const next = decodeURIComponent(url.split('next=')[1]);
      expect(next).toContain('/application/o/authorize/');
      expect(next).toContain('client_id=krakenkey-backend');
    });

    it('returns a random state and includes it in the encoded OAuth URL', () => {
      const result = service.getRegisterRedirect();
      expect(result.state).toBeDefined();
      expect(result.state).toHaveLength(64);
      const next = decodeURIComponent(result.url.split('next=')[1]);
      expect(next).toContain(`state=${result.state}`);
    });
  });

  // ---------------------------------------------------------------------------
  // getLogoutUrl
  // ---------------------------------------------------------------------------
  describe('getLogoutUrl', () => {
    const withConfig = (overrides: Record<string, string | undefined>) => {
      const merged: Record<string, string | undefined> = {
        ...CONFIG,
        ...overrides,
      };
      configGet.mockImplementation((key: string) => merged[key]);
    };

    it('returns the provider end-session endpoint under the issuer URL', () => {
      expect(service.getLogoutUrl().url).toBe(
        'https://auth.example.com/application/o/krakenkey/end-session/',
      );
    });

    it('adds the trailing slash when the issuer URL has none', () => {
      withConfig({
        KK_AUTHENTIK_ISSUER_URL:
          'https://auth.example.com/application/o/krakenkey',
      });
      expect(service.getLogoutUrl().url).toBe(
        'https://auth.example.com/application/o/krakenkey/end-session/',
      );
    });

    it('uses the origin of the OAuth redirect URI as the post-logout redirect', () => {
      withConfig({
        KK_AUTHENTIK_REDIRECT_URI: 'https://app.example.com/auth/callback',
      });
      expect(service.getLogoutUrl().postLogoutRedirectUri).toBe(
        'https://app.example.com',
      );
    });

    it('does not put a token or state in the URL', () => {
      const parsed = new URL(service.getLogoutUrl().url);
      expect(parsed.search).toBe('');
    });

    it.each(['KK_AUTHENTIK_ISSUER_URL', 'KK_AUTHENTIK_REDIRECT_URI'])(
      'throws when %s is missing',
      (key) => {
        withConfig({ [key]: undefined });
        expect(() => service.getLogoutUrl()).toThrow(
          InternalServerErrorException,
        );
      },
    );

    it('throws when the redirect URI is not a valid URL', () => {
      withConfig({ KK_AUTHENTIK_REDIRECT_URI: 'not a url' });
      expect(() => service.getLogoutUrl()).toThrow(
        InternalServerErrorException,
      );
    });
  });

  // ---------------------------------------------------------------------------
  // handleCallback
  // ---------------------------------------------------------------------------
  describe('handleCallback', () => {
    const validState = 'a'.repeat(64);

    it('POSTs the auth code to the Authentik token endpoint', async () => {
      const tokens = {
        access_token: 'at',
        token_type: 'Bearer',
        expires_in: 3600,
      };
      global.fetch = jest
        .fn()
        .mockResolvedValue({ ok: true, json: async () => tokens });

      await service.handleCallback('auth-code-abc', validState, validState);

      const [url, init] = (global.fetch as jest.Mock).mock.calls[0] as [
        string,
        RequestInit,
      ];
      expect(url).toContain('auth.example.com');
      expect(url).toContain('/application/o/token/');
      expect(init.body!.toString()).toContain('code=auth-code-abc');
    });

    it('returns the tokens from Authentik', async () => {
      const tokens = {
        access_token: 'at',
        token_type: 'Bearer',
        expires_in: 3600,
      };
      global.fetch = jest
        .fn()
        .mockResolvedValue({ ok: true, json: async () => tokens });

      const result = await service.handleCallback(
        'code',
        validState,
        validState,
      );
      expect(result).toEqual(tokens);
    });

    it('provisions a new user when id_token is present and user does not exist', async () => {
      const payload = {
        sub: 'sub-123',
        preferred_username: 'alice',
        email: 'alice@example.com',
        groups: ['users'],
      };
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          access_token: 'at',
          id_token: buildIdToken(payload),
        }),
      });
      mockUserRepo.findOne.mockResolvedValue(null);
      const newUser = {
        id: payload.sub,
        username: payload.preferred_username,
        email: payload.email,
      };
      mockUserRepo.create.mockReturnValue(newUser);
      mockUserRepo.save.mockResolvedValue(newUser);

      await service.handleCallback('code', validState, validState);

      expect(mockUserRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'sub-123',
          username: 'alice',
          email: 'alice@example.com',
          isInternal: false,
        }),
      );
      expect(mockUserRepo.save).toHaveBeenCalled();
      expect(module.get(FunnelService).record).toHaveBeenCalledWith(
        'account.signed_up',
        'sub-123',
        {},
        { user: newUser },
      );
    });

    describe('signup source', () => {
      const login = async (state: string, cookie: string) => {
        global.fetch = jest.fn().mockResolvedValue({
          ok: true,
          json: async () => ({
            access_token: 'at',
            id_token: buildIdToken({
              sub: 'sub-123',
              preferred_username: 'alice',
              email: 'alice@example.com',
            }),
          }),
        });
        mockUserRepo.findOne.mockResolvedValue(null);
        mockUserRepo.create.mockImplementation((u: object) => u);
        await service.handleCallback('code', state, cookie);
      };

      it.each(['register', 'login', 'microsoft'])(
        'carries ref through the OAuth state to the new account (%s)',
        async (via) => {
          const { url, state: cookie } =
            via === 'register'
              ? service.getRegisterRedirect('Reddit/SC081 post')
              : service.getLoginRedirect(
                  via === 'microsoft' ? 'microsoft' : undefined,
                  'Reddit/SC081 post',
                );
          // Authentik follows `next`, then returns the state unchanged
          const next = new URL(url).searchParams.get('next');
          const returned = new URL(
            next ?? url,
            'https://auth.example.com',
          ).searchParams.get('state')!;

          expect(cookie).toHaveLength(64); // the cookie holds no source
          expect(returned).toBe(`${cookie}.reddit/sc081-post`);

          await login(returned, cookie);
          expect(mockUserRepo.create).toHaveBeenCalledWith(
            expect.objectContaining({ signupSource: 'reddit/sc081-post' }),
          );
        },
      );

      it('is null without a ref', async () => {
        await login(validState, validState);
        expect(mockUserRepo.create).toHaveBeenCalledWith(
          expect.objectContaining({ signupSource: null }),
        );
      });

      it('cleans a source edited on the way back', async () => {
        await login(`${validState}.<b>X</b>${'y'.repeat(300)}`, validState);
        const { signupSource } = mockUserRepo.create.mock.calls.at(-1)[0];
        expect(signupSource).toMatch(/^[a-z0-9._/-]{1,64}$/);
      });

      it('still refuses a state whose nonce does not match', async () => {
        for (const state of [`${'b'.repeat(64)}.reddit`, '.reddit', '.']) {
          await expect(
            service.handleCallback('code', state, validState),
          ).rejects.toThrow(UnauthorizedException);
        }
        // ?state=a&state=b arrives as an array
        await expect(
          service.handleCallback(
            'code',
            [validState] as unknown as string,
            validState,
          ),
        ).rejects.toThrow(UnauthorizedException);
      });
    });

    it('skips user creation when the user already exists', async () => {
      const payload = {
        sub: 'sub-123',
        preferred_username: 'alice',
        email: 'alice@example.com',
      };
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          access_token: 'at',
          id_token: buildIdToken(payload),
        }),
      });
      mockUserRepo.findOne.mockResolvedValue({ id: 'sub-123' });

      await service.handleCallback('code', validState, validState);

      expect(mockUserRepo.create).not.toHaveBeenCalled();
      expect(mockUserRepo.save).not.toHaveBeenCalled();
    });

    it('skips user provisioning when no id_token is returned', async () => {
      const tokens = {
        access_token: 'at',
        token_type: 'Bearer',
        expires_in: 3600,
      };
      global.fetch = jest
        .fn()
        .mockResolvedValue({ ok: true, json: async () => tokens });

      const result = await service.handleCallback(
        'code',
        validState,
        validState,
      );

      expect(result).toEqual(tokens);
      expect(mockUserRepo.findOne).not.toHaveBeenCalled();
    });

    it('answers 401 when the code expired or was already used', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: async () => '{"error":"invalid_grant"}',
      });

      await expect(
        service.handleCallback('bad-code', validState, validState),
      ).rejects.toThrow(UnauthorizedException);
    });

    it.each([
      ['our client is refused', 400, '{"error":"invalid_client"}'],
      ['Authentik is down', 503, 'upstream authentik-server:9000 refused'],
    ])('answers 502 without the details when %s', async (_, status, body) => {
      global.fetch = jest
        .fn()
        .mockResolvedValue({ ok: false, status, text: async () => body });

      const error = await service
        .handleCallback('code', validState, validState)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(BadGatewayException);
      expect((error as Error).message).not.toContain(body);
    });

    it('throws UnauthorizedException when state is missing from cookie', async () => {
      await expect(
        service.handleCallback('code', validState, undefined),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('throws UnauthorizedException when state does not match cookie', async () => {
      await expect(
        service.handleCallback('code', validState, 'b'.repeat(64)),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('throws UnauthorizedException when state query param is empty', async () => {
      await expect(
        service.handleCallback('code', '', validState),
      ).rejects.toThrow(UnauthorizedException);
    });
  });

  // ---------------------------------------------------------------------------
  // createApiKey
  // ---------------------------------------------------------------------------
  describe('createApiKey', () => {
    it('returns a raw key with the kk_ prefix', async () => {
      const mockKey = { id: 'uuid-1', name: 'My Key', hash: 'h' };
      mockUserApiKeyRepo.create.mockReturnValue(mockKey);
      mockUserApiKeyRepo.save.mockResolvedValue(mockKey);

      const result = await service.createApiKey('user-1', 'My Key');
      expect(result.apiKey).toMatch(/^kk_/);
      expect(module.get(FunnelService).record).toHaveBeenCalledWith(
        'api_key.created',
        'user-1',
      );
    });

    it('stores the scrypt hash, not the raw key', async () => {
      let capturedHash = '';
      mockUserApiKeyRepo.create.mockImplementation(
        ({ hash }: { hash: string }) => {
          capturedHash = hash;
          return { id: 'uuid-1', name: 'k', hash };
        },
      );
      mockUserApiKeyRepo.save.mockResolvedValue({});

      const result = await service.createApiKey('user-1', 'k');
      const expectedHash = scryptSync(result.apiKey, HMAC_SECRET, 64).toString(
        'hex',
      );
      expect(capturedHash).toBe(expectedHash);
    });

    it('does not include the hash in the returned object', async () => {
      const mockKey = { id: 'uuid-1', name: 'k', hash: 'stored-hash' };
      mockUserApiKeyRepo.create.mockReturnValue(mockKey);
      mockUserApiKeyRepo.save.mockResolvedValue(mockKey);

      const result = await service.createApiKey('user-1', 'k');
      expect((result as unknown as { hash?: string }).hash).toBeUndefined();
    });

    it('returns the id and name from the saved entity', async () => {
      const mockKey = { id: 'uuid-abc', name: 'prod-key', hash: 'h' };
      mockUserApiKeyRepo.create.mockReturnValue(mockKey);
      mockUserApiKeyRepo.save.mockResolvedValue(mockKey);

      const result = await service.createApiKey('user-1', 'prod-key');
      expect(result.id).toBe('uuid-abc');
      expect(result.name).toBe('prod-key');
    });
  });

  // ---------------------------------------------------------------------------
  // validateApiKey
  // ---------------------------------------------------------------------------
  describe('hashApiKey', () => {
    it('gives the scrypt hash that is stored', async () => {
      expect(await service.hashApiKey('kk_raw')).toBe(
        scryptSync('kk_raw', HMAC_SECRET, 64).toString('hex'),
      );
    });
  });

  describe('findApiKeyOwner', () => {
    it('looks up the hash and returns the owner', async () => {
      mockUserApiKeyRepo.findOne.mockResolvedValue({
        id: 'key-1',
        userId: 'user-1',
        expiresAt: null,
        revokedAt: null,
        allowedIps: [],
      });

      const owner = await service.findApiKeyOwner('hash-of-kk_raw');

      expect(mockUserApiKeyRepo.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ where: { hash: 'hash-of-kk_raw' } }),
      );
      expect(owner).toEqual({
        userId: 'user-1',
        expiresAt: null,
        allowedIps: null,
        connectorId: null,
      });
    });

    it('returns the connector a key was issued to', async () => {
      mockUserApiKeyRepo.findOne.mockResolvedValue({
        id: 'key-1',
        userId: 'user-1',
        expiresAt: new Date(Date.now() + 60_000),
        revokedAt: null,
        connectorId: 'c1',
      });
      expect(await service.findApiKeyOwner('hash-of-kk_raw')).toMatchObject({
        userId: 'user-1',
        connectorId: 'c1',
      });
    });

    it('returns null for unknown, revoked and expired keys', async () => {
      mockUserApiKeyRepo.findOne.mockResolvedValueOnce(null);
      expect(await service.findApiKeyOwner('hash-of-kk_unknown')).toBeNull();

      mockUserApiKeyRepo.findOne.mockResolvedValueOnce({
        id: 'key-1',
        userId: 'user-1',
        revokedAt: new Date(Date.now() - 1000),
      });
      expect(await service.findApiKeyOwner('hash-of-kk_revoked')).toBeNull();

      mockUserApiKeyRepo.findOne.mockResolvedValueOnce({
        id: 'key-1',
        userId: 'user-1',
        expiresAt: new Date(Date.now() - 1000),
      });
      expect(await service.findApiKeyOwner('hash-of-kk_expired')).toBeNull();
    });

    it('has no side effects', async () => {
      mockUserApiKeyRepo.findOne.mockResolvedValue({
        id: 'key-1',
        userId: 'user-1',
        source: null,
        expiresAt: new Date(Date.now() - 1000),
        user: { id: 'user-1', email: 'a@example.com' },
      });

      await service.findApiKeyOwner('hash-of-kk_expired');

      expect(mockUserApiKeyRepo.update).not.toHaveBeenCalled();
      expect(mockEmailService.sendApiKeyExpiredUse).not.toHaveBeenCalled();
    });
  });

  describe('validateApiKey', () => {
    it('uses the hash it is given', async () => {
      mockUserApiKeyRepo.findOne.mockResolvedValue(null);
      await service.validateApiKey('kk_raw', { hash: 'known-hash' });
      expect(mockUserApiKeyRepo.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ where: { hash: 'known-hash' } }),
      );
    });

    it('looks up the scrypt hash of the raw key', async () => {
      mockUserApiKeyRepo.findOne.mockResolvedValue(null);
      const rawKey = 'kk_test_raw_key';

      await service.validateApiKey(rawKey);

      const expectedHash = scryptSync(rawKey, HMAC_SECRET, 64).toString('hex');
      expect(mockUserApiKeyRepo.findOne).toHaveBeenCalledWith({
        where: { hash: expectedHash },
        relations: ['user'],
      });
    });

    it('returns the record when the hash matches', async () => {
      const record = { id: 'key-1', hash: 'h', user: { id: 'user-1' } };
      mockUserApiKeyRepo.findOne.mockResolvedValue(record);

      expect(await service.validateApiKey('kk_raw')).toBe(record);
    });

    it('returns null for a revoked key without recording use', async () => {
      mockUserApiKeyRepo.findOne.mockResolvedValue({
        id: 'key-1',
        hash: 'h',
        revokedAt: new Date(Date.now() - 1000),
        user: { id: 'user-1' },
      });

      expect(
        await service.validateApiKey('kk_revoked', { ip: '10.0.0.1' }),
      ).toBeNull();
      expect(mockUserApiKeyRepo.update).not.toHaveBeenCalled();
    });

    it('records lastUsedAt and lastUsedIp on success', async () => {
      mockUserApiKeyRepo.findOne.mockResolvedValue({
        id: 'key-1',
        hash: 'h',
        lastUsedAt: null,
        user: { id: 'user-1' },
      });

      await service.validateApiKey('kk_raw', { ip: '10.0.0.1' });

      expect(mockUserApiKeyRepo.update).toHaveBeenCalledWith('key-1', {
        lastUsedAt: expect.any(Date),
        lastUsedIp: '10.0.0.1',
      });
    });

    it('skips the write for a repeat use from the same IP within a minute', async () => {
      mockUserApiKeyRepo.findOne.mockResolvedValue({
        id: 'key-1',
        hash: 'h',
        lastUsedAt: new Date(Date.now() - 10_000),
        lastUsedIp: '10.0.0.1',
        user: { id: 'user-1' },
      });

      await service.validateApiKey('kk_raw', { ip: '10.0.0.1' });

      expect(mockUserApiKeyRepo.update).not.toHaveBeenCalled();
    });

    it('writes again within a minute when the IP changes', async () => {
      mockUserApiKeyRepo.findOne.mockResolvedValue({
        id: 'key-1',
        hash: 'h',
        lastUsedAt: new Date(Date.now() - 10_000),
        lastUsedIp: '10.0.0.1',
        user: { id: 'user-1' },
      });

      await service.validateApiKey('kk_raw', { ip: '10.0.0.2' });

      expect(mockUserApiKeyRepo.update).toHaveBeenCalledWith('key-1', {
        lastUsedAt: expect.any(Date),
        lastUsedIp: '10.0.0.2',
      });
    });

    it('still authenticates when recording use fails', async () => {
      const record = { id: 'key-1', hash: 'h', user: { id: 'user-1' } };
      mockUserApiKeyRepo.findOne.mockResolvedValue(record);
      mockUserApiKeyRepo.update.mockRejectedValue(new Error('db down'));

      expect(await service.validateApiKey('kk_raw', { ip: '10.0.0.1' })).toBe(
        record,
      );
    });

    it('returns null when no matching key is found', async () => {
      mockUserApiKeyRepo.findOne.mockResolvedValue(null);

      expect(await service.validateApiKey('kk_nonexistent')).toBeNull();
    });

    it('returns null for an expired key and notifies the owner', async () => {
      const record = {
        id: 'key-1',
        name: 'ci-deploy',
        hash: 'h',
        expiresAt: new Date(Date.now() - 1000),
        user: { id: 'user-1', username: 'luke', email: 'luke@example.com' },
      };
      mockUserApiKeyRepo.findOne.mockResolvedValue(record);

      expect(
        await service.validateApiKey('kk_expired', { ip: '10.0.0.1' }),
      ).toBeNull();
      expect(mockApiKeySecurity.shouldNotifyExpiredKeyUse).toHaveBeenCalledWith(
        'key-1',
      );
      expect(mockEmailService.sendApiKeyExpiredUse).toHaveBeenCalledWith({
        userId: 'user-1',
        username: 'luke',
        email: 'luke@example.com',
        keyId: 'key-1',
        keyName: 'ci-deploy',
        ip: '10.0.0.1',
      });
    });

    it('rate-limits expired-key notifications via the security service', async () => {
      mockApiKeySecurity.shouldNotifyExpiredKeyUse.mockResolvedValue(false);
      mockUserApiKeyRepo.findOne.mockResolvedValue({
        id: 'key-1',
        name: 'ci-deploy',
        hash: 'h',
        expiresAt: new Date(Date.now() - 1000),
        user: { id: 'user-1', username: 'luke', email: 'luke@example.com' },
      });

      expect(await service.validateApiKey('kk_expired')).toBeNull();
      expect(mockEmailService.sendApiKeyExpiredUse).not.toHaveBeenCalled();
    });

    it('still returns null when the expired-key notification fails', async () => {
      mockApiKeySecurity.shouldNotifyExpiredKeyUse.mockRejectedValue(
        new Error('redis down'),
      );
      mockUserApiKeyRepo.findOne.mockResolvedValue({
        id: 'key-1',
        name: 'ci-deploy',
        hash: 'h',
        expiresAt: new Date(Date.now() - 1000),
        user: { id: 'user-1', username: 'luke', email: 'luke@example.com' },
      });

      expect(await service.validateApiKey('kk_expired')).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // createApiKey with expiresAt
  // ---------------------------------------------------------------------------
  describe('createApiKey with expiresAt', () => {
    it('stores expiresAt when provided', async () => {
      const mockKey = { id: 'uuid-1', name: 'k', hash: 'h' };
      mockUserApiKeyRepo.create.mockReturnValue(mockKey);
      mockUserApiKeyRepo.save.mockResolvedValue(mockKey);

      await service.createApiKey('user-1', 'k', '2027-01-01T00:00:00.000Z');

      expect(mockUserApiKeyRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          expiresAt: new Date('2027-01-01T00:00:00.000Z'),
        }),
      );
    });

    it('does not set expiresAt when not provided', async () => {
      const mockKey = { id: 'uuid-1', name: 'k', hash: 'h' };
      mockUserApiKeyRepo.create.mockReturnValue(mockKey);
      mockUserApiKeyRepo.save.mockResolvedValue(mockKey);

      await service.createApiKey('user-1', 'k');

      const createArg = mockUserApiKeyRepo.create.mock.calls[0][0];
      expect(createArg).not.toHaveProperty('expiresAt');
    });
  });

  // ---------------------------------------------------------------------------
  // listApiKeys
  // ---------------------------------------------------------------------------
  describe('listApiKeys', () => {
    const select = [
      'id',
      'name',
      'createdAt',
      'expiresAt',
      'revokedAt',
      'lastUsedAt',
      'lastUsedIp',
      'scopes',
      'allowedDomainIds',
      'allowedCertIds',
      'allowedIps',
    ];

    it('returns active keys for the user with ISO string dates', async () => {
      const keys = [
        {
          id: 'k1',
          name: 'key1',
          createdAt: new Date('2026-01-01'),
          expiresAt: null,
          revokedAt: null,
          lastUsedAt: new Date('2026-03-01'),
          lastUsedIp: '10.0.0.1',
          scopes: ['certs:read'],
          allowedDomainIds: ['d1'],
          allowedCertIds: [7],
          allowedIps: ['10.0.0.0/8'],
        },
        {
          id: 'k2',
          name: 'key2',
          createdAt: new Date('2026-02-01'),
          expiresAt: new Date('2027-01-01'),
          revokedAt: null,
          lastUsedAt: null,
          lastUsedIp: null,
        },
      ];
      mockUserApiKeyRepo.find.mockResolvedValue(keys);

      const result = await service.listApiKeys('user-1');

      expect(mockUserApiKeyRepo.find).toHaveBeenCalledWith({
        where: { userId: 'user-1', revokedAt: IsNull(), source: IsNull() },
        order: { createdAt: 'DESC' },
        select,
      });
      expect(result).toEqual([
        {
          id: 'k1',
          name: 'key1',
          createdAt: '2026-01-01T00:00:00.000Z',
          expiresAt: null,
          revokedAt: null,
          lastUsedAt: '2026-03-01T00:00:00.000Z',
          lastUsedIp: '10.0.0.1',
          scopes: ['certs:read'],
          allowedDomainIds: ['d1'],
          allowedCertIds: [7],
          allowedIps: ['10.0.0.0/8'],
        },
        {
          id: 'k2',
          name: 'key2',
          createdAt: '2026-02-01T00:00:00.000Z',
          expiresAt: '2027-01-01T00:00:00.000Z',
          revokedAt: null,
          lastUsedAt: null,
          lastUsedIp: null,
          scopes: null,
          allowedDomainIds: null,
          allowedCertIds: null,
          allowedIps: null,
        },
      ]);
    });

    it('adds recently revoked keys with includeRevoked', async () => {
      mockUserApiKeyRepo.find.mockResolvedValue([
        {
          id: 'k1',
          name: 'key1',
          createdAt: new Date('2026-01-01'),
          expiresAt: null,
          revokedAt: new Date('2026-02-01'),
          lastUsedAt: null,
          lastUsedIp: null,
        },
      ]);

      const result = await service.listApiKeys('user-1', {
        includeRevoked: true,
      });

      const { where } = mockUserApiKeyRepo.find.mock.calls[0][0];
      expect(where).toEqual([
        { userId: 'user-1', revokedAt: IsNull(), source: IsNull() },
        {
          userId: 'user-1',
          revokedAt: expect.anything(),
          source: IsNull(),
        },
      ]);
      const cutoff = (where[1].revokedAt as { value: Date }).value;
      const days = (Date.now() - cutoff.getTime()) / 86_400_000;
      expect(Math.round(days)).toBe(REVOKED_KEY_RETENTION_DAYS);
      expect(result[0].revokedAt).toBe('2026-02-01T00:00:00.000Z');
    });

    it('returns empty array when user has no keys', async () => {
      mockUserApiKeyRepo.find.mockResolvedValue([]);
      const result = await service.listApiKeys('user-1');
      expect(result).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  // revokeApiKey
  // ---------------------------------------------------------------------------
  describe('revokeApiKey', () => {
    it('sets revokedAt on an active key owned by the user', async () => {
      mockUserApiKeyRepo.update.mockResolvedValue({ affected: 1 });
      await expect(
        service.revokeApiKey('user-1', 'key-1'),
      ).resolves.toBeUndefined();
      expect(mockUserApiKeyRepo.update).toHaveBeenCalledWith(
        { id: 'key-1', userId: 'user-1', revokedAt: IsNull() },
        { revokedAt: expect.any(Date) },
      );
      expect(mockUserApiKeyRepo.delete).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when key does not exist', async () => {
      mockUserApiKeyRepo.update.mockResolvedValue({ affected: 0 });
      await expect(
        service.revokeApiKey('user-1', 'nonexistent'),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException when key belongs to another user or is already revoked', async () => {
      mockUserApiKeyRepo.update.mockResolvedValue({ affected: 0 });
      await expect(
        service.revokeApiKey('user-2', 'key-of-user-1'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ---------------------------------------------------------------------------
  // purgeRevokedApiKeys
  // ---------------------------------------------------------------------------
  describe('purgeRevokedApiKeys', () => {
    it('deletes keys revoked before the retention cutoff', async () => {
      mockUserApiKeyRepo.delete.mockResolvedValue({ affected: 2 });

      await service.purgeRevokedApiKeys();

      const arg = mockUserApiKeyRepo.delete.mock.calls[0][0];
      const cutoff = (arg.revokedAt as { value: Date }).value;
      const days = (Date.now() - cutoff.getTime()) / 86_400_000;
      expect(Math.round(days)).toBe(REVOKED_KEY_RETENTION_DAYS);
    });
  });

  // ---------------------------------------------------------------------------
  // updateProfile / confirmAutoRenewal
  // ---------------------------------------------------------------------------
  // Both write only their own columns. Saving the loaded user would write
  // back a milestone that was set after it was loaded.
  describe('profile writes', () => {
    beforeEach(() => {
      mockUserRepo.findOneBy.mockResolvedValue({
        id: 'user-1',
        displayName: null,
        notificationPreferences: { cert_issued: false },
        firstDomainAddedAt: null,
      });
      jest
        .spyOn(service, 'getFullProfile')
        .mockResolvedValue({ id: 'user-1' } as never);
    });

    it('updates only the profile fields that were sent', async () => {
      await service.updateProfile('user-1', {
        displayName: 'Jo',
        notificationPreferences: { cert_renewed: false },
      });
      expect(mockUserRepo.update).toHaveBeenCalledWith('user-1', {
        displayName: 'Jo',
        notificationPreferences: { cert_issued: false, cert_renewed: false },
      });
      expect(mockUserRepo.save).not.toHaveBeenCalled();
    });

    it('writes nothing when no field was sent', async () => {
      await expect(service.updateProfile('user-1', {})).resolves.toEqual({
        id: 'user-1',
      });
      expect(mockUserRepo.update).not.toHaveBeenCalled();
    });

    it('updates only the auto-renewal columns on confirmation', async () => {
      const { confirmedAt } = await service.confirmAutoRenewal('user-1');
      expect(mockUserRepo.update).toHaveBeenCalledWith('user-1', {
        autoRenewalConfirmedAt: new Date(confirmedAt),
        autoRenewalReminderSentAt: null,
      });
      expect(mockUserRepo.save).not.toHaveBeenCalled();
    });
  });
});
