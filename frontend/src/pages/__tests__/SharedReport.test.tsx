import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { http, HttpResponse } from 'msw/http';
import { server } from '../../test/mocks/server';
import { API_URL } from '../../services/api';
import { mockPublicReport } from '../../test/mocks/reports';
import SharedReport from '../SharedReport';

const TOKEN = 'S'.repeat(43);

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[`/r/${TOKEN}`]}>
      <Routes>
        <Route path="/r/:token" element={<SharedReport />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('SharedReport', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => void vi.useRealTimers());

  it('renders the report read-only without a login', async () => {
    let auth: string | null = 'unset';
    server.use(
      http.get(`${API_URL}/public/reports/:token`, ({ request, params }) => {
        auth = request.headers.get('authorization');
        expect(params.token).toBe(TOKEN);
        return HttpResponse.json(mockPublicReport);
      }),
    );
    renderPage();

    expect(await screen.findByText('Client sites')).toBeInTheDocument();
    expect(screen.getAllByText(/expired\.example\.com/).length).toBeGreaterThan(
      0,
    );
    expect(screen.getByText(/This link expires on/)).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 1, name: 'Shared TLS report' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/^Generated \w{3} \d+, \d{4}$/),
    ).toBeInTheDocument();
    expect(screen.getByText(/Generated with/)).toContainElement(
      screen.getByRole('link', { name: 'KrakenKey' }),
    );
    expect(
      screen.queryByRole('button', { name: /share/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /delete/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'KrakenKey' })).toHaveAttribute(
      'href',
      'https://krakenkey.io',
    );
    expect(screen.getByRole('link', { name: 'KrakenKey' })).toHaveAttribute(
      'rel',
      'noopener noreferrer',
    );
    expect(auth).toBeNull();
  });

  it('does not send a stale dashboard token', async () => {
    localStorage.setItem('access_token', 'stale');
    let auth: string | null = 'unset';
    server.use(
      http.get(`${API_URL}/public/reports/:token`, ({ request }) => {
        auth = request.headers.get('authorization');
        return HttpResponse.json(mockPublicReport);
      }),
    );
    renderPage();
    await screen.findByText('Client sites');
    expect(auth).toBeNull();
  });

  it('explains an expired or revoked link', async () => {
    server.use(
      http.get(`${API_URL}/public/reports/:token`, () =>
        HttpResponse.json({ statusCode: 404 }, { status: 404 }),
      ),
    );
    renderPage();
    expect(
      await screen.findByText('This link has expired or was revoked'),
    ).toBeInTheDocument();
  });

  it('keeps a running report through a failed check, until it is revoked', async () => {
    // The mocked API answers in real time, whatever the page's clock says.
    const realTimeout = globalThis.setTimeout;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const passTimeUntil = async (done: () => boolean) => {
      for (let i = 0; i < 50 && !done(); i++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(500);
          await new Promise((resolve) => realTimeout(resolve, 5));
        });
      }
      expect(done()).toBe(true);
    };
    let status = 200;
    let calls = 0;
    server.use(
      http.get(`${API_URL}/public/reports/:token`, () => {
        calls++;
        return status === 200
          ? HttpResponse.json({ ...mockPublicReport, status: 'running' })
          : HttpResponse.json({ statusCode: status }, { status });
      }),
    );
    renderPage();
    await screen.findByText('Client sites');

    status = 502;
    // Past the failed check, and the one after it
    await passTimeUntil(() => calls > 2);
    expect(screen.getByText('Client sites')).toBeInTheDocument();

    status = 404;
    await passTimeUntil(
      () => !!screen.queryByText('This link has expired or was revoked'),
    );
    const before = calls;
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(calls).toBe(before);
  });

  it('does not call a link revoked because a request failed', async () => {
    let down = true;
    server.use(
      http.get(`${API_URL}/public/reports/:token`, () =>
        down
          ? HttpResponse.json({ statusCode: 502 }, { status: 502 })
          : HttpResponse.json(mockPublicReport),
      ),
    );
    renderPage();
    expect(
      await screen.findByText("Couldn't load this report"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/expired or was revoked/)).toBeNull();

    down = false;
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Client sites')).toBeInTheDocument();
  });
});
