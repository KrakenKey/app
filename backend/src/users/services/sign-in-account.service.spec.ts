import { ConfigService } from '@nestjs/config';
import { UnrecoverableError } from 'bullmq';
import { SignInAccountService } from './sign-in-account.service';

describe('SignInAccountService', () => {
  const job = { userId: 'uid-1', email: 'a+b@example.com' };
  const customer = {
    pk: 7,
    uid: 'uid-1',
    type: 'external',
    is_superuser: false,
  };
  const other = { ...customer, pk: 8, uid: 'uid-2' };
  const queue = { add: jest.fn(), getJobCounts: jest.fn() };
  let fetchMock: jest.SpyInstance;

  const service = (env: Record<string, string> = {}) =>
    new SignInAccountService(
      new ConfigService({
        KK_AUTHENTIK_DOMAIN: 'auth.example.com',
        KK_AUTHENTIK_CLIENT_SECRET: 'shh',
        KK_AUTHENTIK_ACCOUNT_DELETION_CLIENT_ID: 'deleter',
        ...env,
      }),
      queue as any,
    );
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status });
  const users = (results: unknown[], next = 0) =>
    json({ pagination: { next }, results });
  const token = () => json({ access_token: 'tok' });
  const deletions = () =>
    fetchMock.mock.calls.filter(([, init]) => init.method === 'DELETE');

  beforeEach(() => {
    queue.add.mockReset();
    fetchMock = jest.spyOn(global, 'fetch').mockReset();
  });
  afterAll(() => fetchMock.mockRestore());

  it('queues a retried job that does not keep the email address', async () => {
    await service().queueDeletion(job.userId, job.email);

    expect(queue.add).toHaveBeenCalledWith(
      'delete',
      job,
      expect.objectContaining({ attempts: 10, removeOnComplete: true }),
    );
  });

  it('says when a deletion cannot be queued, only if it is configured', async () => {
    queue.getJobCounts.mockRejectedValue(new Error('redis down'));

    await expect(service().assertCanQueueDeletion()).rejects.toThrow(
      'redis down',
    );
    await expect(
      service({
        KK_AUTHENTIK_ACCOUNT_DELETION_CLIENT_ID: '',
      }).assertCanQueueDeletion(),
    ).resolves.toBeUndefined();
  });

  it('does nothing when it is not configured', async () => {
    await service({
      KK_AUTHENTIK_ACCOUNT_DELETION_CLIENT_ID: '',
    }).queueDeletion(job.userId, job.email);

    expect(queue.add).not.toHaveBeenCalled();
  });

  it('deletes only the account with the same id', async () => {
    fetchMock
      .mockResolvedValueOnce(token())
      .mockResolvedValueOnce(users([other, customer]))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    await service().delete(job);

    const [[tokenUrl, tokenInit], [listUrl, listInit], [deleteUrl]] =
      fetchMock.mock.calls;
    expect(tokenUrl).toBe('https://auth.example.com/application/o/token/');
    expect(Object.fromEntries(tokenInit.body)).toEqual({
      grant_type: 'client_credentials',
      client_id: 'deleter',
      client_secret: 'shh',
      scope: 'goauthentik.io/api',
    });
    expect(new URL(listUrl).searchParams.get('email')).toBe('a+b@example.com');
    expect(listInit.headers).toEqual({ Authorization: 'Bearer tok' });
    expect(deleteUrl).toBe('https://auth.example.com/api/v3/core/users/7/');
    expect(deletions()).toHaveLength(1);
  });

  it('finds the account when its email address changed', async () => {
    fetchMock
      .mockResolvedValueOnce(token())
      .mockResolvedValueOnce(users([]))
      .mockResolvedValueOnce(users([other], 2))
      .mockResolvedValueOnce(users([customer]))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    await service().delete(job);

    const query = (n: number) =>
      new URL(fetchMock.mock.calls[n][0]).searchParams;
    expect(query(2).has('email')).toBe(false);
    expect(query(3).get('page')).toBe('2');
    expect(deletions()[0][0]).toContain('/users/7/');
  });

  it('gives up when there is no account it may delete', async () => {
    fetchMock
      .mockResolvedValueOnce(token())
      .mockResolvedValueOnce(users([other]))
      .mockResolvedValueOnce(users([other]));

    await expect(service().delete(job)).rejects.toThrow(UnrecoverableError);
    expect(deletions()).toHaveLength(0);
  });

  it.each([
    ['an administrator', { is_superuser: true }],
    ['staff', { type: 'internal' }],
    ['a service account', { type: 'service_account' }],
  ])('never deletes %s', async (_, props) => {
    fetchMock
      .mockResolvedValueOnce(token())
      .mockResolvedValueOnce(users([{ ...customer, ...props }]));

    await expect(service().delete(job)).rejects.toThrow(UnrecoverableError);
    expect(deletions()).toHaveLength(0);
  });

  it.each([
    ['no token', [json({ error: 'invalid_grant' }, 400)]],
    ['no list', [token(), json({}, 403)]],
    ['no deletion', [token(), users([customer]), json({}, 500)]],
  ])('can be tried again after %s', async (_, responses) => {
    for (const response of responses) fetchMock.mockResolvedValueOnce(response);

    const error = await service()
      .delete(job)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(UnrecoverableError);
  });

  it('is done when the account went away in the meantime', async () => {
    fetchMock
      .mockResolvedValueOnce(token())
      .mockResolvedValueOnce(users([customer]))
      .mockResolvedValueOnce(json({}, 404));

    await expect(service().delete(job)).resolves.toBeUndefined();
  });
});
