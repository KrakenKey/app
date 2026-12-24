import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CertStatus, type ParsedCsr } from '@krakenkey/shared';
import { Organization } from '../../organizations/entities/organization.entity';
import { User } from '../../users/entities/user.entity';
import { TlsCrt } from './entities/tls-crt.entity';
import { TlsService } from './tls.service';

/**
 * Certificate queries whose result Postgres decides. Skipped unless
 * KK_TEST_DATABASE_URL points at a throwaway database (see
 * funnel.postgres.spec.ts). Rows are committed and removed again.
 */
const url = process.env.KK_TEST_DATABASE_URL;
const describeWithPostgres = url ? describe : describe.skip;

describeWithPostgres('certificates on Postgres', () => {
  let ds: DataSource;
  let service: TlsService;
  const users = ['a', 'b', 'c'].map((u) => `${u}-${randomUUID()}`);
  const [alice, bob, carol] = users;
  const orgId = randomUUID();
  const queue = { getJobs: jest.fn(), add: jest.fn() };
  const acme = { revoke: jest.fn() };
  const email = { sendCertRevoked: jest.fn() };
  const alerts = { emit: jest.fn() };

  beforeAll(async () => {
    ds = new DataSource({
      type: 'postgres',
      url,
      entities: [__dirname + '/../../**/*.entity.ts'],
      migrations: [__dirname + '/../../migrations/*.ts'],
    });
    await ds.initialize();
    await ds.runMigrations();
    service = new TlsService(
      ds.getRepository(TlsCrt),
      ds.getRepository(User),
      queue as never,
      {} as never,
      {} as never,
      {} as never,
      acme as never,
      email as never,
      {} as never,
      alerts as never,
      {} as never,
    );
  }, 60_000);

  afterAll(async () => {
    await ds?.destroy();
  });

  beforeEach(async () => {
    jest.resetAllMocks();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    for (const id of users) {
      await ds
        .getRepository(User)
        .insert({ id, username: id, email: `${id}@example.com` });
    }
    await ds
      .getRepository(Organization)
      .insert({ id: orgId, name: orgId, ownerId: alice });
    await ds
      .getRepository(User)
      .update([alice, bob], { organizationId: orgId });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await ds
      .getRepository(TlsCrt)
      .delete(users.map((userId) => ({ userId })) as never);
    await ds.getRepository(User).update(users, { organizationId: null });
    await ds.getRepository(Organization).delete(orgId);
    await ds.getRepository(User).delete(users);
  });

  const parsedFor = (names: string[]) =>
    ({
      subject: [{ name: 'commonName', shortName: 'CN', value: names[0] }],
      extensions: [
        {
          name: 'subjectAltName',
          altNames: names.map((value) => ({ type: 2, value })),
        },
      ],
    }) as unknown as ParsedCsr;

  const addCert = async (
    userId: string,
    names: string[],
    extra: Partial<TlsCrt> = {},
  ) =>
    (
      await ds.getRepository(TlsCrt).save({
        userId,
        status: CertStatus.ISSUING,
        rawCsr: 'csr',
        parsedCsr: parsedFor(names),
        ...extra,
      } as Partial<TlsCrt>)
    ).id;

  describe('reasonToWait', () => {
    /** Puts jobs in the active list, in the order they were picked up. */
    const activeJobs = (...certIds: number[]) =>
      queue.getJobs.mockResolvedValue(
        certIds.map((certId) => ({ id: `job-${certId}`, data: { certId } })),
      );
    const reason = (certId: number) =>
      service.reasonToWait(`job-${certId}`, certId);

    it('makes a certificate with a name in common wait for the earlier one', async () => {
      const first = await addCert(alice, ['example.com', 'www.example.com']);
      const second = await addCert(carol, ['WWW.example.com']);
      const other = await addCert(carol, ['api.example.com']);
      activeJobs(first, second, other);

      expect(await reason(first)).toBeNull();
      expect(await reason(second)).toMatch(/name in common/);
      expect(await reason(other)).toBeNull();
    });

    it("runs two of an organization's requests at once, and others beside them", async () => {
      const ids = [
        await addCert(alice, ['a.example.com']),
        await addCert(bob, ['b.example.com']),
        await addCert(alice, ['c.example.com']),
        await addCert(carol, ['d.example.com']),
      ];
      activeJobs(...ids);

      expect(await reason(ids[0])).toBeNull();
      expect(await reason(ids[1])).toBeNull();
      expect(await reason(ids[2])).toMatch(/already has 2 requests running/);
      expect(await reason(ids[3])).toBeNull();
    });

    it('runs the job when the active jobs cannot be read', async () => {
      const id = await addCert(alice, ['a.example.com']);
      queue.getJobs.mockRejectedValue(new Error('Connection is closed.'));
      expect(await reason(id)).toBeNull();
    });
  });

  describe('interrupted revocations', () => {
    const at = (minutesAgo: number) =>
      new Date(Date.now() - minutesAgo * 60_000);
    const addRevoking = (extra: Partial<TlsCrt> = {}) =>
      addCert(alice, ['a.example.com'], {
        status: CertStatus.REVOKING,
        crtPem: 'leaf',
        expiresAt: new Date(Date.now() + 30 * 86_400_000),
        revocationReason: 4,
        inFlightSince: at(31),
        ...extra,
      });
    const row = (id: number) =>
      ds.getRepository(TlsCrt).findOneByOrFail({ id });

    it('finishes one whose process died, with the reason asked for', async () => {
      const id = await addRevoking();
      const recent = await addRevoking({ inFlightSince: at(5) });

      expect(await service.finishRevocations()).toEqual([id]);

      expect(acme.revoke.mock.calls).toEqual([['leaf', 4]]);
      expect(await row(id)).toMatchObject({
        status: 'revoked',
        revocationReason: 4,
        revokedAt: expect.any(Date),
        inFlightSince: null,
      });
      expect(email.sendCertRevoked).toHaveBeenCalledTimes(1);
      expect(alerts.emit).toHaveBeenCalledWith(
        alice,
        'cert.revoked',
        expect.anything(),
      );
      expect((await row(recent)).status).toBe('revoking');
    });

    it('picks up a row from before the start time was recorded', async () => {
      const id = await addRevoking({
        inFlightSince: null,
        revocationReason: null,
      });

      expect(await service.finishRevocations()).toEqual([]);
      expect((await row(id)).inFlightSince).not.toBeNull();
      expect(
        await service.finishRevocations(new Date(Date.now() + 31 * 60_000)),
      ).toEqual([id]);
      expect(acme.revoke).toHaveBeenCalledWith('leaf', 0);
    });

    it('asks the CA once when two processes sweep at the same time', async () => {
      const id = await addRevoking();
      const done = await Promise.all([
        service.finishRevocations(),
        service.finishRevocations(),
      ]);
      expect(done.flat()).toEqual([id]);
      expect(acme.revoke).toHaveBeenCalledTimes(1);
    });

    it('gives up after three attempts and says so', async () => {
      const id = await addRevoking();
      acme.revoke.mockRejectedValue(new Error('CA unavailable'));

      for (const minutes of [0, 31, 62]) {
        expect((await row(id)).status).toBe('revoking');
        await service.finishRevocations(
          new Date(Date.now() + minutes * 60_000),
        );
      }

      expect(await row(id)).toMatchObject({
        status: 'issued',
        failureReason: 'The certificate was not revoked: CA unavailable',
        inFlightSince: null,
        revocationReason: null,
        recoveryCount: 0,
      });
    });

    it('does not ask the CA about an expired certificate', async () => {
      const id = await addRevoking({ expiresAt: at(60) });
      await service.finishRevocations();
      expect(acme.revoke).not.toHaveBeenCalled();
      expect((await row(id)).status).toBe('issued');
    });
  });
});
