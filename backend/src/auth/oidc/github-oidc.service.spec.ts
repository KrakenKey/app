import { ForbiddenException, HttpException } from '@nestjs/common';
import {
  GithubOidcService,
  eventAllowed,
  refAllowed,
  workflowAllowed,
} from './github-oidc.service';

describe('refAllowed', () => {
  it('allows any ref when unrestricted', () => {
    expect(refAllowed('refs/heads/x', null)).toBe(true);
  });
  it('matches exact refs and prefixes ending in *', () => {
    const allowed = ['refs/heads/main', 'refs/tags/v*'];
    expect(refAllowed('refs/heads/main', allowed)).toBe(true);
    expect(refAllowed('refs/tags/v1.2.0', allowed)).toBe(true);
    expect(refAllowed('refs/heads/main2', allowed)).toBe(false);
    expect(refAllowed('refs/heads/feature', allowed)).toBe(false);
    expect(refAllowed(undefined, allowed)).toBe(false);
  });
});

describe('eventAllowed', () => {
  it('allows ordinary events and refuses ones outsiders can start when unrestricted', () => {
    for (const e of ['push', 'workflow_dispatch', 'schedule', 'release']) {
      expect(eventAllowed(e, null)).toBe(true);
    }
    for (const e of [
      'pull_request_target',
      'workflow_run',
      'issue_comment',
      'issues',
      'discussion',
      'discussion_comment',
      'check_run',
      'check_suite',
      'status',
      'fork',
      'watch',
      'gollum',
    ]) {
      expect(eventAllowed(e, null)).toBe(false);
    }
  });
  it('allows only listed events, including a normally refused one', () => {
    expect(eventAllowed('push', ['workflow_run'])).toBe(false);
    expect(eventAllowed('workflow_run', ['workflow_run'])).toBe(true);
  });
  it('refuses a token without an event', () => {
    expect(eventAllowed(undefined, null)).toBe(false);
    expect(eventAllowed(undefined, ['push'])).toBe(false);
  });
});

describe('workflowAllowed', () => {
  const ref = 'Octo/Site/.github/workflows/deploy.yml@refs/heads/main';
  it('allows any workflow when unrestricted', () => {
    expect(workflowAllowed(ref, 'octo/site', null)).toBe(true);
    expect(workflowAllowed(undefined, 'octo/site', null)).toBe(true);
  });
  it('matches the file path exactly, the repository case-insensitively', () => {
    expect(
      workflowAllowed(ref, 'octo/site', ['.github/workflows/deploy.yml']),
    ).toBe(true);
    expect(
      workflowAllowed(ref, 'octo/site', ['.github/workflows/Deploy.yml']),
    ).toBe(false);
    expect(
      workflowAllowed(ref, 'octo/site', ['.github/workflows/deploy.yaml']),
    ).toBe(false);
  });
  it('refuses a workflow from another repository or without a ref', () => {
    expect(
      workflowAllowed(
        'evil/site/.github/workflows/deploy.yml@refs/heads/main',
        'octo/site',
        ['.github/workflows/deploy.yml'],
      ),
    ).toBe(false);
    expect(
      workflowAllowed(undefined, 'octo/site', ['.github/workflows/deploy.yml']),
    ).toBe(false);
  });
  it('does not let a file name containing @ pass as an allowed one', () => {
    expect(
      workflowAllowed(
        'octo/site/.github/workflows/deploy.yml@evil.yml@refs/heads/x',
        'octo/site',
        ['.github/workflows/deploy.yml'],
      ),
    ).toBe(false);
    expect(
      workflowAllowed(
        'octo/site/.github/workflows/deploy.yml@refs/heads/feature@x',
        'octo/site',
        ['.github/workflows/deploy.yml'],
      ),
    ).toBe(true);
    expect(
      workflowAllowed('octo/site/.github/workflows/deploy.yml', 'octo/site', [
        '.github/workflows/deploy.yml',
      ]),
    ).toBe(false);
  });

  it('does not let a longer path pass as a prefix', () => {
    expect(
      workflowAllowed(
        'octo/site/.github/workflows/deploy.yml.bak@refs/heads/main',
        'octo/site',
        ['.github/workflows/deploy.yml'],
      ),
    ).toBe(false);
  });
});

