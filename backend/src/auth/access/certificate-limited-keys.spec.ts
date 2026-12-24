import { DomainsController } from '../../domains/domains.controller';
import { EndpointsController } from '../../endpoints/endpoints.controller';
import { REQUIRED_SCOPES_KEY } from '../decorators/require-scope.decorator';
import { ApiKeyAccessService } from './api-key-access.service';

type Controller = Record<string, (...args: unknown[]) => unknown>;

/** Every route that needs `domains:write` or `endpoints:write`. */
const routes = [DomainsController, EndpointsController].flatMap((ctrl) =>
  Object.getOwnPropertyNames(ctrl.prototype)
    .filter((name) => {
      const scopes = Reflect.getMetadata(
        REQUIRED_SCOPES_KEY,
        (ctrl.prototype as unknown as Controller)[name],
      ) as string[] | undefined;
      return scopes?.some((s) => /^(domains|endpoints):write$/.test(s));
    })
    .map((name) => [`${ctrl.name}.${name}`, ctrl, name] as const),
);

describe('changing domains and endpoints with a key limited to certificates', () => {
  const reached = jest.fn();
  // Any method of the service behind the controller
  const service = new Proxy(
    {},
    {
      get: () => () => {
        reached();
        return Promise.resolve({ id: 'ep-1', host: 'www.example.com' });
      },
    },
  );
  const access = new ApiKeyAccessService({
    find: () => Promise.resolve([{ id: 'dom-1', hostname: 'example.com' }]),
  } as never);

  const call = async (
    ctrl: (typeof routes)[number][1],
    name: string,
    limits: { allowedCertIds: number[]; allowedDomainIds: string[] | null },
  ) => {
    const controller = new ctrl(
      service as never,
      access,
    ) as unknown as Controller;
    const user = { userId: 'u1', apiKey: { id: 'k', scopes: null, ...limits } };
    await controller[name](
      { user },
      name === 'create' ? { host: 'www.example.com' } : 'dom-1',
      {},
    );
  };

  beforeEach(() => reached.mockClear());

  it('covers the write routes of both controllers', () => {
    expect(routes).toHaveLength(11);
  });

  it.each(routes)('refuses %s', async (_, ctrl, name) => {
    await expect(
      call(ctrl, name, { allowedCertIds: [1], allowedDomainIds: null }),
    ).rejects.toMatchObject({
      status: 403,
      message: expect.stringContaining('limited to specific certificates'),
    });
    expect(reached).not.toHaveBeenCalled();
  });

  it.each(routes.filter(([route]) => route !== 'DomainsController.create'))(
    'allows %s when the key is limited to the domain as well',
    async (_, ctrl, name) => {
      await call(ctrl, name, {
        allowedCertIds: [1],
        allowedDomainIds: ['dom-1'],
      });
      expect(reached).toHaveBeenCalled();
    },
  );
});
