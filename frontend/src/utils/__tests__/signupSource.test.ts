import { detectSignupSource, withSignupSource } from '../signupSource';

const APP = 'https://app.krakenkey.io';

describe('detectSignupSource', () => {
  it.each([
    [
      'our website',
      '/?ref=reddit/my-post',
      'https://krakenkey.io/',
      'reddit/my-post',
    ],
    [
      'a campaign link',
      '/?utm_source=HN&utm_campaign=Show HN',
      '',
      'hn/show-hn',
    ],
    ['a campaign without a name', '/?utm_source=newsletter', '', 'newsletter'],
    ['the CLI', '/device?code=BCDF-GHJK', '', 'cli'],
    ['an invitation', '/invitation', '', 'invitation'],
    [
      'a shared report',
      '/r/abc123',
      'https://mail.example.com/',
      'shared-report',
    ],
    ['AWS', '/aws-marketplace?registration=x', '', 'aws-marketplace'],
    [
      'another site',
      '/',
      'https://www.google.com/search?q=secret',
      'google.com',
    ],
    ['a direct visit', '/', '', null],
    ['our own site', '/', 'https://krakenkey.io/pricing/', null],
    ['signing out', '/', 'https://auth.krakenkey.io/', null],
    [
      'the sign-in callback',
      '/auth/callback?code=x',
      'https://login.microsoftonline.com/',
      null,
    ],
    ['an app referrer', '/', 'android-app://com.example/', null],
    ['an unusable ref', '/?ref=%3F%3F', '', null],
  ])('%s', (_name, path, referrer, expected) => {
    expect(detectSignupSource(APP + path, referrer)).toBe(expected);
  });
});

describe('withSignupSource', () => {
  it('adds ref to a URL with or without a query', () => {
    expect(withSignupSource('/auth/login', 'reddit/a')).toBe(
      '/auth/login?ref=reddit%2Fa',
    );
    expect(withSignupSource('/auth/login?source=microsoft', 'cli')).toBe(
      '/auth/login?source=microsoft&ref=cli',
    );
    expect(withSignupSource('/auth/login', null)).toBe('/auth/login');
  });
});
