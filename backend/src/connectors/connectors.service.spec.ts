import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { generateKeyPairSync, sign } from 'node:crypto';
import { ConnectorsService } from './connectors.service';
import { PlanLimitsService } from '../billing/limits/plan-limits.service';
import {
  rotateMessage,
  rotateMessageFor,
  tokenMessage,
  tokenMessageFor,
} from './connector-crypto';

const ID = '3f1c2b9e-1111-4111-8111-111111111111';

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const x = publicKey.export({ format: 'jwk' }).x!;
  return {
    privateKey,
    publicB64: Buffer.from(x, 'base64url').toString('base64'),
  };
}

const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const NONCE = 'AAAAAAAAAAAAAAAAAAAAAA';

function signed(
  key: ReturnType<typeof keyPair>,
  over: { connectorId?: string; timestamp?: string; nonce?: string } = {},
) {
  const connectorId = over.connectorId ?? ID;
  const timestamp = over.timestamp ?? now();
  const nonce = over.nonce ?? NONCE;
  const signature = sign(
    null,
    Buffer.from(tokenMessage(connectorId, timestamp, nonce)),
    key.privateKey,
  ).toString('base64');
  return { connectorId: ID, timestamp, nonce, signature };
}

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

type AnyKey = ReturnType<typeof keyPair> | ReturnType<typeof p384Pair>;

/** Signs as the given algorithm would: Ed25519, or ECDSA SHA-384 DER. */
function signAs(
  algorithm: 'ed25519' | 'ecdsa-p384',
  key: AnyKey,
  msg: string,
): string {
  const data = Buffer.from(msg, 'utf8');
  return (
    algorithm === 'ed25519'
      ? sign(null, data, key.privateKey)
      : sign('sha384', data, { key: key.privateKey, dsaEncoding: 'der' })
  ).toString('base64');
}

