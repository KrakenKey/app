import {
  FUNNEL_EVENT_PROPS,
  MAX_PROP_STRING_LENGTH,
  sanitizeFunnelProps,
} from './funnel-events';
import { isInternalEmail, parseInternalAccounts } from './internal-accounts';

describe('sanitizeFunnelProps', () => {
  it('keeps only allowlisted keys of the right type', () => {
    expect(
      sanitizeFunnelProps('domain.added', {
        first: true,
        hostname: 'example.com',
        email: 'a@b.c',
      }),
    ).toEqual({ first: true });
  });

  it('drops values of the wrong type', () => {
    expect(sanitizeFunnelProps('domain.added', { first: 'yes' })).toEqual({});
    expect(sanitizeFunnelProps('report.created', { hosts: NaN })).toEqual({});
    expect(sanitizeFunnelProps('report.created', { hosts: Infinity })).toEqual(
      {},
    );
  });

  it('cuts long strings', () => {
    const out = sanitizeFunnelProps('subscription.started', {
      plan: 'p'.repeat(200),
    });
    expect(out.plan).toHaveLength(MAX_PROP_STRING_LENGTH);
  });

  it('returns an empty object for events without props', () => {
    expect(sanitizeFunnelProps('account.signed_up', { anything: 1 })).toEqual(
      {},
    );
    expect(sanitizeFunnelProps('api_key.created', undefined)).toEqual({});
  });

  it('allows no prop that could carry a hostname, email or address', () => {
    const keys = Object.values(FUNNEL_EVENT_PROPS).flatMap((p) =>
      Object.keys(p),
    );
    for (const key of keys) {
      expect(key).not.toMatch(/host(name)?$|domain|email|ip|address|sni/i);
    }
  });
});

describe('internal accounts', () => {
  const matcher = parseInternalAccounts(
    ' Luke@Example.com, @krakenkey.io ,, not-an-email, @ ',
  );

  it('parses addresses and whole domains, ignoring junk', () => {
    expect(matcher).toEqual({
      emails: ['luke@example.com'],
      domains: ['krakenkey.io'],
    });
  });

  it('matches exact addresses and domains, ignoring case', () => {
    expect(isInternalEmail(matcher, 'LUKE@example.com')).toBe(true);
    expect(isInternalEmail(matcher, 'klaus@KrakenKey.io')).toBe(true);
    expect(isInternalEmail(matcher, 'other@example.com')).toBe(false);
    expect(isInternalEmail(matcher, 'x@sub.krakenkey.io')).toBe(false);
    expect(isInternalEmail(matcher, 'x@notkrakenkey.io')).toBe(false);
    expect(isInternalEmail(matcher, null)).toBe(false);
  });

  it('matches nothing when unset', () => {
    const empty = parseInternalAccounts(undefined);
    expect(isInternalEmail(empty, 'luke@example.com')).toBe(false);
  });
});
