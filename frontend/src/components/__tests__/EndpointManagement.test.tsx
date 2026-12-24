import { http, HttpResponse } from 'msw/http';
import userEvent from '@testing-library/user-event';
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
      (await screen.findByText(host)).closest('tr');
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
    expect(screen.queryByText('Not scanned')).toBeNull();
    expect(screen.getAllByText('Unknown').length).toBeGreaterThan(0);
  });

  it('keeps the list and the open row while it refreshes', async () => {
    let answer: () => void = () => {};
    server.use(
      http.get(`${API_URL}/endpoints/results/latest`, () =>
        HttpResponse.json([result('a')]),
      ),
      http.get(`${API_URL}/endpoints/:id/results`, () =>
        HttpResponse.json({ data: [], total: 0 }),
      ),
    );
    render(<EndpointManagement />);
    await userEvent.click(await screen.findByText('a.example.com'));
    expect(await screen.findByText(/No scan results yet/)).toBeInTheDocument();

    server.use(
      http.get(`${API_URL}/endpoints`, async () => {
        await new Promise<void>((resolve) => (answer = resolve));
        return HttpResponse.json([endpoint('a'), endpoint('d')]);
      }),
    );
    const refresh = screen.getByRole('button', { name: 'Refresh' });
    await userEvent.click(refresh);
    expect(refresh).toBeDisabled();
    expect(screen.getByText('b.example.com')).toBeInTheDocument();
    expect(screen.getByText(/No scan results yet/)).toBeInTheDocument();

    await waitFor(() => {
      answer();
      expect(screen.getByText('d.example.com')).toBeInTheDocument();
    });
    expect(screen.queryByText('b.example.com')).toBeNull();
    expect(screen.getByText(/No scan results yet/)).toBeInTheDocument();
  });

  it('opens and highlights the row a link points at, until a row is toggled', async () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    server.use(
      http.get(`${API_URL}/endpoints/results/latest`, () =>
        HttpResponse.json([]),
      ),
      http.get(`${API_URL}/endpoints/:id/results`, () =>
        HttpResponse.json({ data: [], total: 0 }),
      ),
    );
    window.history.pushState({}, '', '/dashboard/endpoints?endpoint=b');
    render(<EndpointManagement />);
    const row = (await screen.findByText('b.example.com')).closest('tr')!;
    expect(row).toHaveAttribute('aria-current', 'true');
    expect(scrolled.mock.contexts).toEqual([row]);
    expect(await screen.findByText(/No scan results yet/)).toBeInTheDocument();

    await userEvent.click(row);
    expect(row).not.toHaveAttribute('aria-current');
    expect(window.location.search).toBe('');
  });
});
