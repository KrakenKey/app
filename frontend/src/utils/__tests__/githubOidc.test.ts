import {
  isValidRef,
  isValidRepository,
  parseEventList,
  parseRefList,
  parseWorkflowList,
  workflowSnippet,
} from '../githubOidc';

describe('githubOidc utils', () => {
  it.each(['octo/website', 'a/b', 'my-org/repo.name_1'])(
    'accepts repository %s',
    (repo) => expect(isValidRepository(repo)).toBe(true),
  );

  it.each(['octo', 'octo/', '/repo', '-octo/repo', 'a/b/c', 'octo/re po'])(
    'rejects repository %s',
    (repo) => expect(isValidRepository(repo)).toBe(false),
  );

  it.each([
    'refs/heads/main',
    'refs/tags/v*',
    'refs/*',
    'refs/heads/release/1.x',
  ])('accepts ref %s', (ref) => expect(isValidRef(ref)).toBe(true));

  it.each(['main', 'heads/main', 'refs/', 'refs/*/main', 'refs/heads/ma in'])(
    'rejects ref %s',
    (ref) => expect(isValidRef(ref)).toBe(false),
  );

  it('splits refs on lines, dropping blanks and duplicates', () => {
    expect(
      parseRefList(' refs/heads/main \n\nrefs/heads/main\nmain\n'),
    ).toEqual({
      entries: ['refs/heads/main', 'main'],
      invalid: ['main'],
    });
  });

  it('splits events on lines and commas', () => {
    expect(parseEventList('push, workflow_dispatch\nPush\npush')).toEqual({
      entries: ['push', 'workflow_dispatch', 'Push'],
      invalid: ['Push'],
    });
  });

  it('accepts only workflow files under .github/workflows', () => {
    expect(
      parseWorkflowList(
        '.github/workflows/deploy.yml\n.github/workflows/b.yaml\n.github/workflows/a/b.yaml\ndeploy.yml\n.github/workflows/../x.yml',
      ),
    ).toEqual({
      entries: [
        '.github/workflows/deploy.yml',
        '.github/workflows/b.yaml',
        '.github/workflows/a/b.yaml',
        'deploy.yml',
        '.github/workflows/../x.yml',
      ],
      invalid: [
        '.github/workflows/a/b.yaml',
        'deploy.yml',
        '.github/workflows/../x.yml',
      ],
    });
  });

  it('adds trust-id to the snippet only when given', () => {
    expect(workflowSnippet()).not.toContain('trust-id');
    expect(workflowSnippet('abc')).toContain('      trust-id: abc\n');
  });
});
