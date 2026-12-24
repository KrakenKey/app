import { resolveTxtAuthoritative } from './authoritative-dns';

const mockResolveNs = jest.fn();
const mockResolve4 = jest.fn();
const mockSetServers = jest.fn();
const mockResolveTxt = jest.fn();

jest.mock('dns/promises', () => ({
  resolveNs: (...args: unknown[]) => mockResolveNs(...args) as unknown,
  resolve4: (...args: unknown[]) => mockResolve4(...args) as unknown,
  Resolver: jest.fn(() => ({
    setServers: mockSetServers,
    resolveTxt: mockResolveTxt,
  })),
}));

describe('resolveTxtAuthoritative', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    jest
      .requireMock<{ Resolver: jest.Mock }>('dns/promises')
      .Resolver.mockImplementation(() => ({
        setServers: mockSetServers,
        resolveTxt: mockResolveTxt,
      }));
    mockResolveNs.mockImplementation((name: string) =>
      name === 'example.com'
        ? Promise.resolve(['ns1.dns.test', 'ns2.dns.test'])
        : Promise.reject(new Error('ENODATA')),
    );
    mockResolve4.mockImplementation((name: string) =>
      Promise.resolve([name === 'ns1.dns.test' ? '192.0.43.1' : '192.0.43.2']),
    );
    mockResolveTxt.mockResolvedValue([['code']]);
  });

  it('asks the nameservers of the closest zone above a subdomain', async () => {
    expect(await resolveTxtAuthoritative('a.app.example.com')).toEqual([
      ['code'],
    ]);
    expect(mockResolveNs.mock.calls.flat()).toEqual([
      'a.app.example.com',
      'app.example.com',
      'example.com',
    ]);
    expect(mockSetServers).toHaveBeenCalledWith(['192.0.43.1', '192.0.43.2']);
    expect(mockResolveTxt).toHaveBeenCalledWith('a.app.example.com');
  });

  it('never asks a nameserver at a private address', async () => {
    mockResolve4.mockImplementation((name: string) =>
      Promise.resolve(
        name === 'ns1.dns.test'
          ? ['169.254.169.254', '10.0.0.2']
          : ['192.0.43.2'],
      ),
    );
    await resolveTxtAuthoritative('example.com');
    expect(mockSetServers).toHaveBeenCalledWith(['192.0.43.2']);

    mockSetServers.mockClear();
    mockResolve4.mockResolvedValue(['127.0.0.1']);
    expect(await resolveTxtAuthoritative('example.com')).toBeNull();
    expect(mockSetServers).not.toHaveBeenCalled();
  });

  it('returns null when no nameserver is found or none answers', async () => {
    mockResolveTxt.mockRejectedValue(new Error('ETIMEOUT'));
    expect(await resolveTxtAuthoritative('example.com')).toBeNull();

    mockResolveNs.mockRejectedValue(new Error('ESERVFAIL'));
    expect(await resolveTxtAuthoritative('example.com')).toBeNull();
  });

  it('does not ask for the nameservers of a top-level domain', async () => {
    mockResolveNs.mockRejectedValue(new Error('ENODATA'));
    await resolveTxtAuthoritative('example.com');
    expect(mockResolveNs).not.toHaveBeenCalledWith('com');
  });
});
