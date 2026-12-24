import { bearerToken, isServiceKey, isUserApiKey } from './bearer-token';

describe('bearerToken', () => {
  it.each([
    ['Bearer kk_abc', 'kk_abc'],
    ['bearer kk_abc', 'kk_abc'],
    ['BEARER a.b.c', 'a.b.c'],
    ['Bearer  kk_abc', 'kk_abc'],
  ])('reads %j', (header, token) => {
    expect(bearerToken(header)).toBe(token);
  });

  it.each([
    [undefined],
    [''],
    ['Bearer'],
    ['Bearer '],
    ['Bearer kk_abc x'],
    ['Bearer kk_abc, Bearer kk_def'],
    ['Basic kk_abc'],
    ['kk_abc'],
    ['XBearer kk_abc'],
  ])('refuses %j', (header) => {
    expect(bearerToken(header)).toBeNull();
  });
});

describe('key kinds', () => {
  it('tells user API keys, service keys and session tokens apart', () => {
    expect(['kk_a', 'kk_svc_a', 'a.b.c', null].map(isUserApiKey)).toEqual([
      true,
      false,
      false,
      false,
    ]);
    expect(['kk_a', 'kk_svc_a', 'a.b.c', null].map(isServiceKey)).toEqual([
      false,
      true,
      false,
      false,
    ]);
  });
});
