import { http, HttpResponse } from 'msw';
import type { Endpoint } from '@krakenkey/shared';
import { API_URL } from '../../services/api';
import { server } from '../../test/mocks/server';
import { render, screen, waitFor } from '../../test/test-utils';
import EndpointManagement from '../EndpointManagement';

const endpoint = (id: string) =>
  ({ id, host: `${id}.example.com`, port: 443, isActive: true }) as Endpoint;
const result = (endpointId: string, over: object = {}) => ({
  id: `result-${endpointId}`,
  endpointId,
  probeId: 'p1',
  connectionSuccess: true,
  certTrusted: true,
  certDaysUntilExpiry: 60,
  scannedAt: new Date().toISOString(),
  ...over,
});

describe('EndpointManagement', () => {
  let requests: string[];
  const record = ({ request }: { request: Request }) => {
    requests.push(new URL(request.url).pathname);
  };

  beforeEach(() => {
    requests = [];
    server.events.on('request:start', record);
    server.use(
      http.get(`${API_URL}/endpoints`, () =>
        HttpResponse.json([endpoint('a'), endpoint('b'), endpoint('c')]),
      ),
      http.get(`${API_URL}/endpoints/probes/mine`, () => HttpResponse.json([])),
    );
  });
  afterEach(() => {
    server.events.removeListener('request:start', record);
  });

  it('shows the latest results of every endpoint from one request', async () => {
    server.use(
      http.get(`${API_URL}/endpoints/results/latest`, () =>
        HttpResponse.json([
          result('b', { connectionSuccess: false }),
          result('a', { certDaysUntilExpiry: 47 }),
        ]),
      ),
    );
    render(<EndpointManagement />);

    const row = async (host: string) =>
      (await screen.findByText(new RegExp(`^${host}`))).closest('tr');
    expect(await row('a.example.com')).toHaveTextContent('47');
    expect(await row('b.example.com')).toHaveTextContent(/unreachable/i);
    expect(await row('c.example.com')).toHaveTextContent(/not scanned/i);
    expect(requests.filter((p) => p.startsWith('/endpoints')).sort()).toEqual([
      '/endpoints',
      '/endpoints/probes/mine',
      '/endpoints/results/latest',
    ]);
  });

  it('still lists the endpoints when the results fail to load', async () => {
    server.use(
      http.get(`${API_URL}/endpoints/results/latest`, () =>
        HttpResponse.json({ message: 'down' }, { status: 500 }),
      ),
    );
    render(<EndpointManagement />);
    await waitFor(() =>
      expect(screen.getByText(/Monitored Endpoints \(3\)/)).toBeInTheDocument(),
    );
  });
});