describe('ConnectorsService', () => {
  const key = keyPair();
  let row: Record<string, any>;
  let qb: Record<string, jest.Mock>;
  let repo: Record<string, jest.Mock>;
  let auth: Record<string, jest.Mock>;
  let billing: {
    resolveUserTier: jest.Mock;
    getResourceCountUserIds: jest.Mock;
  };
  let nonces: { claim: jest.Mock };
  let env: Record<string, string>;
  let svc: ConnectorsService;

  const enrolled = (over: Record<string, unknown> = {}) => ({
    id: ID,
    userId: 'u1',
    name: 'web-01',
    clientLabel: null,
    scopes: ['certs:read', 'certs:renew'],
    allowedCertIds: [7],
    allowedDomainIds: null,
    publicKey: key.publicB64,
    keyAlgorithm: 'ed25519',
    enrolledAt: new Date(),
    revokedAt: null,
    lastSeenAt: null,
    version: '0.2.0',
    os: 'linux',
    arch: 'amd64',
    createdAt: new Date(),
    ...over,
  });

  beforeEach(() => {
    row = enrolled();
    qb = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      returning: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ raw: [] }),
    };
    repo = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(async () => row),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn((v: Record<string, unknown>) => ({
        id: ID,
        createdAt: new Date(),
        ...v,
      })),
      save: jest.fn(),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      createQueryBuilder: jest.fn(() => qb),
    };
    auth = {
      hmacSecret: jest.fn((raw: string) => `hash(${raw})`),
      validateRestrictions: jest.fn(
        async (_u: string, r: Record<string, unknown[] | undefined>) => ({
          scopes: null,
          allowedCertIds: r.allowedCertIds?.length ? r.allowedCertIds : null,
          allowedDomainIds: r.allowedDomainIds?.length
            ? r.allowedDomainIds
            : null,
          allowedIps: null,
        }),
      ),
      createEphemeralApiKey: jest.fn().mockResolvedValue({
        id: 'k1',
        apiKey: 'kk_short',
        expiresAt: new Date('2026-10-10T15:00:00Z'),
      }),
      revokeConnectorKeys: jest.fn().mockResolvedValue(2),
    };
    billing = {
      resolveUserTier: jest.fn().mockResolvedValue('free'),
      getResourceCountUserIds: jest.fn().mockResolvedValue(['u1']),
    };
    nonces = { claim: jest.fn().mockResolvedValue(true) };
    env = {};
    // The real limit check, counting through the connector repository
    const users = {
      findOne: jest.fn().mockResolvedValue({ id: 'u1', organizationId: null }),
      manager: {
        getRepository: () => users,
        // The counted insert, through the same connector repo
        transaction: (cb: (m: unknown) => unknown) =>
          cb({ query: jest.fn(), getRepository: () => repo }),
      },
    };
    const planLimits = new PlanLimitsService(
      billing as any,
      users as any,
      repo as any,
      {} as any,
      {} as any,
    );
    svc = new ConnectorsService(
      repo as any,
      auth as any,
      planLimits,
      nonces as any,
      { get: (k: string) => env[k] } as any,
    );
  });

  describe('create', () => {
    const dto = (over: Record<string, unknown> = {}) =>
      ({
        name: 'web-01',
        scopes: ['certs:read', 'certs:renew'],
        allowedCertIds: [7],
        ...over,
      }) as any;

    it('stores only the hash of a kkce_ token that expires in 24 hours', async () => {
      const res = await svc.create('u1', dto({ clientLabel: 'Acme' }));
      expect(res.enrollmentToken).toMatch(/^kkce_[A-Za-z0-9_-]{43}$/);
      const saved = repo.save.mock.calls[0][0];
      expect(saved.enrollmentTokenHash).toBe(`hash(${res.enrollmentToken})`);
      expect(JSON.stringify(saved)).not.toContain(res.enrollmentToken + '"');
      expect(
        saved.enrollmentTokenExpiresAt.getTime() - Date.now(),
      ).toBeGreaterThan(24 * 3600_000 - 5000);
      expect(res.connector).toMatchObject({
        id: ID,
        name: 'web-01',
        clientLabel: 'Acme',
        scopes: ['certs:read', 'certs:renew'],
        allowedCertIds: [7],
        allowedDomainIds: null,
        enrolledAt: null,
        revokedAt: null,
      });
      expect(res.connector).not.toHaveProperty('enrollmentTokenHash');
      expect(res.expiresAt).toBe(saved.enrollmentTokenExpiresAt.toISOString());
      expect(res.connector.enrollmentTokenExpiresAt).toBe(res.expiresAt);
    });

    it('requires certs:read', async () => {
      await expect(
        svc.create('u1', dto({ scopes: ['certs:renew'] })),
      ).rejects.toThrow('scopes must include certs:read');
    });

    it('refuses an unrestricted connector', async () => {
      await expect(
        svc.create('u1', dto({ allowedCertIds: [], allowedDomainIds: [] })),
      ).rejects.toThrow(BadRequestException);
      await expect(
        svc.create('u1', dto({ allowedCertIds: undefined })),
      ).rejects.toThrow(BadRequestException);
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('checks the restrictions belong to the user', async () => {
      auth.validateRestrictions.mockRejectedValue(
        new BadRequestException('Unknown certificate id(s): 7'),
      );
      await expect(svc.create('u1', dto())).rejects.toThrow(
        'Unknown certificate id(s): 7',
      );
    });

    it('allows one active connector on the free plan, then answers 402 naming Pro', async () => {
      repo.count.mockResolvedValue(1);
      const err = await svc.create('u1', dto()).catch((e) => e);
      expect(err).toBeInstanceOf(HttpException);
      expect(err.getStatus()).toBe(402);
      expect(err.getResponse()).toEqual({
        message:
          'Connector limit reached: the Starter plan includes 1. Upgrade to Pro for 5.',
        code: 'plan_limit_exceeded',
        limit: 1,
        current: 1,
        plan: 'free',
        upgradeTo: 'pro',
      });
      expect(repo.count).toHaveBeenCalledWith({
        where: { userId: expect.anything(), revokedAt: expect.anything() },
      });
      expect(repo.save).not.toHaveBeenCalled();
    });
  });

  describe('reissueEnrollmentToken', () => {
    it('replaces the token of a connector that has not enrolled', async () => {
      row = enrolled({ enrolledAt: null, publicKey: null });
      const res = await svc.reissueEnrollmentToken('u1', ID);
      expect(res.enrollmentToken).toMatch(/^kkce_/);
      expect(Date.parse(res.expiresAt) - Date.now()).toBeGreaterThan(
        24 * 3600_000 - 5000,
      );
      expect(repo.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: ID, userId: 'u1' }),
        expect.objectContaining({
          enrollmentTokenHash: `hash(${res.enrollmentToken})`,
        }),
      );
    });

    it('refuses enrolled or revoked connectors with 409', async () => {
      await expect(svc.reissueEnrollmentToken('u1', ID)).rejects.toThrow(
        ConflictException,
      );
      row = enrolled({ enrolledAt: null, revokedAt: new Date() });
      await expect(svc.reissueEnrollmentToken('u1', ID)).rejects.toThrow(
        ConflictException,
      );
      row = enrolled({ enrolledAt: null });
      repo.update.mockResolvedValue({ affected: 0 });
      await expect(svc.reissueEnrollmentToken('u1', ID)).rejects.toThrow(
        ConflictException,
      );
    });

    it('404s for another user', async () => {
      row = null as any;
      await expect(svc.reissueEnrollmentToken('u2', ID)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('enrollmentTokenExpiresAt', () => {
    it('is shown only while a token can still be used', async () => {
      const at = new Date('2026-10-11T00:00:00Z');
      row = enrolled({ enrolledAt: null, enrollmentTokenExpiresAt: at });
      expect((await svc.get('u1', ID)).enrollmentTokenExpiresAt).toBe(
        '2026-10-11T00:00:00.000Z',
      );
      row = enrolled({ enrollmentTokenExpiresAt: at });
      expect((await svc.get('u1', ID)).enrollmentTokenExpiresAt).toBeNull();
      row = enrolled({
        enrolledAt: null,
        revokedAt: new Date(),
        enrollmentTokenExpiresAt: at,
      });
      expect((await svc.get('u1', ID)).enrollmentTokenExpiresAt).toBeNull();
    });
  });

  describe('update restrictions', () => {
    it('replaces certificate ids after checking them and revokes live keys', async () => {
      const res = await svc.update('u1', ID, { allowedCertIds: [8, 9] });
      expect(auth.validateRestrictions).toHaveBeenCalledWith('u1', {
        allowedCertIds: [8, 9],
        allowedDomainIds: undefined,
      });
      expect(repo.update).toHaveBeenCalledWith(
        { id: ID, userId: 'u1', revokedAt: expect.anything() },
        { allowedCertIds: [8, 9] },
      );
      expect(auth.revokeConnectorKeys).toHaveBeenCalledWith(ID);
      expect(res.allowedCertIds).toEqual([8, 9]);
    });

    it('swaps a certificate restriction for a domain restriction', async () => {
      const d = '11111111-1111-4111-8111-111111111111';
      await svc.update('u1', ID, {
        allowedCertIds: null,
        allowedDomainIds: [d],
      });
      expect(repo.update).toHaveBeenCalledWith(expect.anything(), {
        allowedCertIds: null,
        allowedDomainIds: [d],
      });
      expect(auth.revokeConnectorKeys).toHaveBeenCalled();
    });

    it('refuses removing the last restriction', async () => {
      for (const dto of [
        { allowedCertIds: [] },
        { allowedCertIds: null },
        { allowedCertIds: null, allowedDomainIds: null },
      ]) {
        await expect(svc.update('u1', ID, dto as any)).rejects.toThrow(
          BadRequestException,
        );
      }
      expect(repo.update).not.toHaveBeenCalled();
      expect(auth.revokeConnectorKeys).not.toHaveBeenCalled();
    });

    it('changes scopes, requiring certs:read', async () => {
      await expect(
        svc.update('u1', ID, { scopes: ['certs:renew'] }),
      ).rejects.toThrow('scopes must include certs:read');
      await svc.update('u1', ID, { scopes: ['certs:read'] });
      expect(repo.update).toHaveBeenCalledWith(expect.anything(), {
        scopes: ['certs:read'],
      });
      expect(auth.revokeConnectorKeys).toHaveBeenCalledTimes(1);
    });

    it('keeps keys when nothing that limits them changes', async () => {
      await svc.update('u1', ID, {
        name: 'renamed',
        scopes: ['certs:renew', 'certs:read'],
        allowedCertIds: [7],
      });
      expect(repo.update).toHaveBeenCalledWith(expect.anything(), {
        name: 'renamed',
      });
      expect(auth.revokeConnectorKeys).not.toHaveBeenCalled();
    });

    it('refuses foreign ids', async () => {
      auth.validateRestrictions.mockRejectedValueOnce(
        new BadRequestException('Unknown certificate id(s): 99'),
      );
      await expect(
        svc.update('u1', ID, { allowedCertIds: [99] }),
      ).rejects.toThrow('Unknown certificate id(s): 99');
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('409s when the connector was revoked meanwhile', async () => {
      repo.update.mockResolvedValueOnce({ affected: 0 });
      await expect(
        svc.update('u1', ID, { allowedCertIds: [8] }),
      ).rejects.toThrow(ConflictException);
      expect(auth.revokeConnectorKeys).not.toHaveBeenCalled();
    });
  });

  describe('update', () => {
    it('refuses a revoked connector with 409', async () => {
      row = enrolled({ revokedAt: new Date() });
      await expect(svc.update('u1', ID, { name: 'x' })).rejects.toThrow(
        ConflictException,
      );
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('renames and clears the client label', async () => {
      row = enrolled({ clientLabel: 'Acme' });
      const res = await svc.update('u1', ID, {
        name: 'web-02',
        clientLabel: null,
      });
      expect(repo.update).toHaveBeenCalledWith(
        { id: ID, userId: 'u1', revokedAt: expect.anything() },
        { name: 'web-02', clientLabel: null },
      );
      expect(res).toMatchObject({ name: 'web-02', clientLabel: null });
    });
  });

  describe('revoke', () => {
    it('sets revokedAt, drops the token and revokes live keys', async () => {
      await svc.revoke('u1', ID);
      expect(repo.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: ID, userId: 'u1' }),
        expect.objectContaining({
          revokedAt: expect.any(Date),
          enrollmentTokenHash: null,
        }),
      );
      expect(auth.revokeConnectorKeys).toHaveBeenCalledWith(ID);
    });

    it('is idempotent and still sweeps keys', async () => {
      row = enrolled({ revokedAt: new Date() });
      await svc.revoke('u1', ID);
      expect(repo.update).not.toHaveBeenCalled();
      expect(auth.revokeConnectorKeys).toHaveBeenCalledWith(ID);
    });

    it('404s for another user', async () => {
      row = null as any;
      await expect(svc.revoke('u2', ID)).rejects.toThrow(NotFoundException);
      expect(auth.revokeConnectorKeys).not.toHaveBeenCalled();
    });
  });

  describe('enroll', () => {
    const token = `kkce_${'a'.repeat(43)}`;
    const dto = (over: Record<string, unknown> = {}) =>
      ({
        token,
        publicKey: key.publicB64,
        version: '0.2.0',
        os: 'linux',
        arch: 'amd64',
        ...over,
      }) as any;

    it('consumes the token in one conditional update', async () => {
      qb.execute.mockResolvedValue({
        raw: [{ id: ID, name: 'web-01', userId: 'u1' }],
      });
      await expect(svc.enroll(dto())).resolves.toEqual({
        connectorId: ID,
        name: 'web-01',
        keyAlgorithm: 'ed25519',
      });
      expect(qb.where).toHaveBeenCalledWith('"enrollmentTokenHash" = :hash', {
        hash: `hash(${token})`,
      });
      const conditions = qb.andWhere.mock.calls.map((c) => c[0]);
      expect(conditions).toEqual([
        '"enrollmentTokenExpiresAt" > :now',
        '"enrolledAt" IS NULL',
        '"revokedAt" IS NULL',
      ]);
      expect(qb.set).toHaveBeenCalledWith(
        expect.objectContaining({
          enrollmentTokenHash: null,
          publicKey: key.publicB64,
          keyAlgorithm: 'ed25519',
          enrolledAt: expect.any(Date),
          version: '0.2.0',
        }),
      );
    });

    it('gives the same 401 for any token that matches nothing', async () => {
      const err = await svc.enroll(dto()).catch((e) => e);
      expect(err).toBeInstanceOf(UnauthorizedException);
      expect(err.message).toBe('Invalid enrollment token');
    });

    it('gives malformed tokens the same work as any other refusal', async () => {
      for (const bad of ['kk_abc', 'kkce_short', 'x'.repeat(60)]) {
        await expect(svc.enroll(dto({ token: bad }))).rejects.toThrow(
          'Invalid enrollment token',
        );
      }
      expect(auth.hmacSecret).toHaveBeenCalledTimes(3);
      expect(qb.execute).toHaveBeenCalledTimes(3);
    });

    it('refuses small-order public keys before touching the token', async () => {
      for (const publicKey of [
        'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        Buffer.alloc(32).toString('base64'),
      ]) {
        await expect(svc.enroll(dto({ publicKey }))).rejects.toThrow(
          BadRequestException,
        );
      }
      expect(qb.execute).not.toHaveBeenCalled();
    });

    it('checks the public key before touching the token', async () => {
      await expect(svc.enroll(dto({ publicKey: 'AAAA' }))).rejects.toThrow(
        BadRequestException,
      );
      expect(qb.execute).not.toHaveBeenCalled();
    });
  });

  describe('exchangeToken', () => {
    it('issues a one-hour key with the connector limits and connectorId', async () => {
      await expect(svc.exchangeToken(signed(key))).resolves.toEqual({
        apiKey: 'kk_short',
        expiresAt: '2026-10-10T15:00:00.000Z',
        keyAlgorithm: 'ed25519',
        keyAlgorithms: ['ecdsa-p384', 'ed25519'],
      });
      expect(auth.createEphemeralApiKey).toHaveBeenCalledWith(
        'u1',
        'Connector: web-01',
        'connector',
        3600,
        {
          scopes: ['certs:read', 'certs:renew'],
          allowedDomainIds: null,
          allowedCertIds: [7],
        },
        { connectorId: ID },
      );
      expect(nonces.claim).toHaveBeenCalledWith(ID, NONCE);
      expect(repo.update).toHaveBeenCalledWith(ID, {
        lastSeenAt: expect.any(Date),
        staleAlertedAt: null,
      });
    });

    const refused = async (dto: any) => {
      const err = await svc.exchangeToken(dto).catch((e) => e);
      expect(err).toBeInstanceOf(UnauthorizedException);
      expect(err.message).toBe('Invalid connector credentials');
      expect(auth.createEphemeralApiKey).not.toHaveBeenCalled();
    };

    it('refuses unknown, revoked and unenrolled connectors', async () => {
      row = null as any;
      await refused(signed(key));
      row = enrolled({ revokedAt: new Date() });
      await refused(signed(key));
      row = enrolled({ enrolledAt: null, publicKey: null });
      await refused(signed(key));
      expect(nonces.claim).not.toHaveBeenCalled();
    });

    it('refuses timestamps more than 300 seconds off', async () => {
      const at = (s: number) =>
        new Date(Date.now() + s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      await refused(signed(key, { timestamp: at(-302) }));
      await refused(signed(key, { timestamp: at(302) }));
      await expect(
        svc.exchangeToken(signed(key, { timestamp: at(-290) })),
      ).resolves.toBeDefined();
    });

    it('refuses signatures by another key or over other fields', async () => {
      await refused(signed(keyPair()));
      await refused(
        signed(key, { connectorId: '3f1c2b9e-2222-4222-8222-222222222222' }),
      );
      const s = signed(key);
      await refused({ ...s, nonce: 'BBBBBBBBBBBBBBBBBBBBBB' });
      expect(nonces.claim).not.toHaveBeenCalled();
    });

    it('refuses a reused nonce', async () => {
      nonces.claim.mockResolvedValue(false);
      await refused(signed(key));
    });

    it('fails closed when nonces cannot be stored', async () => {
      nonces.claim.mockRejectedValue(new ServiceUnavailableException());
      await expect(svc.exchangeToken(signed(key))).rejects.toThrow(
        ServiceUnavailableException,
      );
      expect(auth.createEphemeralApiKey).not.toHaveBeenCalled();
    });

    it('revokes a key minted while the connector was being revoked', async () => {
      repo.findOne
        .mockResolvedValueOnce(row)
        .mockResolvedValueOnce({ id: ID, revokedAt: new Date() });
      const err = await svc.exchangeToken(signed(key)).catch((e) => e);
      expect(err).toBeInstanceOf(UnauthorizedException);
      expect(auth.revokeConnectorKeys).toHaveBeenCalledWith(ID);
    });

    it('revokes a key minted while the connector rotated its key', async () => {
      repo.findOne
        .mockResolvedValueOnce(row)
        .mockResolvedValueOnce({ ...row, publicKey: 'another key' });
      await expect(svc.exchangeToken(signed(key))).rejects.toMatchObject({
        status: 401,
      });
      expect(auth.revokeConnectorKeys).toHaveBeenCalledWith(ID);
    });

    it.each([
      ['scopes', { scopes: ['certs:read'] }],
      ['certificates', { allowedCertIds: [8] }],
      ['domains', { allowedDomainIds: ['d1'], allowedCertIds: null }],
    ])(
      'revokes a key minted while the %s were changed and asks to try again',
      async (_, change) => {
        repo.findOne
          .mockResolvedValueOnce(row)
          .mockResolvedValueOnce({ ...row, ...change });
        await expect(svc.exchangeToken(signed(key))).rejects.toMatchObject({
          status: 409,
        });
        expect(auth.revokeConnectorKeys).toHaveBeenCalledWith(ID);
      },
    );
  });

  describe('rotate', () => {
    const next = keyPair();
    const rotateDto = (
      signer: ReturnType<typeof keyPair>,
      newPublicKey = next.publicB64,
    ) => {
      const timestamp = now();
      const signature = sign(
        null,
        Buffer.from(rotateMessage(ID, newPublicKey, timestamp, NONCE)),
        signer.privateKey,
      ).toString('base64');
      return {
        connectorId: ID,
        newPublicKey,
        timestamp,
        nonce: NONCE,
        signature,
      };
    };

    it('replaces the key when signed by the current one and revokes live keys', async () => {
      await svc.rotate(rotateDto(key));
      expect(repo.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: ID, publicKey: key.publicB64 }),
        expect.objectContaining({ publicKey: next.publicB64 }),
      );
      expect(auth.revokeConnectorKeys).toHaveBeenCalledWith(ID);
    });

    it('refuses rotating to the same key', async () => {
      await expect(svc.rotate(rotateDto(key, key.publicB64))).rejects.toThrow(
        'newPublicKey must differ from the current key',
      );
      expect(repo.update).not.toHaveBeenCalled();
      expect(auth.revokeConnectorKeys).not.toHaveBeenCalled();
    });

    it('refuses a small-order new key', async () => {
      await expect(
        svc.rotate(
          rotateDto(key, 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='),
        ),
      ).rejects.toThrow(BadRequestException);
      expect(nonces.claim).not.toHaveBeenCalled();
    });

    it('refuses a rotation signed by the new key', async () => {
      await expect(svc.rotate(rotateDto(next))).rejects.toThrow(
        'Invalid connector credentials',
      );
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('refuses a token-exchange signature replayed as a rotation', async () => {
      const s = signed(key);
      await expect(
        svc.rotate({ ...s, newPublicKey: next.publicB64 }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('refuses when the key changed underneath', async () => {
      repo.update.mockResolvedValue({ affected: 0 });
      await expect(svc.rotate(rotateDto(key))).rejects.toThrow(
        UnauthorizedException,
      );
      expect(auth.revokeConnectorKeys).not.toHaveBeenCalled();
    });

    it('400s for an invalid new key', async () => {
      await expect(svc.rotate(rotateDto(key, 'AAAA'))).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('key algorithms', () => {
    const p384 = p384Pair();
    const token = `kkce_${'b'.repeat(43)}`;
    const at = (s: number) =>
      new Date(Date.now() + s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');

    /** A token request signed as `algorithm` with `signer`. */
    const tokenDto = (
      algorithm: 'ed25519' | 'ecdsa-p384',
      signer: AnyKey,
      over: { timestamp?: string; nonce?: string } = {},
    ) => {
      const timestamp = over.timestamp ?? now();
      const nonce = over.nonce ?? NONCE;
      return {
        connectorId: ID,
        timestamp,
        nonce,
        signature: signAs(
          algorithm,
          signer,
          tokenMessageFor(algorithm, ID, timestamp, nonce),
        ),
      };
    };

    /**
     * A rotation from `current` (held by `oldKey`) to a new P-384 key,
     * signed by both keys over the V2 message unless told otherwise.
     */
    const rotateDto = (
      current: 'ed25519' | 'ecdsa-p384',
      oldKey: AnyKey,
      newKey: AnyKey = p384Pair(),
      over: {
        newKeyAlgorithm?: 'ed25519' | 'ecdsa-p384';
        newKeySigner?: AnyKey | null;
        messageCurrent?: 'ed25519' | 'ecdsa-p384';
      } = {},
    ) => {
      const newKeyAlgorithm = over.newKeyAlgorithm ?? 'ecdsa-p384';
      const timestamp = now();
      const msg = rotateMessageFor(
        over.messageCurrent ?? current,
        newKeyAlgorithm,
        ID,
        newKey.publicB64,
        timestamp,
        NONCE,
      );
      const newKeySigner =
        over.newKeySigner === undefined ? newKey : over.newKeySigner;
      return {
        connectorId: ID,
        newKeyAlgorithm,
        newPublicKey: newKey.publicB64,
        timestamp,
        nonce: NONCE,
        signature: signAs(current, oldKey, msg),
        ...(newKeySigner
          ? { newKeySignature: signAs(newKeyAlgorithm, newKeySigner, msg) }
          : {}),
      };
    };

    const refusedToken = async (dto: any) => {
      const err = await svc.exchangeToken(dto).catch((e) => e);
      expect(err).toBeInstanceOf(UnauthorizedException);
      expect(err.message).toBe('Invalid connector credentials');
      expect(auth.createEphemeralApiKey).not.toHaveBeenCalled();
    };

    it('enrolls a P-384 key and stores its algorithm', async () => {
      qb.execute.mockResolvedValue({
        raw: [{ id: ID, name: 'web-01', userId: 'u1' }],
      });
      await expect(
        svc.enroll({
          token,
          keyAlgorithm: 'ecdsa-p384',
          publicKey: p384.publicB64,
          version: '0.4.0',
          os: 'linux',
          arch: 'amd64',
        } as any),
      ).resolves.toEqual({
        connectorId: ID,
        name: 'web-01',
        keyAlgorithm: 'ecdsa-p384',
      });
      expect(qb.set).toHaveBeenCalledWith(
        expect.objectContaining({
          publicKey: p384.publicB64,
          keyAlgorithm: 'ecdsa-p384',
        }),
      );
    });

    it('refuses a key that does not match the named algorithm, before the token', async () => {
      for (const [keyAlgorithm, publicKey] of [
        ['ecdsa-p384', key.publicB64],
        ['ed25519', p384.publicB64],
        [undefined, p384.publicB64],
        ['rsa', p384.publicB64],
      ]) {
        await expect(
          svc.enroll({
            token,
            keyAlgorithm,
            publicKey,
            version: 'v',
            os: 'o',
            arch: 'a',
          } as any),
        ).rejects.toThrow(BadRequestException);
      }
      expect(qb.execute).not.toHaveBeenCalled();
    });

    it('issues a key for a P-384 signature over the V2 message', async () => {
      row = enrolled({ publicKey: p384.publicB64, keyAlgorithm: 'ecdsa-p384' });
      await expect(
        svc.exchangeToken(tokenDto('ecdsa-p384', p384)),
      ).resolves.toEqual(
        expect.objectContaining({
          apiKey: 'kk_short',
          keyAlgorithm: 'ecdsa-p384',
          keyAlgorithms: ['ecdsa-p384', 'ed25519'],
        }),
      );
      expect(nonces.claim).toHaveBeenCalledWith(ID, NONCE);
    });

    it('verifies with the stored algorithm only', async () => {
      // A P-384 signature claimed against an Ed25519 connector
      await refusedToken(tokenDto('ecdsa-p384', p384));
      // An Ed25519 signature against a P-384 connector, over either message
      row = enrolled({ publicKey: p384.publicB64, keyAlgorithm: 'ecdsa-p384' });
      await refusedToken(tokenDto('ed25519', key));
      await refusedToken(signed(key));
      // A P-384 key's signature over the V1 message (no algorithm line)
      const timestamp = now();
      await refusedToken({
        connectorId: ID,
        timestamp,
        nonce: NONCE,
        signature: signAs(
          'ecdsa-p384',
          p384,
          tokenMessage(ID, timestamp, NONCE),
        ),
      });
      // The stored key is P-384 but the row says Ed25519, or something unknown
      row = enrolled({ publicKey: p384.publicB64, keyAlgorithm: 'ed25519' });
      await refusedToken(tokenDto('ecdsa-p384', p384));
      row = enrolled({ publicKey: p384.publicB64, keyAlgorithm: 'mldsa' });
      await refusedToken(tokenDto('ecdsa-p384', p384));
      expect(nonces.claim).not.toHaveBeenCalled();
    });

    it('still checks timestamp and nonce for P-384', async () => {
      row = enrolled({ publicKey: p384.publicB64, keyAlgorithm: 'ecdsa-p384' });
      await refusedToken(tokenDto('ecdsa-p384', p384, { timestamp: at(-302) }));
      await refusedToken(tokenDto('ecdsa-p384', p384, { timestamp: at(302) }));
      const s = tokenDto('ecdsa-p384', p384);
      await refusedToken({ ...s, nonce: 'BBBBBBBBBBBBBBBBBBBBBB' });
      expect(nonces.claim).not.toHaveBeenCalled();
      nonces.claim.mockResolvedValue(false);
      await refusedToken(tokenDto('ecdsa-p384', p384));
    });

    it('rotates Ed25519 to P-384 with both signatures and revokes live keys', async () => {
      const next = p384Pair();
      await svc.rotate(rotateDto('ed25519', key, next) as any);
      expect(repo.update).toHaveBeenCalledWith(
        expect.objectContaining({
          id: ID,
          publicKey: key.publicB64,
          keyAlgorithm: 'ed25519',
        }),
        expect.objectContaining({
          publicKey: next.publicB64,
          keyAlgorithm: 'ecdsa-p384',
        }),
      );
      expect(auth.revokeConnectorKeys).toHaveBeenCalledWith(ID);
    });

    it('rotates P-384 to P-384', async () => {
      row = enrolled({ publicKey: p384.publicB64, keyAlgorithm: 'ecdsa-p384' });
      const next = p384Pair();
      await svc.rotate(rotateDto('ecdsa-p384', p384, next) as any);
      expect(repo.update).toHaveBeenCalledWith(
        expect.objectContaining({ publicKey: p384.publicB64 }),
        expect.objectContaining({
          publicKey: next.publicB64,
          keyAlgorithm: 'ecdsa-p384',
        }),
      );
    });

    it('refuses a P-384 rotation without proof of the new key', async () => {
      const next = p384Pair();
      for (const dto of [
        rotateDto('ed25519', key, next, { newKeySigner: null }),
        rotateDto('ed25519', key, next, { newKeySigner: p384Pair() }),
        // The V1 message, with no algorithm lines
        (() => {
          const timestamp = now();
          const m = rotateMessage(ID, next.publicB64, timestamp, NONCE);
          return {
            connectorId: ID,
            newKeyAlgorithm: 'ecdsa-p384',
            newPublicKey: next.publicB64,
            timestamp,
            nonce: NONCE,
            signature: signAs('ed25519', key, m),
            newKeySignature: signAs('ecdsa-p384', next, m),
          };
        })(),
      ]) {
        await expect(svc.rotate(dto as any)).rejects.toThrow(
          'Invalid connector credentials',
        );
      }
      expect(repo.update).not.toHaveBeenCalled();
      expect(auth.revokeConnectorKeys).not.toHaveBeenCalled();
    });

    it('refuses a rotation whose message names another current algorithm', async () => {
      await expect(
        svc.rotate(
          rotateDto('ed25519', key, p384Pair(), {
            messageCurrent: 'ecdsa-p384',
          }) as any,
        ),
      ).rejects.toThrow(UnauthorizedException);
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('refuses a rotation signed only by the new key', async () => {
      const next = p384Pair();
      await expect(
        svc.rotate(rotateDto('ecdsa-p384', next, next) as any),
      ).rejects.toThrow(UnauthorizedException);
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('refuses going from P-384 back to Ed25519', async () => {
      row = enrolled({ publicKey: p384.publicB64, keyAlgorithm: 'ecdsa-p384' });
      await expect(
        svc.rotate(
          rotateDto('ecdsa-p384', p384, keyPair(), {
            newKeyAlgorithm: 'ed25519',
          }) as any,
        ),
      ).rejects.toThrow(BadRequestException);
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('400s for a new key that is not of the named algorithm', async () => {
      await expect(
        svc.rotate({
          ...rotateDto('ed25519', key),
          newPublicKey: keyPair().publicB64,
        } as any),
      ).rejects.toThrow(BadRequestException);
      expect(nonces.claim).not.toHaveBeenCalled();
    });

    it('lists the connector algorithm on the dashboard once enrolled', async () => {
      repo.find.mockResolvedValue([
        enrolled(),
        enrolled({ publicKey: p384.publicB64, keyAlgorithm: 'ecdsa-p384' }),
        enrolled({ publicKey: null, enrolledAt: null }),
      ]);
      const list = await svc.list('u1');
      expect(list.map((c) => c.keyAlgorithm)).toEqual([
        'ed25519',
        'ecdsa-p384',
        null,
      ]);
    });

    describe('with KK_CONNECTOR_ED25519_ALLOWED=false', () => {
      beforeEach(() => {
        env.KK_CONNECTOR_ED25519_ALLOWED = 'false';
      });

      const algorithmRefusal = async (
        p: Promise<unknown>,
      ): Promise<ForbiddenException> => {
        const err = (await p.catch((e: unknown) => e)) as ForbiddenException;
        expect(err).toBeInstanceOf(ForbiddenException);
        expect(err.getResponse()).toEqual(
          expect.objectContaining({
            code: 'connector_key_algorithm_not_allowed',
            keyAlgorithms: ['ecdsa-p384'],
          }),
        );
        return err;
      };

      it('refuses Ed25519 enrollment without using the token', async () => {
        const err = await algorithmRefusal(
          svc.enroll({
            token,
            publicKey: key.publicB64,
            version: 'v',
            os: 'o',
            arch: 'a',
          } as any),
        );
        expect(err.message).toContain('Ed25519 connector keys are no longer');
        expect(qb.execute).not.toHaveBeenCalled();
      });

      it('still enrolls P-384', async () => {
        qb.execute.mockResolvedValue({
          raw: [{ id: ID, name: 'web-01', userId: 'u1' }],
        });
        await expect(
          svc.enroll({
            token,
            keyAlgorithm: 'ecdsa-p384',
            publicKey: p384.publicB64,
            version: 'v',
            os: 'o',
            arch: 'a',
          } as any),
        ).resolves.toEqual(expect.objectContaining({ connectorId: ID }));
      });

      it('refuses Ed25519 key exchange only after a valid signature', async () => {
        await algorithmRefusal(svc.exchangeToken(signed(key)));
        expect(auth.createEphemeralApiKey).not.toHaveBeenCalled();
        // A bad signature gets the usual 401, so nobody else learns the policy
        await refusedToken(
          signed(keyPair(), { nonce: 'CCCCCCCCCCCCCCCCCCCCCC' }),
        );
      });

      it('lets an Ed25519 connector rotate to P-384, but not to Ed25519', async () => {
        await algorithmRefusal(
          svc.rotate({
            ...(() => {
              const timestamp = now();
              const next = keyPair();
              return {
                connectorId: ID,
                newPublicKey: next.publicB64,
                timestamp,
                nonce: NONCE,
                signature: signAs(
                  'ed25519',
                  key,
                  rotateMessage(ID, next.publicB64, timestamp, NONCE),
                ),
              };
            })(),
          } as any),
        );
        expect(repo.update).not.toHaveBeenCalled();

        await svc.rotate(rotateDto('ed25519', key) as any);
        expect(repo.update).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ keyAlgorithm: 'ecdsa-p384' }),
        );
        expect(auth.revokeConnectorKeys).toHaveBeenCalledWith(ID);
      });

      it('tells P-384 connectors that only P-384 is accepted', async () => {
        row = enrolled({
          publicKey: p384.publicB64,
          keyAlgorithm: 'ecdsa-p384',
        });
        await expect(
          svc.exchangeToken(tokenDto('ecdsa-p384', p384)),
        ).resolves.toEqual(
          expect.objectContaining({ keyAlgorithms: ['ecdsa-p384'] }),
        );
      });
    });
  });

  describe('config summary', () => {
    const SUMMARY = {
      hash: 'b'.repeat(64),
      version: '0.3.0',
      checkIntervalSeconds: 3600,
      plugins: [{ name: 'aws-acm', version: '0.3.0', source: 'bundled' }],
      certificates: [
        {
          certificateId: 7,
          names: ['www.example.com'],
          keyStore: { plugin: 'local', keyType: null, settings: {} },
          targets: [
            {
              label: 'acm',
              plugin: 'aws-acm',
              implicit: false,
              runsCommand: false,
              verify: null,
              settings: { region: 'eu-west-1' },
            },
          ],
        },
        {
          // Outside the connector's allowedCertIds: stored all the same
          certificateId: 99,
          names: [],
          keyStore: { plugin: 'local', keyType: 'rsa-2048', settings: {} },
          targets: [],
        },
      ],
      truncated: false,
    };
    const connectorUser = (connectorId: string | null = ID) =>
      ({
        userId: 'u1',
        apiKey: { id: 'k1', scopes: ['certs:read'], connectorId },
      }) as any;

    it('stores the summary, its hash and the time, and counts as contact', async () => {
      await svc.storeConfig(connectorUser(), { ...SUMMARY } as any);
      expect(repo.update).toHaveBeenCalledTimes(1);
      const [where, changes] = repo.update.mock.calls[0];
      expect(where).toEqual({
        id: ID,
        userId: 'u1',
        revokedAt: expect.anything(),
      });
      expect(changes).toEqual({
        configSummary: SUMMARY,
        configHash: SUMMARY.hash,
        configReportedAt: expect.any(Date),
        lastSeenAt: changes.configReportedAt,
        staleAlertedAt: null,
      });
    });

    it('stores only the summary fields, not whatever else the DTO holds', async () => {
      const dto = { ...SUMMARY, extra: 'x' } as any;
      await svc.storeConfig(connectorUser(), dto);
      expect(repo.update.mock.calls[0][1].configSummary).not.toHaveProperty(
        'extra',
      );
    });

    it('clears the three columns, also when nothing is stored', async () => {
      await svc.clearConfig(connectorUser());
      expect(repo.update).toHaveBeenCalledWith(
        { id: ID, userId: 'u1', revokedAt: expect.anything() },
        expect.objectContaining({
          configSummary: null,
          configHash: null,
          configReportedAt: null,
        }),
      );
    });

    it('refuses keys not issued to a connector and dashboard sessions', async () => {
      for (const user of [
        // A user API key, then a dashboard session (no key at all)
        connectorUser(null),
        { userId: 'u1' } as any,
      ]) {
        await expect(
          svc.storeConfig(user, { ...SUMMARY } as any),
        ).rejects.toThrow(ForbiddenException);
        await expect(svc.clearConfig(user)).rejects.toThrow(
          'Only a key issued to a connector can share its config.',
        );
      }
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('refuses a revoked connector', async () => {
      repo.update.mockResolvedValue({ affected: 0 });
      await expect(
        svc.storeConfig(connectorUser(), { ...SUMMARY } as any),
      ).rejects.toThrow('This connector has been revoked.');
      await expect(svc.clearConfig(connectorUser())).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('is on GET /connectors/:id', async () => {
      const at = new Date('2026-10-11T08:00:00Z');
      row = enrolled({ configHash: SUMMARY.hash, configReportedAt: at });
      repo.findOne
        .mockResolvedValueOnce(row)
        .mockResolvedValueOnce({ id: ID, configSummary: SUMMARY });
      const got = await svc.get('u1', ID);
      expect(got).toMatchObject({
        configSummary: SUMMARY,
        configHash: SUMMARY.hash,
        configReportedAt: '2026-10-11T08:00:00.000Z',
      });
      // The hidden column is asked for explicitly, for the same owner
      expect(repo.findOne).toHaveBeenLastCalledWith({
        where: { id: ID, userId: 'u1' },
        select: { id: true, configSummary: true },
      });
    });

    it('is null on GET /connectors/:id until shared, without a second query', async () => {
      row = enrolled({ configHash: null, configReportedAt: null });
      const got = await svc.get('u1', ID);
      expect(got).toMatchObject({
        configSummary: null,
        configHash: null,
        configReportedAt: null,
      });
      expect(repo.findOne).toHaveBeenCalledTimes(1);
    });

    it('is not on the list', async () => {
      repo.find.mockResolvedValue([
        enrolled({
          configSummary: SUMMARY,
          configHash: SUMMARY.hash,
          configReportedAt: new Date(),
        }),
      ]);
      const [listed] = await svc.list('u1');
      expect(listed).not.toHaveProperty('configSummary');
      expect(listed).not.toHaveProperty('configHash');
      expect(listed).not.toHaveProperty('configReportedAt');
    });
  });
});
