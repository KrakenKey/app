import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreateGithubOidcTrustDto } from './github-oidc.dto';

const errorsFor = (body: Record<string, unknown>) =>
  validateSync(
    plainToInstance(CreateGithubOidcTrustDto, {
      name: 'deploy',
      repository: 'octo/site',
      ...body,
    }),
  ).map((e) => e.property);

describe('CreateGithubOidcTrustDto events and workflows', () => {
  it('accepts event names and workflow paths', () => {
    expect(
      errorsFor({
        allowedEvents: ['push', 'workflow_dispatch', 'workflow_run'],
        allowedWorkflows: [
          '.github/workflows/deploy.yml',
          '.github/workflows/renew-certs.yaml',
        ],
      }),
    ).toEqual([]);
  });

  it('leaves both optional', () => {
    expect(errorsFor({})).toEqual([]);
  });

  it.each([
    [{ allowedEvents: [] }],
    [{ allowedEvents: ['Push'] }],
    [{ allowedEvents: ['push', 'push'] }],
    [{ allowedEvents: ['push;rm'] }],
    [
      {
        allowedEvents: Array.from(
          { length: 21 },
          (_, i) => `e${'x'.repeat(i)}`,
        ),
      },
    ],
  ])('refuses events %j', (body) => {
    expect(errorsFor(body)).toEqual(['allowedEvents']);
  });

  it.each([
    [{ allowedWorkflows: [] }],
    [{ allowedWorkflows: ['deploy.yml'] }],
    [{ allowedWorkflows: ['.github/workflows/deploy.sh'] }],
    [{ allowedWorkflows: ['.github/workflows/../x.yml'] }],
    [{ allowedWorkflows: ['.github/workflows/certs/renew.yml'] }],
    [{ allowedWorkflows: ['.github/workflows/./deploy.yml'] }],
    [{ allowedWorkflows: ['octo/site/.github/workflows/deploy.yml'] }],
    [{ allowedWorkflows: ['.github/workflows/deploy.yml@refs/heads/main'] }],
  ])('refuses workflows %j', (body) => {
    expect(errorsFor(body)).toEqual(['allowedWorkflows']);
  });
});