describe('GithubOidcService.exchange', () => {
  const claims = {
    sub: 'repo:octo/site:ref:refs/heads/main',
    repository: 'Octo/Site',
    repository_id: '123',
    repository_owner: 'octo',
    repository_owner_id: '456',
    ref: 'refs/heads/main',
    sha: 'abc',
    event_name: 'push',
    workflow_ref: 'Octo/Site/.github/workflows/deploy.yml@refs/heads/main',
  };
  const trust = (over: Record<string, unknown> = {}) => ({
    id: 't1',
    userId: 'u1',
    repository: 'octo/site',
    repositoryId: null,
    allowedRefs: null,
    environment: null,
    allowedEvents: null,
    allowedWorkflows: null,
    scopes: ['certs:read', 'certs:renew'],
    allowedDomainIds: ['d1'],
    allowedCertIds: null,
    ...over,
  });

  let candidates: ReturnType<typeof trust>[];
  let repo: { createQueryBuilder: jest.Mock; update: jest.Mock };
  let auth: { createEphemeralApiKey: jest.Mock };
  let verifier: { verify: jest.Mock };
  let svc: GithubOidcService;

  beforeEach(() => {
    candidates = [trust()];
    const qb = {
      where: jest.fn().mockReturnThis(),
      getMany: jest.fn(async () => candidates),
    };
    repo = { createQueryBuilder: jest.fn(() => qb), update: jest.fn() };
    auth = {
      createEphemeralApiKey: jest.fn().mockResolvedValue({
        id: 'k1',
        apiKey: 'kk_x',
        expiresAt: new Date('2026-10-06T00:15:00Z'),
      }),
    };
    verifier = { verify: jest.fn().mockResolvedValue(claims) };
    svc = new GithubOidcService(
      repo as any,
      auth as any,
      verifier as any,
      { lookup: jest.fn() } as any,
      {
        assertCanAdd: jest.fn(),
        addWithinLimit: jest.fn((_u: string, _l: string, save: any) =>
          save({ getRepository: () => repo }),
        ),
      } as any,
    );
  });

  it('mints a 15-minute key with the trust policy limits and pins the repository id', async () => {
    await expect(svc.exchange('jwt', undefined)).resolves.toEqual({
      apiKey: 'kk_x',
      expiresAt: '2026-10-06T00:15:00.000Z',
      trustId: 't1',
      scopes: ['certs:read', 'certs:renew'],
    });
    expect(auth.createEphemeralApiKey).toHaveBeenCalledWith(
      'u1',
      'GitHub OIDC: Octo/Site@refs/heads/main',
      'github-oidc',
      900,
      {
        scopes: ['certs:read', 'certs:renew'],
        allowedDomainIds: ['d1'],
        allowedCertIds: null,
      },
    );
    expect(repo.update).toHaveBeenCalledWith(
      't1',
      expect.objectContaining({
        repositoryId: '123',
        lastUsedRef: 'refs/heads/main',
      }),
    );
  });

  it('refuses when no policy matches', async () => {
    candidates = [];
    await expect(svc.exchange('jwt', undefined)).rejects.toThrow(
      ForbiddenException,
    );
    expect(auth.createEphemeralApiKey).not.toHaveBeenCalled();
  });

  it('refuses a re-created repository with another id', async () => {
    candidates = [trust({ repositoryId: '999' })];
    await expect(svc.exchange('jwt', undefined)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('applies ref and environment conditions', async () => {
    candidates = [trust({ allowedRefs: ['refs/tags/v*'] })];
    await expect(svc.exchange('jwt', undefined)).rejects.toThrow(
      ForbiddenException,
    );
    candidates = [trust({ environment: 'production' })];
    await expect(svc.exchange('jwt', undefined)).rejects.toThrow(
      ForbiddenException,
    );
    verifier.verify.mockResolvedValue({ ...claims, environment: 'production' });
    await expect(svc.exchange('jwt', undefined)).resolves.toBeTruthy();
  });

  it('asks for a trust id when several policies match, and uses it', async () => {
    candidates = [trust(), trust({ id: 't2', userId: 'u2' })];
    const err = await svc.exchange('jwt', undefined).catch((e) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(409);
    expect(err.message).toContain("possibly another KrakenKey account's");
    expect(err.message).toContain('Set trust-id');
    expect(JSON.stringify(err.getResponse())).not.toMatch(/t1|t2/);

    await svc.exchange('jwt', 't2');
    expect(auth.createEphemeralApiKey).toHaveBeenCalledWith(
      'u2',
      expect.any(String),
      'github-oidc',
      900,
      expect.any(Object),
    );
  });

  it('refuses a pull_request_target run on an allowed branch', async () => {
    // pull_request_target runs carry the base branch as their ref
    verifier.verify.mockResolvedValue({
      ...claims,
      event_name: 'pull_request_target',
    });
    candidates = [trust({ allowedRefs: ['refs/heads/main'] })];
    await expect(svc.exchange('jwt', undefined)).rejects.toThrow(
      ForbiddenException,
    );
    expect(auth.createEphemeralApiKey).not.toHaveBeenCalled();
  });

  it('accepts a normally refused event that the policy lists', async () => {
    verifier.verify.mockResolvedValue({
      ...claims,
      event_name: 'workflow_run',
    });
    candidates = [trust({ allowedEvents: ['workflow_run'] })];
    await expect(svc.exchange('jwt', undefined)).resolves.toMatchObject({
      trustId: 't1',
    });
  });

  it('refuses a run started by a workflow the policy does not list', async () => {
    verifier.verify.mockResolvedValue({
      ...claims,
      workflow_ref: 'octo/site/.github/workflows/ci.yml@refs/heads/main',
    });
    candidates = [
      trust({ allowedWorkflows: ['.github/workflows/deploy.yml'] }),
    ];
    await expect(svc.exchange('jwt', undefined)).rejects.toThrow(
      ForbiddenException,
    );

    verifier.verify.mockResolvedValue(claims);
    await expect(svc.exchange('jwt', undefined)).resolves.toMatchObject({
      trustId: 't1',
    });
  });

  it('does not reach the database when the token is invalid', async () => {
    verifier.verify.mockRejectedValue(new Error('bad'));
    await expect(svc.exchange('jwt', undefined)).rejects.toThrow('bad');
    expect(repo.createQueryBuilder).not.toHaveBeenCalled();
  });
});

describe('GithubOidcService.create', () => {
  let repo: { count: jest.Mock; create: jest.Mock; save: jest.Mock };
  let auth: { validateRestrictions: jest.Mock };
  let lookup: { lookup: jest.Mock };
  let planLimits: { assertCanAdd: jest.Mock; addWithinLimit: jest.Mock };
  let svc: GithubOidcService;

  const dto = (over: Record<string, unknown> = {}) => ({
    name: 'deploy',
    repository: 'octo/site',
    ...over,
  });
  const savedRepositoryId = () => repo.save.mock.calls[0][0].repositoryId;

  beforeEach(() => {
    repo = {
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn((v: Record<string, unknown>) => ({
        id: 't1',
        createdAt: new Date(),
        ...v,
      })),
      save: jest.fn(),
    };
    auth = {
      validateRestrictions: jest.fn().mockResolvedValue({
        scopes: null,
        allowedDomainIds: null,
        allowedCertIds: null,
      }),
    };
    lookup = { lookup: jest.fn() };
    planLimits = {
      assertCanAdd: jest.fn(),
      addWithinLimit: jest.fn((_u: string, _l: string, save: any) =>
        save({ getRepository: () => repo }),
      ),
    };
    svc = new GithubOidcService(
      repo as any,
      auth as any,
      {} as any,
      lookup as any,
      planLimits as any,
    );
  });

  it('checks the plan limit on trust policies before creating one', async () => {
    planLimits.assertCanAdd.mockRejectedValue(
      Object.assign(new Error('GitHub trust policy limit reached'), {
        status: 402,
      }),
    );
    await expect(svc.create('u1', dto() as any)).rejects.toMatchObject({
      status: 402,
    });
    expect(planLimits.assertCanAdd).toHaveBeenCalledWith(
      'u1',
      'githubOidcTrusts',
    );
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('pins a public repository right away', async () => {
    lookup.lookup.mockResolvedValue({ status: 'found', id: '987' });
    const res = await svc.create('u1', dto() as any);
    expect(lookup.lookup).toHaveBeenCalledWith('octo/site');
    expect(savedRepositoryId()).toBe('987');
    expect(res.repositoryId).toBe('987');
  });

  it('leaves a private, misspelled or unreachable repository to pin on first use', async () => {
    for (const status of ['not_found', 'unavailable']) {
      repo.save.mockClear();
      lookup.lookup.mockResolvedValue({ status });
      await svc.create('u1', dto() as any);
      expect(savedRepositoryId()).toBeNull();
    }
  });

  it('stores event and workflow lists, null when omitted', async () => {
    lookup.lookup.mockResolvedValue({ status: 'not_found' });
    await svc.create('u1', dto() as any);
    expect(repo.save.mock.calls[0][0]).toMatchObject({
      allowedEvents: null,
      allowedWorkflows: null,
    });
    const res = await svc.create(
      'u1',
      dto({
        allowedEvents: ['push'],
        allowedWorkflows: ['.github/workflows/deploy.yml'],
      }) as any,
    );
    expect(res).toMatchObject({
      allowedEvents: ['push'],
      allowedWorkflows: ['.github/workflows/deploy.yml'],
    });
  });

  it('uses a given id when GitHub cannot see the repository', async () => {
    lookup.lookup.mockResolvedValue({ status: 'not_found' });
    await svc.create('u1', dto({ repositoryId: '555' }) as any);
    expect(savedRepositoryId()).toBe('555');
  });

  it('refuses a given id that does not match the public repository', async () => {
    lookup.lookup.mockResolvedValue({ status: 'found', id: '987' });
    await expect(
      svc.create('u1', dto({ repositoryId: '555' }) as any),
    ).rejects.toThrow('octo/site has repository id 987 on GitHub, not 555');
    expect(repo.save).not.toHaveBeenCalled();
  });
});
